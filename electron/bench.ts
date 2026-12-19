// In-app benchmark driver. Runs only when RDPEA_BENCH is set (bench/run.ts does that) and
// measures the real app: real session window, real IPC, real canvas path.
//
//   RDPEA_BENCH=synthetic   generated frames, no server: IPC + paint throughput and latency
//   RDPEA_BENCH=live        connect to RDPEA_BENCH_PROFILE: connect phases, first paint, resizes
import { app, BrowserWindow, screen } from 'electron';
import fs from 'fs';
import type { RdpClient } from './rdp';

export interface BenchHost {
  launch(conn: any): Promise<{ success: boolean; error?: string }>;
  loadConnections(): any[];
  client(id: string): RdpClient | undefined;
  window(id: string): BrowserWindow | undefined;
  openWindow(id: string, name: string, width: number, height: number): void;
  desktopSize(id: string): { width: number; height: number } | null;
  send(id: string, channel: string, ...args: any[]): void; // the app's own delivery path to a session window
}

const ID = 'bench';
const TOOLBAR = 40;   // session toolbar height in CSS px (h-10)
const QUIET_MS = 300; // a paint burst is over when nothing was painted for this long
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const env = (key: string, fallback = '') => process.env[`RDPEA_BENCH_${key}`] || fallback;
const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;
const megapixels = (p: { width: number; height: number }) => (p.width * p.height) / 1e6;

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

// Longest stall of the main-process event loop since the last take(): the hook, IPC and input all wait on it.
// Windows timers tick every ~16 ms, so readings below about 20 ms are noise.
function lagMonitor() {
  let max = 0, last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 5);
    last = now;
  }, 5);
  return { take: () => { const m = max; max = 0; return round(m); }, stop: () => clearInterval(timer) };
}

async function rendererPerf(win: BrowserWindow): Promise<any> {
  try {
    return await win.webContents.executeJavaScript('window.__rdpeaPerf ? JSON.parse(JSON.stringify(window.__rdpeaPerf)) : null');
  } catch {
    return null;
  }
}

// Wait until the renderer satisfies `ready` and has stopped painting. Returns its counters, or null on timeout/abort.
async function settled(win: BrowserWindow, ready: (p: any) => boolean, timeoutMs: number, aborted: () => boolean = () => false): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !aborted() && !win.isDestroyed()) {
    const p = await rendererPerf(win);
    if (p && ready(p) && p.lastPaintAt && Date.now() - p.lastPaintAt >= QUIET_MS) return p;
    await sleep(25);
  }
  return null;
}

// Why nothing was painted: a hidden or fully covered window gets no animation frames
async function diagnose(win: BrowserWindow): Promise<any> {
  const p = await rendererPerf(win);
  let visibility = 'unknown';
  try { visibility = await win.webContents.executeJavaScript('document.visibilityState'); } catch { /* window gone */ }
  return { visibility, windowVisible: win.isVisible(), minimized: win.isMinimized(), epoch: p?.epoch, flushes: p?.flushes, pixels: p?.pixels };
}

