// Decode benchmark: replays bitmap updates through the main-process decoder
// (parse → RLE decompress → RGBA convert) and reports megapixels per second.
// bench/run.ts bundles this and runs it under Electron's Node, i.e. the same V8 as the app.
//
// Input: a recording made by a live run (bench/recordings/*.bin, real server traffic), or,
// when none exists, generated uncompressed 16-bpp tiles. The generated set never touches the
// RLE decompressor, so only a recording gives the full picture.
import fs from 'fs';
import * as bitmap from '../electron/rdp/bitmap';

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

const stage = { parse: 0, decompress: 0, convert: 0 };
let pixels = 0, compressedRects = 0, rectCount = 0;

function pass(): void {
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
        compressedRects++;
      }
      t = performance.now();
      bitmap.bitmapToRGBA(data, rect.width, rect.height, rect.bitsPerPixel, rect.bitmapWidth, rect.bitmapHeight);
      stage.convert += performance.now() - t;
      pixels += rect.width * rect.height;
      rectCount++;
    }
  }
}

const reset = () => { stage.parse = stage.decompress = stage.convert = 0; pixels = compressedRects = rectCount = 0; };

pass(); pass(); // warm up the JIT
const rounds: Array<{ mps: number; parse: number; decompress: number; convert: number }> = [];
let megapixelsPerPass = 0, compressedShare = 0;
for (let round = 0; round < 5; round++) {
  reset();
  const start = performance.now();
  let passes = 0;
  do { pass(); passes++; } while (performance.now() - start < 1000);
  const mp = pixels / 1e6;
  megapixelsPerPass = mp / passes;
  compressedShare = compressedRects / rectCount;
  rounds.push({ mps: mp / ((performance.now() - start) / 1000), parse: stage.parse / mp, decompress: stage.decompress / mp, convert: stage.convert / mp });
}
rounds.sort((a, b) => a.mps - b.mps);
const median = rounds[2];
const r2 = (n: number) => Math.round(n * 100) / 100;

console.log(JSON.stringify({
  source: recording ? 'recording' : 'generated raw 16-bpp tiles (no RLE)',
  updates: updates.length,
  megapixelsPerPass: r2(megapixelsPerPass),
  compressedShare: r2(compressedShare),
  megapixelsPerSecond: Math.round(median.mps),
  msPerMegapixel: { parse: r2(median.parse), decompress: r2(median.decompress), convert: r2(median.convert) },
}));
