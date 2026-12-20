// Decode benchmark: replays bitmap updates through the decoders and reports megapixels per second. bench/run.ts bundles this and runs it under Electron's Node, i.e. the
// same V8 as the app.
//
// Input: a recording made by a live run (bench/recordings/*.bin, real server traffic), or, when
// none exists, generated uncompressed 16-bpp tiles (which never reach the RLE decompressor).
//
// Reports: the path the app takes (the WebAssembly codec the session window runs, else JS), the JS
// decoder stage by stage, each colour-conversion kernel of the native build, and a correctness
// gate: WebAssembly and native output must equal JS output byte for byte on the recording and on
// fuzzed streams.
import fs from 'fs';
import * as bitmap from '../electron/rdp/bitmap';
import { wrapCodec, Decode } from '../src/codec';
import { nativeCodecLoaded, nativeDecode16, setNativeKernel } from './nativeCodec';

function loadRecording(path: string): Buffer[] {
  const file = fs.readFileSync(path);
  const updates: Buffer[] = [];
  for (let o = 0; o + 4 <= file.length;) {
    const len = file.readUInt32LE(o);
    updates.push(file.subarray(o + 4, o + 4 + len));
    o += 4 + len;
  }
  return updates;
}

// One 1600x900 desktop as raw 16-bpp 64x64 tiles, eight per update
function synthesize(): Buffer[] {
  const W = 1600, H = 900, TILE = 64, PER_UPDATE = 8;
  const rects: Buffer[] = [];
  for (let y = 0; y < H; y += TILE) {
    for (let x = 0; x < W; x += TILE) {
      const w = Math.min(TILE, W - x), h = Math.min(TILE, H - y);
      const rect = Buffer.alloc(18 + w * h * 2);
      [x, y, x + w - 1, y + h - 1, w, h, 16, 0, w * h * 2].forEach((v, i) => rect.writeUInt16LE(v, i * 2));
      for (let i = 18; i < rect.length; i++) rect[i] = (i * 2654435761) >>> 24;
      rects.push(rect);
    }
  }
  const updates: Buffer[] = [];
  for (let i = 0; i < rects.length; i += PER_UPDATE) {
    const group = rects.slice(i, i + PER_UPDATE);
    const head = Buffer.alloc(4);
    head.writeUInt16LE(1, 0);
    head.writeUInt16LE(group.length, 2);
    updates.push(Buffer.concat([head, ...group]));
  }
  return updates;
}

const recording = process.argv[2];
const updates = recording ? loadRecording(recording) : synthesize();
const allRects = updates.flatMap((u) => bitmap.parseBitmapUpdateData(u));
const megapixelsPerPass = allRects.reduce((n, r) => n + r.width * r.height, 0) / 1e6;
const r2 = (n: number) => Math.round(n * 100) / 100;

// Megapixels per second: median of five one-second rounds, after a warm-up
function rate(pass: () => void): number {
  pass(); pass();
  const rounds: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    let passes = 0;
    do { pass(); passes++; } while (performance.now() - start < 1000);
    rounds.push((megapixelsPerPass * passes) / ((performance.now() - start) / 1000));
  }
  return Math.round(rounds.sort((a, b) => a - b)[2]);
}

const jsDecode = (r: (typeof allRects)[number]) =>
  bitmap.bitmapToRGBA(r.isCompressed ? bitmap.decompressBitmap(r.data, r.bitmapWidth, r.bitmapHeight, r.bitsPerPixel) : r.data,
    r.width, r.height, r.bitsPerPixel, r.bitmapWidth, r.bitmapHeight);

// Fuzz: random and opcode-heavy streams with random geometry. Any byte string is a valid RLE
// stream to the JS decoder, so it serves as the oracle for malformed and truncated input too.
function fuzz(check: (i: number, compressed: boolean, data: Buffer, bw: number, bh: number, w: number, h: number, expected: Buffer) => void): void {
  let seed = 12345;
  const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const ops = [0x00, 0x20, 0x40, 0x60, 0x80, 0xC0, 0xD0, 0xE0, 0xF0, 0xF1, 0xF2, 0xF3, 0xF4, 0xF6, 0xF7, 0xF8, 0xF9, 0xFA, 0xFD, 0xFE, 0xA0, 0xF5, 0xFF];
  for (let i = 0; i < 100000; i++) {
    const bw = 1 + rnd(70), bh = 1 + rnd(40), w = Math.max(1, bw - rnd(5) + rnd(3)), h = Math.max(1, bh - rnd(4) + rnd(3));
    const compressed = i % 5 !== 0;
    const data = Buffer.allocUnsafe(compressed ? rnd(i % 7 === 0 ? 4 : 160) : Math.max(0, bw * bh * 2 - rnd(6)));
    for (let j = 0; j < data.length; j++) data[j] = compressed && rnd(3) === 0 ? (ops[rnd(ops.length)] | rnd(i % 3 === 0 ? 1 : 32)) & 0xFF : rnd(256);
    check(i, compressed, data, bw, bh, w, h, bitmap.bitmapToRGBA(compressed ? bitmap.decompressBitmap(data, bw, bh, 16) : data, w, h, 16, bw, bh));
  }
}

