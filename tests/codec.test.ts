import { test, expect } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { describeBitmapUpdate, decodeBitmapUpdate } from '../electron/rdp/bitmap';
import { wrapCodec } from '../src/codec';

const wasm = path.join(__dirname, '..', 'native', 'rdpea-codec', 'target', 'wasm32-unknown-unknown', 'release', 'rdpea_codec.wasm');

// Needs `bun run build:codec`. bench/decode.ts runs the long version of this (recorded traffic, 100k cases).
test.skipIf(!fs.existsSync(wasm))('WebAssembly codec paints the same bytes as the JS decoder', () => {
  const decode = wrapCodec(new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(wasm))));
  let seed = 7;
  const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  for (let i = 0; i < 3000; i++) {
    // An update of 1-3 bitmaps, raw or RLE (random bytes are a valid, if odd, RLE stream)
    const parts: Buffer[] = [Buffer.from([1, 0, 1 + (i % 3), 0])];
    for (let n = 0; n < 1 + (i % 3); n++) {
      const bw = 1 + rnd(70), bh = 1 + rnd(40), w = Math.max(1, bw - rnd(3)), h = Math.max(1, bh - rnd(3));
      const compressed = rnd(4) !== 0;
      const data = Buffer.alloc(compressed ? rnd(200) : bw * bh * 2);
      for (let j = 0; j < data.length; j++) data[j] = rnd(256);
      const head = Buffer.alloc(18);
      [rnd(500), rnd(500), 0, 0, bw, bh, 16, compressed ? 0x0401 : 0, data.length].forEach((v, k) => head.writeUInt16LE(v, k * 2));
      head.writeUInt16LE(head.readUInt16LE(0) + w - 1, 4);
      head.writeUInt16LE(head.readUInt16LE(2) + h - 1, 6);
      parts.push(head, data);
    }
    const update = Buffer.concat(parts);
    const frame = describeBitmapUpdate(update)!;
    const expected = decodeBitmapUpdate(update);
    expect(frame.rects.map(({ x, y, width, height, offset }) => ({ x, y, width, height, offset }))).toEqual(expected.rects);
    expect(expected.data.equals(decode(frame))).toBe(true);
  }
});

test('updates the session window cannot decode are left to the main process', () => {
  const update = Buffer.alloc(4 + 18 + 12);
  [1, 1, 0, 0, 1, 1, 2, 2, 24, 0, 12].forEach((v, k) => update.writeUInt16LE(v, k * 2)); // one raw 2x2 bitmap at 24 bpp
  expect(describeBitmapUpdate(update)).toBeNull();
  expect(decodeBitmapUpdate(update).rects.length).toBe(1);
});
