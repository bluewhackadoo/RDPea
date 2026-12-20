// Performance benchmark runner.
//
//   bun run bench                         decode + synthetic render (no server needed)
//   bun run bench --live <profile name>   also connect to a saved profile (the VM must be running)
//       --iterations 5                    measured connects (one extra warm-up connect is discarded)
//       --record                          save the server's bitmap updates for the decode stage
//   --save-baseline                       write bench/baseline.json from this run
//   --no-build                            reuse dist/ and dist-electron/
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = path.resolve(import.meta.dir, '..');
const outDir = path.join(root, 'bench', '.out');
const resultsDir = path.join(root, 'bench', 'results');
const recordingsDir = path.join(root, 'bench', 'recordings');
const baselinePath = path.join(root, 'bench', 'baseline.json');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const electron: string = require(path.join(root, 'node_modules', 'electron'));

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
for (const dir of [outDir, resultsDir, recordingsDir]) fs.mkdirSync(dir, { recursive: true });

function run(cmd: string, cmdArgs: string[], env: Record<string, string> = {}, timeoutMs = 15 * 60 * 1000) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r;
}

function runInApp(mode: 'synthetic' | 'live', env: Record<string, string> = {}): any {
  const out = path.join(outDir, `${mode}.json`);
  fs.rmSync(out, { force: true });
  run(electron, ['.'], { RDPEA_BENCH: mode, RDPEA_BENCH_OUT: out, ...env });
  if (!fs.existsSync(out)) return { error: 'the app exited without writing a result' };
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

const median = (values: number[]) => { const s = values.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

// ── run the stages ─────────────────────────────────────────────────────────────────────────
if (!flag('no-build')) {
  console.log('Building…');
  // The page imports the WebAssembly codec, so it is built first
  for (const [cmd, a] of [['bun', ['run', 'build:codec']], ['bunx', ['--bun', 'vite', 'build']]] as Array<[string, string[]]>) {
    const b = run(cmd, a);
    if (b.status !== 0) { console.error(b.stdout, b.stderr); process.exit(1); }
  }
  // Native build of the same codec (Windows x64), only so the decode stage can compare its kernels
  if (process.platform === 'win32') {
    const c = spawnSync('cargo', ['build', '--release'], { cwd: path.join(root, 'native', 'rdpea-codec'), encoding: 'utf8' });
    if (c.error || c.status !== 0) console.log('Native codec not built: its kernels are not compared.');
  }
}
const codecDll = path.join(root, 'native', 'rdpea-codec', 'target', 'release', 'rdpea_codec.dll');
const codecWasm = path.join(root, 'native', 'rdpea-codec', 'target', 'wasm32-unknown-unknown', 'release', 'rdpea_codec.wasm');

const liveProfile = option('live');
const recordPath = flag('record') ? path.join(recordingsDir, `${(liveProfile || 'live').replace(/[^\w.-]/g, '_')}.bin`) : '';

let live: any;
if (liveProfile) {
  console.log(`Live: connecting to "${liveProfile}"…`);
  live = runInApp('live', {
    RDPEA_BENCH_PROFILE: liveProfile, RDPEA_BENCH_ITERATIONS: option('iterations') || '5', RDPEA_BENCH_RECORD: recordPath,
    RDPEA_BENCH_SCREENSHOT: flag('screenshot') ? path.join(outDir, 'live.png') : '',
  });
}

const recordings = fs.readdirSync(recordingsDir).filter((f) => f.endsWith('.bin')).map((f) => path.join(recordingsDir, f))
  .filter((f) => fs.statSync(f).size > 0) // a failed live run leaves an empty file
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

console.log('Synthetic render…');
const synthetic = runInApp('synthetic', { RDPEA_BENCH_RECORDING: recordings[0] || '' });

console.log('Decode…');
const decodeBundle = path.join(outDir, 'decode.cjs');
const built = run('bun', ['build', path.join('bench', 'decode.ts'), '--target=node', '--format=cjs', '--external', 'koffi', `--outfile=${decodeBundle}`]);
if (built.status !== 0) { console.error(built.stdout, built.stderr); process.exit(1); }
const dec = run(electron, [decodeBundle, ...(recordings[0] ? [recordings[0]] : [])], { ELECTRON_RUN_AS_NODE: '1', RDPEA_CODEC_DLL: codecDll, RDPEA_CODEC_WASM: codecWasm });
let decode: any;
try { decode = JSON.parse(dec.stdout.trim().split('\n').pop() || ''); } catch { decode = { error: (dec.stderr || dec.stdout || 'no output').slice(0, 400) }; }

// ── summarise: one flat list of headline numbers, comparable run to run ────────────────────
const summary: Record<string, number> = {};
const put = (key: string, value: unknown) => { if (typeof value === 'number' && Number.isFinite(value)) summary[key] = Math.round(value * 100) / 100; };

put('decode.megapixelsPerSecond', decode?.megapixelsPerSecond); // the path the app takes
put('decode.js.megapixelsPerSecond', decode?.js?.megapixelsPerSecond);
for (const k of ['parse', 'decompress', 'convert']) put(`decode.${k}.msPerMP`, decode?.js?.msPerMegapixel?.[k]); // JS decoder stages
for (const [k, v] of Object.entries(decode?.native?.kernelMegapixelsPerSecond || {})) put(`decode.native.${k}.megapixelsPerSecond`, v);

const syn = synthetic?.result;
for (const [name, r] of [['flood', syn?.flood], ['floodScaled', syn?.floodScaled]] as Array<[string, any]>) {
  put(`render.${name}.megapixelsPerSecond`, r?.throughputMPs);
  put(`render.${name}.ipcSend.msPerMP`, r?.ipcSendMsPerMP);
  put(`render.${name}.paint.msPerMP`, r?.paintMsPerMP);
  put(`render.${name}.maxMainLagMs`, r?.maxMainLagMs);
}
for (const [k, v] of [['megapixelsPerSecond', syn?.replay?.throughputMPs], ['firstPaintMs', syn?.replay?.firstPaintMs], ['decode.msPerMP', syn?.replay?.decodeMsPerMP], ['ipcSend.msPerMP', syn?.replay?.ipcSendMsPerMP], ['paint.msPerMP', syn?.replay?.paintMsPerMP], ['maxMainLagMs', syn?.replay?.maxMainLagMs]] as Array<[string, unknown]>) put(`render.replay.${k}`, v);
put('render.paced.latencyP50Ms', syn?.paced?.latencyP50Ms);
put('render.paced.latencyP95Ms', syn?.paced?.latencyP95Ms);
put('render.paced.paintMsPerFlush', syn?.paced?.paintMsPerFlush);

const measured: any[] = (live?.result?.runs || []).filter((r: any) => !r.warmup && r.connect);
if (measured.length) {
  for (const k of ['tcpMs', 'securityMs', 'readyMs', 'firstBitmapMs', 'firstPaintMs', 'settledMs', 'displayControlMs', 'decodeMsPerMP', 'maxMainLagMs']) {
    put(`connect.${k}`, median(measured.map((r) => r.connect[k])));
  }
  const windows: string[] = [...new Set(measured.flatMap((r) => (r.resizes || []).map((z: any) => z.window)))] as string[];
  for (const w of windows) {
    const steps = measured.flatMap((r) => (r.resizes || []).filter((z: any) => z.window === w && !z.error));
    for (const k of ['reactivatedMs', 'firstPaintMs', 'settledMs', 'maxMainLagMs']) put(`resize.${w}.${k}`, median(steps.map((z: any) => z[k])));
  }
}

// ── report ─────────────────────────────────────────────────────────────────────────────────
const git = (a: string[]) => run('git', a).stdout.trim();
const meta = {
  date: new Date().toISOString(),
  commit: git(['rev-parse', '--short', 'HEAD']) + (git(['status', '--porcelain', '--', 'electron', 'src']) ? '+dirty' : ''),
  cpu: os.cpus()[0]?.model.trim(),
  electron: synthetic?.meta?.electron,
  desktop: syn?.desktop,
  scaleFactor: syn?.scaleFactor,
  liveProfile: liveProfile ? 'yes' : 'no', // the profile name is not stored: results may be committed
  liveRuns: measured.length,
  decodeSource: decode?.source,
  codec: decode?.codec,
};

const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null;
const higherIsBetter = (key: string) => key.endsWith('megapixelsPerSecond');
console.log(`\n${'metric'.padEnd(44)}${'baseline'.padStart(12)}${'now'.padStart(12)}${'change'.padStart(10)}`);
for (const [key, value] of Object.entries(summary)) {
  const base = baseline?.summary?.[key];
  let change = '';
  if (typeof base === 'number' && base !== 0) {
    const pct = ((value - base) / base) * 100;
    const better = higherIsBetter(key) ? pct > 0 : pct < 0;
    change = `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%${Math.abs(pct) < 10 ? '' : better ? ' ✓' : ' ✗'}`;
  }
  console.log(`${key.padEnd(44)}${String(base ?? '').padStart(12)}${String(value).padStart(12)}${change.padStart(10)}`);
}
for (const k of ['wasm', 'native']) if (decode?.[k] && !decode[k].matchesJs) console.log(`\nREGRESSION: ${k} decoder output differs from the JS decoder (${decode[k].mismatches} of ${decode[k].casesCompared} cases)`);
if (syn && !syn.earlyDelivery) console.log('\nREGRESSION: messages sent before the session page loaded were lost (earlyDelivery=false)');
for (const [stage, body] of [['live', live], ['synthetic', synthetic], ['decode', decode]] as Array<[string, any]>) {
  if (body?.error) console.log(`\n${stage} failed: ${body.error}`);
}
for (const r of (live?.result?.runs || []).filter((x: any) => x.error)) console.log(`\nlive run failed: ${r.error}`);

const stamp = meta.date.replace(/[:.]/g, '-');
const resultFile = path.join(resultsDir, `${stamp}.json`);
fs.writeFileSync(resultFile, JSON.stringify({ meta, summary, decode, synthetic, live }, null, 2));
console.log(`\nFull result: ${path.relative(root, resultFile)}`);
if (flag('save-baseline')) {
  // Stages that did not run this time (live, without --live) keep their previous baseline numbers
  fs.writeFileSync(baselinePath, JSON.stringify({ meta, summary: { ...baseline?.summary, ...summary } }, null, 2) + '\n');
  console.log(`Baseline saved: ${path.relative(root, baselinePath)}`);
}