// ── the path the app takes: the update described in the main process, decoded by the WebAssembly codec ──
const wasmPath = process.env.RDPEA_CODEC_WASM; // set by bench/run.ts
const newCodec = (): Decode => wrapCodec(new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(wasmPath!))));
let codec: Decode | null = wasmPath && fs.existsSync(wasmPath) ? newCodec() : null;
const appDecode = (u: Buffer) => { const f = codec && bitmap.describeBitmapUpdate(u); return f ? codec!(f) : bitmap.decodeBitmapUpdate(u).data; };
const product = rate(() => { for (const u of updates) appDecode(u); });

let wasm: any = null;
if (codec) {
  let mismatches = 0, cases = 0;
  const same = (decoded: () => Uint8Array, expected: Buffer) => {
    cases++;
    try { if (!expected.equals(decoded())) mismatches++; } catch { mismatches++; codec = newCodec(); } // a trap leaves the instance unusable
  };
  for (const u of updates) same(() => appDecode(u), bitmap.decodeBitmapUpdate(u).data);
  fuzz((_i, compressed, data, bw, bh, w, h, expected) => same(() => codec!({
    encoded: true, data, size: w * h * 4, rects: [{ x: 0, y: 0, width: w, height: h, offset: 0, src: 0, srcLen: data.length, bw, bh, compressed }],
  }), expected));
  wasm = { matchesJs: mismatches === 0, casesCompared: cases, mismatches };
}

// ── the JS decoder, stage by stage (the only decoder off Windows) ──
const stage = { parse: 0, decompress: 0, convert: 0 };
const js = rate(() => {
  for (const update of updates) {
    let t = performance.now();
    const rects = bitmap.parseBitmapUpdateData(update);
    stage.parse += performance.now() - t;
    for (const rect of rects) {
      let data = rect.data;
      if (rect.isCompressed) {
        t = performance.now();
        data = bitmap.decompressBitmap(rect.data, rect.bitmapWidth, rect.bitmapHeight, rect.bitsPerPixel);
        stage.decompress += performance.now() - t;
      }
      t = performance.now();
      bitmap.bitmapToRGBA(data, rect.width, rect.height, rect.bitsPerPixel, rect.bitmapWidth, rect.bitmapHeight);
      stage.convert += performance.now() - t;
    }
  }
});
const stageTotal = stage.parse + stage.decompress + stage.convert;
const perMP = (ms: number) => r2((ms / stageTotal) * (1000 / js)); // share of the JS decoder's ms per megapixel

// ── native build (benchmark only): correctness gate, then each kernel ──
let native: any = null;
if (nativeCodecLoaded()) {
  const nativeDecode = (compressed: boolean, data: Buffer, bw: number, bh: number, w: number, h: number) => {
    const out = Buffer.alloc(w * h * 4);
    return nativeDecode16(compressed, data, bw, bh, w, h, out) ? out : null;
  };
  let mismatches = 0, cases = 0;
  const kernels: Array<[number, string]> = [[1, 'portable'], [2, 'avx2'], [3, 'asm']];
  for (const [kernel] of kernels) {
    setNativeKernel(kernel);
    for (const r of allRects) {
      if (r.bitsPerPixel !== 16) continue;
      cases++;
      const out = nativeDecode(r.isCompressed, r.data, r.bitmapWidth, r.bitmapHeight, r.width, r.height);
      if (!out || !out.equals(jsDecode(r))) mismatches++;
    }
  }
  fuzz((i, compressed, data, bw, bh, w, h, expected) => {
    setNativeKernel(1 + (i % 3));
    cases++;
    const out = nativeDecode(compressed, data, bw, bh, w, h);
    if (!out || !out.equals(expected)) mismatches++;
  });
  native = { matchesJs: mismatches === 0, casesCompared: cases, mismatches, kernelMegapixelsPerSecond: {} as Record<string, number> };
  for (const [kernel, name] of kernels) {
    setNativeKernel(kernel);
    native.kernelMegapixelsPerSecond[name] = rate(() => {
      for (const u of updates) {
        // One output buffer per update, as the app did when it used this build
        const rects = bitmap.parseBitmapUpdateData(u);
        const out = Buffer.alloc(rects.reduce((n, r) => n + r.width * r.height * 4, 0));
        let o = 0;
        for (const r of rects) { const len = r.width * r.height * 4; nativeDecode16(r.isCompressed, r.data, r.bitmapWidth, r.bitmapHeight, r.width, r.height, out.subarray(o, o + len)); o += len; }
      }
    });
  }
  setNativeKernel(0);
}

console.log(JSON.stringify({
  source: recording ? 'recording' : 'generated raw 16-bpp tiles (no RLE)',
  codec: codec ? 'wasm' : 'js',
  updates: updates.length,
  megapixelsPerPass: r2(megapixelsPerPass),
  compressedShare: r2(allRects.filter((r) => r.isCompressed).length / allRects.length),
  megapixelsPerSecond: product,
  js: { megapixelsPerSecond: js, msPerMegapixel: { parse: perMP(stage.parse), decompress: perMP(stage.decompress), convert: perMP(stage.convert) } },
  wasm,
  native,
}));