// ── Synthetic: generated RGBA tiles through the real IPC + canvas path ────────────────────
async function runSynthetic(host: BenchHost): Promise<any> {
  host.openWindow(ID, 'synthetic', 1280, 720);
  const win = host.window(ID)!;
  const size = host.desktopSize(ID)!; // device pixels, exactly what a fit-to-window session negotiates

  // Regression check: a server that is ready before the page has loaded must not lose its first messages
  host.send(ID, 'rdp:connected', { width: size.width, height: size.height });
  host.send(ID, 'rdp:frame', [{ x: 0, y: 0, width: 64, height: 64, data: new Uint8Array(64 * 64 * 4) }], Date.now());
  await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()));
  await sleep(500);
  const early = await rendererPerf(win);
  const earlyDelivery = early?.epoch === 1 && early?.flushes >= 1;

  const TILE = 64, RECTS_PER_MESSAGE = 32;
  const tile = new Uint8Array(TILE * TILE * 4);
  for (let i = 0; i < tile.length; i++) tile[i] = (i & 3) === 3 ? 255 : (i * 2654435761) >>> 24;

  // Messages that repaint the region (x0,y0)-(x1,y1) once, tiled like a server's bitmap update burst
  const frameMessages = (x0: number, y0: number, x1: number, y1: number) => {
    const messages: any[][] = [];
    let current: any[] = [];
    for (let y = y0; y < y1; y += TILE) {
      for (let x = x0; x < x1; x += TILE) {
        const width = Math.min(TILE, x1 - x), height = Math.min(TILE, y1 - y);
        current.push({ x, y, width, height, data: tile.subarray(0, width * height * 4) });
        if (current.length === RECTS_PER_MESSAGE) { messages.push(current); current = []; }
      }
    }
    if (current.length) messages.push(current);
    return messages;
  };

  const lag = lagMonitor();
  let sendMs = 0;
  const send = (messages: any[][]) => {
    for (const rects of messages) {
      const t = performance.now();
      host.send(ID, 'rdp:frame', rects, Date.now());
      sendMs += performance.now() - t;
    }
  };
  // Restart the renderer's counters (the size is unchanged, so nothing is re-laid out)
  const activate = async () => {
    host.send(ID, 'rdp:resized', { width: size.width, height: size.height });
    await sleep(400);
    sendMs = 0;
    lag.take();
  };

  // Full-desktop repaints back to back: how many megapixels per second survive IPC + paint
  const flood = async (frames: number) => {
    const full = frameMessages(0, 0, size.width, size.height);
    const mp = megapixels(size) * frames;
    const start = Date.now();
    for (let f = 0; f < frames; f++) {
      send(full);
      await new Promise<void>((r) => setImmediate(r));
      // Backpressure: the sender is far faster than the renderer, so never queue more than ~10 frames ahead
      while (f % 5 === 4 && (f + 1) - ((await rendererPerf(win))?.pixels ?? 0) / (megapixels(size) * 1e6) > 10) await sleep(2);
    }
    const p = await settled(win, (q) => q.flushes > 0 && q.pixels >= mp * 1e6 * 0.999, 60000);
    if (!p) return { error: 'timeout waiting for the renderer to paint every frame', ...(await diagnose(win)) };
    return {
      frames, megapixels: round(mp, 2),
      wallMs: p.lastPaintAt - start,
      throughputMPs: round(mp / ((p.lastPaintAt - start) / 1000)),
      ipcSendMsPerMP: round(sendMs / mp, 2),
      paintMsPerMP: round(p.paintMs / mp, 2),
      maxPaintMs: round(p.maxPaintMs),
      flushes: p.flushes,
      maxMainLagMs: lag.take(),
    };
  };

  // Three rounds, median by throughput: a single round swings by about 10% with scheduler noise
  const floodMedian = async () => {
    const rounds: any[] = [];
    for (let i = 0; i < 3; i++) { await activate(); rounds.push(await flood(100)); }
    const ok = rounds.filter((r) => !r.error).sort((a, b) => a.throughputMPs - b.throughputMPs);
    return ok.length ? ok[ok.length >> 1] : rounds[0];
  };

  const result: any = { desktop: `${size.width}x${size.height}`, scaleFactor: screen.getPrimaryDisplay().scaleFactor, earlyDelivery };
  result.flood = await floodMedian();

  // A quarter of the screen at 30 fps (video or scrolling): send-to-painted latency
  await activate();
  const qw = Math.floor(size.width / 2), qh = Math.floor(size.height / 2);
  const region = frameMessages(Math.floor(qw / 2), Math.floor(qh / 2), Math.floor(qw / 2) + qw, Math.floor(qh / 2) + qh);
  const pacedFrames = 120;
  for (let f = 0; f < pacedFrames; f++) { send(region); await sleep(1000 / 30); }
  const paced = await settled(win, (q) => q.flushes > 0, 20000);
  result.paced = paced ? {
    frames: pacedFrames, fps: 30, regionMegapixels: round((qw * qh) / 1e6, 2),
    latencyP50Ms: percentile(paced.latencies, 50),
    latencyP95Ms: percentile(paced.latencies, 95),
    latencyMaxMs: Math.max(0, ...paced.latencies),
    paintMsPerFlush: round(paced.paintMs / paced.flushes, 2),
    ipcSendMsPerFrame: round(sendMs / pacedFrames, 2),
    maxMainLagMs: lag.take(),
  } : { error: 'timeout' };

  // Same flood with the window smaller than the desktop: the scaled blit used while a resize is in flight
  win.setContentSize(1024, 640 + TOOLBAR);
  await sleep(600);
  result.floodScaled = await floodMedian();

  lag.stop();
  return result;
}

