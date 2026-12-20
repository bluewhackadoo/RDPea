//! Bitmap decoder for the RDPea Electron client.
//!
//! The app ships the WebAssembly build (wasm32-unknown-unknown), which the session window runs so
//! that only compressed data crosses IPC. The native build (a DLL loaded through koffi) exists for
//! the benchmark, which compares its kernels.
//!
//! The input is whatever the RDP server sent, so the exported functions validate every length
//! and never read or write outside the buffers they are given. In the native build a panic is
//! caught and reported as an error code; in WebAssembly it traps, and the page hands decoding
//! back to the main process.

#[cfg(not(target_endian = "little"))]
compile_error!("rdpea-codec assumes a little-endian target");

mod convert;
mod rle16;

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, Ordering};

/// Largest bitmap accepted, in pixels. RDP dimensions are 16-bit, so a hostile server could
/// otherwise ask for a multi-gigabyte scratch buffer.
const MAX_PIXELS: usize = 1 << 26;

/// Colour-conversion kernel: 0 = best available (AVX2 intrinsics), 1 = portable, 2 = AVX2 intrinsics,
/// 3 = hand-written AVX2 assembly. The assembly measured within 1% of the intrinsics, so it is not
/// the default; it stays selectable so the benchmark can keep comparing the three.
static KERNEL: AtomicU32 = AtomicU32::new(0);

thread_local! {
    static SCRATCH: RefCell<Vec<u16>> = const { RefCell::new(Vec::new()) };
}

fn row_kernel() -> convert::RowFn {
    #[cfg(target_arch = "x86_64")]
    if is_x86_feature_detected!("avx2") {
        return match KERNEL.load(Ordering::Relaxed) {
            1 => convert::row_portable,
            3 => convert::row_asm,
            _ => convert::row_avx2,
        };
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    return convert::row_simd128;
    #[allow(unreachable_code)]
    convert::row_portable
}

#[no_mangle]
pub extern "C" fn rdpea_set_kernel(kernel: u32) {
    KERNEL.store(kernel, Ordering::Relaxed);
}

/// 1 when the SIMD kernels can run on this CPU.
#[no_mangle]
pub extern "C" fn rdpea_has_avx2() -> u32 {
    #[cfg(target_arch = "x86_64")]
    { is_x86_feature_detected!("avx2") as u32 }
    #[cfg(not(target_arch = "x86_64"))]
    { 0 }
}

fn checked_dims(bw: u32, bh: u32, w: u32, h: u32, dst_len: usize) -> Option<(usize, usize, usize, usize)> {
    let (bw, bh, w, h) = (bw as usize, bh as usize, w as usize, h as usize);
    if bw == 0 || bh == 0 || bw.checked_mul(bh)? > MAX_PIXELS { return None; }
    if w.checked_mul(h)?.checked_mul(4)? != dst_len { return None; }
    Some((bw, bh, w, h))
}

/// Decompress one RLE-compressed 16-bpp bitmap (`bw` x `bh`, bottom-up) and write it as top-down
/// RGBA (`w` x `h`) into `dst`. `dst_len` must be exactly `w * h * 4`.
/// Returns 0 on success, a negative value if the arguments are unusable or decoding failed.
///
/// # Safety
/// `src` must be valid for `src_len` bytes of reads and `dst` for `dst_len` bytes of writes.
#[no_mangle]
pub unsafe extern "C" fn rdpea_decode_rle16(
    src: *const u8, src_len: usize, bw: u32, bh: u32, w: u32, h: u32, dst: *mut u8, dst_len: usize,
) -> i32 {
    if src.is_null() || dst.is_null() { return -1; }
    let Some((bw, bh, w, h)) = checked_dims(bw, bh, w, h, dst_len) else { return -2 };
    let src = std::slice::from_raw_parts(src, src_len);
    let dst = std::slice::from_raw_parts_mut(dst, dst_len);
    let done = catch_unwind(AssertUnwindSafe(|| {
        SCRATCH.with(|scratch| {
            let mut pixels = scratch.borrow_mut();
            pixels.clear();
            pixels.resize(bw * bh, 0);
            rle16::decompress(src, &mut pixels, bw);
            // SAFETY: a u16 slice viewed as bytes; same memory, little-endian target.
            let bytes = std::slice::from_raw_parts(pixels.as_ptr() as *const u8, pixels.len() * 2);
            convert::to_rgba(bytes, bw, bh, w, h, dst, row_kernel());
        })
    }));
    if done.is_ok() { 0 } else { -3 }
}

/// Convert one uncompressed 16-bpp bitmap (`bw` x `bh`, bottom-up, `src_len` bytes) to top-down RGBA.
///
/// # Safety
/// `src` must be valid for `src_len` bytes of reads and `dst` for `dst_len` bytes of writes.
#[no_mangle]
pub unsafe extern "C" fn rdpea_convert16(
    src: *const u8, src_len: usize, bw: u32, bh: u32, w: u32, h: u32, dst: *mut u8, dst_len: usize,
) -> i32 {
    if src.is_null() || dst.is_null() { return -1; }
    let Some((bw, bh, w, h)) = checked_dims(bw, bh, w, h, dst_len) else { return -2 };
    let src = std::slice::from_raw_parts(src, src_len);
    let dst = std::slice::from_raw_parts_mut(dst, dst_len);
    let done = catch_unwind(AssertUnwindSafe(|| convert::to_rgba(src, bw, bh, w, h, dst, row_kernel())));
    if done.is_ok() { 0 } else { -3 }
}

/// WebAssembly build only (the renderer decodes there): a region of this module's memory for the
/// caller to fill (`which` 0, the update as received) or read (`which` 1, the RGBA output).
/// The pointer is valid until the next call with the same `which`.
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn rdpea_buffer(which: u32, len: usize) -> *mut u8 {
    thread_local! {
        static BUFFERS: RefCell<[Vec<u8>; 2]> = const { RefCell::new([Vec::new(), Vec::new()]) };
    }
    BUFFERS.with(|b| {
        let mut b = b.borrow_mut();
        let v = &mut b[(which & 1) as usize];
        if v.len() < len { v.resize(len, 0); }
        v.as_mut_ptr()
    })
}
