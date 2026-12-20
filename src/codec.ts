// The bitmap decoder (native/rdpea-codec, Rust) as WebAssembly. The session window runs it so that
// only the compressed update crosses IPC. Its output is byte-identical to the JS decoder in
// electron/rdp/bitmap.ts: tests/codec.test.ts and every benchmark run compare the two.
import type { EncodedFrameIPC } from './types';

/** RGBA for every rect of the frame, each at its `offset`. The view is valid until the next call. Throws if decoding fails. */
export type Decode = (frame: EncodedFrameIPC) => Uint8Array;

export function wrapCodec(instance: WebAssembly.Instance): Decode {
  const x = instance.exports as any;
  return ({ data, size, rects }) => {
    const inPtr = x.rdpea_buffer(0, data.length), outPtr = x.rdpea_buffer(1, size);
    new Uint8Array(x.memory.buffer, inPtr, data.length).set(data);
    for (const r of rects) {
      const len = r.width * r.height * 4;
      // The exports take raw addresses in the module's memory: keep every range inside the two buffers
      if (!(r.src >= 0 && r.srcLen >= 0 && r.src + r.srcLen <= data.length && r.offset >= 0 && r.offset + len <= size)) throw new Error('rect out of range');
      const rc = (r.compressed ? x.rdpea_decode_rle16 : x.rdpea_convert16)(inPtr + r.src, r.srcLen, r.bw, r.bh, r.width, r.height, outPtr + r.offset, len);
      if (rc !== 0) throw new Error(`decoder refused a bitmap (${rc})`);
    }
    // Taken last: decoding can grow the module's memory, which detaches earlier views
    return new Uint8Array(x.memory.buffer, outPtr, size);
  };
}

export const instantiateCodec = async (wasm: BufferSource): Promise<Decode> => wrapCodec((await WebAssembly.instantiate(wasm)).instance);