// ── Live: a real server, the real connect and resize paths ────────────────────────────────
async function runLive(host: BenchHost): Promise<any> {
  const name = env('PROFILE');
  const profile = host.loadConnections().find((c) => c.name === name);
  if (!profile) throw new Error(`No saved connection named "${name}"`);
  const iterations = parseInt(env('ITERATIONS', '5'), 10);
  const sizes: Array<[number, number]> = [[1600, 900], [1024, 640], [1280, 720]]; // CSS px, visited after each connect
  // The VM must already be running: starting or saving it here would be measured as connect time
  // System-shortcut capture is off so the person at the keyboard keeps their Win key and Alt+Tab
  const conn = { ...profile, id: ID, name: 'bench', hyperVEnabled: false, captureSystemKeys: false, fitToWindow: true, width: 1280, height: 720 };
  const recordPath = env('RECORD');
  const lag = lagMonitor();
  const runs: any[] = [];

  for (let i = 0; i <= iterations; i++) {
    const run: any = { warmup: i === 0 }; // the first connect may include a logon; it is reported but not summarised
    runs.push(run);
    await host.launch(conn);
    const client = host.client(ID), win = host.window(ID);
    if (!client || !win) { run.error = 'session did not start'; continue; }
    let error = '';
    client.on('error', (e: Error) => { error = e.message; });
    // Kept for diagnosing a resize that never completes
    const displayLog: string[] = [];
    client.on('log', (m: string) => { if (/DVC|Display|resize|Deactivate|re-activated/i.test(m) && displayLog.length < 40) displayLog.push(`${Date.now() - client.stats.startedAt}ms ${m}`); });
    if (recordPath && i === 1) {
      const out = fs.createWriteStream(recordPath);
      client.on('rawBitmap', (data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32LE(data.length); out.write(len); out.write(data); });
      win.once('closed', () => out.end());
    }
    lag.take();

    const p = await settled(win, (q) => q.epoch >= 1 && q.flushes > 0, 45000, () => !!error);
    const s = client.stats;
    if (!p) {
      run.error = error || 'timeout waiting for the first paint';
    } else {
      run.connect = {
        desktop: `${p.width}x${p.height}`, megapixels: round(megapixels(p), 2),
        tcpMs: round(s.tcp), securityMs: round(s.phases.mcs ?? 0), licensingMs: round(s.phases.licensing ?? 0),
        readyMs: round(s.activations[0] ?? 0), firstBitmapMs: round(s.firstBitmap),
        firstPaintMs: p.firstPaintAt - s.startedAt, settledMs: p.lastPaintAt - s.startedAt,
        decodeMs: round(s.decodeMs), ipcSendMs: round(s.ipcSendMs), paintMs: round(p.paintMs),
        decodeMsPerMP: round(s.decodeMs / (s.pixels / 1e6 || 1), 2),
        wireKB: Math.round(s.wireBytes / 1024), rects: s.rects, maxMainLagMs: lag.take(),
      };

      // Resizing needs the server's Display Control channel, which some servers open late
      for (const deadline = Date.now() + 45000; !client.supportsDynamicResize() && Date.now() < deadline && !error;) await sleep(100);
      run.connect.displayControlMs = round(s.displayControl);

      run.resizes = [];
      let epoch = p.epoch;
      for (const [w, h] of client.supportsDynamicResize() ? sizes : []) {
        const before = { decodeMs: s.decodeMs, ipcSendMs: s.ipcSendMs, pixels: s.pixels };
        lag.take();
        const t = Date.now();
        win.setContentSize(w, h + TOOLBAR);
        const q = await settled(win, (r) => r.epoch > epoch && r.flushes > 0, 20000, () => !!error);
        if (!q) {
          const now = await rendererPerf(win);
          run.resizes.push({
            window: `${w}x${h}`, error: error || 'timeout waiting for the desktop to follow the window',
            contentSize: win.getContentSize().join('x'), rendererDesktop: `${now?.width}x${now?.height}`, epoch: now?.epoch,
            dynamicResizeSupported: client.supportsDynamicResize(), log: displayLog.slice(),
          });
          continue;
        }
        epoch = q.epoch;
        const mp = (s.pixels - before.pixels) / 1e6 || 1;
        run.resizes.push({
          window: `${w}x${h}`, desktop: `${q.width}x${q.height}`, megapixels: round(megapixels(q), 2),
          // All three include the renderer's 600 ms wait for the window size to settle
          reactivatedMs: q.activatedAt - t, firstPaintMs: q.firstPaintAt - t, settledMs: q.lastPaintAt - t,
          decodeMs: round(s.decodeMs - before.decodeMs), ipcSendMs: round(s.ipcSendMs - before.ipcSendMs), paintMs: round(q.paintMs),
          decodeMsPerMP: round((s.decodeMs - before.decodeMs) / mp, 2), maxMainLagMs: lag.take(),
        });
      }
    }
    if (!win.isDestroyed()) win.close();
    await sleep(1500); // let the server release the session before the next connect
  }

  lag.stop();
  return { profile: name, iterations, runs };
}

export function runBench(host: BenchHost): void {
  const mode = process.env.RDPEA_BENCH!;
  const outPath = env('OUT');
  const finish = (body: any, code: number) => {
    const meta = { mode, electron: process.versions.electron, chrome: process.versions.chrome, date: new Date().toISOString() };
    if (outPath) fs.writeFileSync(outPath, JSON.stringify({ meta, ...body }, null, 2));
    app.exit(code);
  };
  setTimeout(() => finish({ error: 'benchmark watchdog: no result after 10 minutes' }, 2), 10 * 60 * 1000).unref();
  (mode === 'live' ? runLive(host) : runSynthetic(host))
    .then((result) => finish({ result }, 0))
    .catch((err) => finish({ error: String(err?.message || err) }, 1));
}
