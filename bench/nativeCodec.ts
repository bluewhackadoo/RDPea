// Benchmark only: the native build of native/rdpea-codec (Rust, AVX2 when the CPU has it), loaded
// through koffi so bench/decode.ts can compare its kernels. Windows x64. The app itself ships the
// WebAssembly build of the same code (src/codec.ts).
import fs from 'fs';

type Decode16 = (src: Buffer, srcLen: number, bw: number, bh: number, w: number, h: number, dst: Buffer, dstLen: number) => number;

let rle16: Decode16 | null = null;
let raw16: Decode16 | null = null;
let setKernel: ((kernel: number) => void) | null = null;
let tried = false;

function load(): void {
  tried = true;
  const dll = process.env.RDPEA_CODEC_DLL; // set by bench/run.ts
  if (process.platform !== 'win32' || process.arch !== 'x64' || !dll || !fs.existsSync(dll)) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const lib = require('koffi').load(dll);
    const signature = ['void *', 'size_t', 'uint32', 'uint32', 'uint32', 'uint32', 'void *', 'size_t'];
    rle16 = lib.func('rdpea_decode_rle16', 'int32', signature);
    raw16 = lib.func('rdpea_convert16', 'int32', signature);
    setKernel = lib.func('rdpea_set_kernel', 'void', ['uint32']);
    console.log(`[codec] native decoder loaded (${lib.func('rdpea_has_avx2', 'uint32', [])() ? 'AVX2' : 'portable'})`);
  } catch (err: any) {
    rle16 = raw16 = setKernel = null;
    console.warn('[codec] native decoder unavailable, using JS:', err?.message || err);
  }
}

export function nativeCodecLoaded(): boolean {
  if (!tried) load();
  return rle16 !== null;
}

/**
 * Decode one 16-bpp bitmap (RLE-compressed or raw, bottom-up) into `dst` as top-down RGBA.
 * `dst.length` must be `w * h * 4`. Returns false when the DLL is not loaded or refuses the bitmap.
 */
export function nativeDecode16(compressed: boolean, src: Buffer, bw: number, bh: number, w: number, h: number, dst: Buffer): boolean {
  if (!tried) load();
  const decode = compressed ? rle16 : raw16;
  return decode !== null && decode(src, src.length, bw, bh, w, h, dst, dst.length) === 0;
}

/** Benchmark only: 0 = best available, 1 = portable, 2 = AVX2 intrinsics, 3 = hand-written AVX2 assembly. */
export function setNativeKernel(kernel: number): void {
  if (!tried) load();
  setKernel?.(kernel);
}
