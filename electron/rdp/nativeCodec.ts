// Optional native bitmap decoder (native/rdpea-codec: Rust, AVX2 when the CPU has it), loaded
// through koffi. Windows x64 only for now. Whenever it is missing, fails to load, or refuses a
// bitmap, callers fall back to the JS decoder in bitmap.ts, which produces identical bytes.
import fs from 'fs';
import path from 'path';

type Decode16 = (src: Buffer, srcLen: number, bw: number, bh: number, w: number, h: number, dst: Buffer, dstLen: number) => number;

let rle16: Decode16 | null = null;
let raw16: Decode16 | null = null;
let setKernel: ((kernel: number) => void) | null = null;
let tried = false;

function load(): void {
  tried = true;
  // RDPEA_CODEC=js forces the JS decoder (benchmark comparisons, troubleshooting)
  if (process.env.RDPEA_CODEC === 'js' || process.platform !== 'win32' || process.arch !== 'x64') return;
  const candidates = [
    process.env.RDPEA_CODEC_DLL,
    process.resourcesPath && path.join(process.resourcesPath, 'native', 'rdpea_codec.dll'),     // packaged app
    path.join(__dirname, '..', 'native', 'rdpea-codec', 'target', 'release', 'rdpea_codec.dll'), // repo checkout
  ];
  const dll = candidates.find((p): p is string => !!p && fs.existsSync(p));
  if (!dll) return;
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
 * `dst.length` must be `w * h * 4`. Returns false when the caller has to use the JS decoder.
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
