//! RGB565 (little-endian, bottom-up) to RGBA8888 (top-down), one row at a time.
//!
//! Interchangeable row kernels, all byte-identical to the lookup tables in bitmap.ts:
//!   5-bit channel: (v * 527 + 23) >> 6      6-bit channel: (v * 259 + 33) >> 6
//!
//! - `row_portable`: plain Rust, vectorised by the compiler for the baseline target (SSE2)
//! - `row_avx2`:     AVX2 intrinsics, 16 pixels per step
//! - `row_asm`:      hand-written AVX2 assembly, 32 pixels per step
//! - `row_simd128`:  WebAssembly SIMD, 8 pixels per step (the build the app ships)
//!
//! The SIMD kernels are only ever called after `is_x86_feature_detected!("avx2")`.

/// Converts `src.len() / 2` pixels. `dst.len()` must be `src.len() * 2`.
pub type RowFn = fn(src: &[u8], dst: &mut [u8]);

pub fn row_portable(src: &[u8], dst: &mut [u8]) {
    for (s, d) in src.chunks_exact(2).zip(dst.chunks_exact_mut(4)) {
        let p = u16::from_le_bytes([s[0], s[1]]) as u32;
        d[0] = (((p >> 11) * 527 + 23) >> 6) as u8;
        d[1] = ((((p >> 5) & 0x3F) * 259 + 33) >> 6) as u8;
        d[2] = (((p & 0x1F) * 527 + 23) >> 6) as u8;
        d[3] = 255;
    }
}

/// WebAssembly SIMD, 8 pixels per step. The renderer runs this build (see src/codec.ts).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub fn row_simd128(src: &[u8], dst: &mut [u8]) {
    use core::arch::wasm32::*;
    assert!(dst.len() == src.len() * 2);
    let blocks = src.len() / 16;
    let (m5, m6) = (u16x8_splat(0x1F), u16x8_splat(0x3F));
    let (k527, k23, k259, k33) = (u16x8_splat(527), u16x8_splat(23), u16x8_splat(259), u16x8_splat(33));
    let alpha = u16x8_splat(0xFF00);
    for i in 0..blocks {
        // SAFETY: i < blocks, so 16 source bytes and 32 destination bytes are in bounds (length asserted above).
        unsafe {
            let px = v128_load(src.as_ptr().add(i * 16) as *const v128);
            let r = u16x8_shr(u16x8_add(u16x8_mul(u16x8_shr(px, 11), k527), k23), 6);
            let g = u16x8_shr(u16x8_add(u16x8_mul(v128_and(u16x8_shr(px, 5), m6), k259), k33), 6);
            let b = u16x8_shr(u16x8_add(u16x8_mul(v128_and(px, m5), k527), k23), 6);
            let rg = v128_or(r, u16x8_shl(g, 8)); // bytes R,G per pixel
            let ba = v128_or(b, alpha);           // bytes B,A per pixel
            let out = dst.as_mut_ptr().add(i * 32) as *mut v128;
            v128_store(out, i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(rg, ba));
            v128_store(out.add(1), i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(rg, ba));
        }
    }
    row_portable(&src[blocks * 16..], &mut dst[blocks * 32..]);
}

#[cfg(target_arch = "x86_64")]
pub fn row_avx2(src: &[u8], dst: &mut [u8]) {
    assert!(dst.len() == src.len() * 2);
    // SAFETY: lengths checked above; the caller selected this kernel only after detecting AVX2.
    unsafe { row_avx2_impl(src, dst) }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn row_avx2_impl(src: &[u8], dst: &mut [u8]) {
    use std::arch::x86_64::*;
    let blocks = src.len() / 32; // 16 pixels each
    let m5 = _mm256_set1_epi16(0x1F);
    let m6 = _mm256_set1_epi16(0x3F);
    let k527 = _mm256_set1_epi16(527);
    let k23 = _mm256_set1_epi16(23);
    let k259 = _mm256_set1_epi16(259);
    let k33 = _mm256_set1_epi16(33);
    let alpha = _mm256_set1_epi16(0xFF00u16 as i16);
    for i in 0..blocks {
        let px = _mm256_loadu_si256(src.as_ptr().add(i * 32) as *const __m256i);
        let r = _mm256_srli_epi16::<6>(_mm256_add_epi16(_mm256_mullo_epi16(_mm256_srli_epi16::<11>(px), k527), k23));
        let g = _mm256_srli_epi16::<6>(_mm256_add_epi16(_mm256_mullo_epi16(_mm256_and_si256(_mm256_srli_epi16::<5>(px), m6), k259), k33));
        let b = _mm256_srli_epi16::<6>(_mm256_add_epi16(_mm256_mullo_epi16(_mm256_and_si256(px, m5), k527), k23));
        let rg = _mm256_or_si256(r, _mm256_slli_epi16::<8>(g)); // bytes R,G per pixel
        let ba = _mm256_or_si256(b, alpha);                     // bytes B,A per pixel
        let lo = _mm256_unpacklo_epi16(rg, ba);                 // pixels 0-3 and 8-11
        let hi = _mm256_unpackhi_epi16(rg, ba);                 // pixels 4-7 and 12-15
        let out = dst.as_mut_ptr().add(i * 64) as *mut __m256i;
        _mm256_storeu_si256(out, _mm256_permute2x128_si256::<0x20>(lo, hi));
        _mm256_storeu_si256(out.add(1), _mm256_permute2x128_si256::<0x31>(lo, hi));
    }
    row_portable(&src[blocks * 32..], &mut dst[blocks * 64..]);
}

#[cfg(target_arch = "x86_64")]
pub fn row_asm(src: &[u8], dst: &mut [u8]) {
    assert!(dst.len() == src.len() * 2);
    // SAFETY: lengths checked above; the caller selected this kernel only after detecting AVX2.
    unsafe { row_asm_impl(src, dst) }
}

/// 0x1F, 0x3F, 527, 23, 259, 33, 0xFF00: broadcast into ymm8..ymm14 by the assembly below.
#[cfg(target_arch = "x86_64")]
static ASM_CONSTANTS: [u16; 7] = [0x001F, 0x003F, 527, 23, 259, 33, 0xFF00];

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn row_asm_impl(src: &[u8], dst: &mut [u8]) {
    let blocks = src.len() / 64; // 32 pixels each
    if blocks > 0 {
        // Two independent 16-pixel lanes per iteration so the multiplies of one overlap the
        // shuffles of the other. Unaligned loads and stores: the buffers come from JS.
        core::arch::asm!(
            "vpbroadcastw ymm8,  word ptr [{k}]",
            "vpbroadcastw ymm9,  word ptr [{k} + 2]",
            "vpbroadcastw ymm10, word ptr [{k} + 4]",
            "vpbroadcastw ymm11, word ptr [{k} + 6]",
            "vpbroadcastw ymm12, word ptr [{k} + 8]",
            "vpbroadcastw ymm13, word ptr [{k} + 10]",
            "vpbroadcastw ymm14, word ptr [{k} + 12]",
            "2:",
            "vmovdqu ymm0, ymmword ptr [{s}]",
            "vmovdqu ymm4, ymmword ptr [{s} + 32]",
            // red = ((px >> 11) * 527 + 23) >> 6
            "vpsrlw  ymm1, ymm0, 11",
            "vpsrlw  ymm5, ymm4, 11",
            "vpmullw ymm1, ymm1, ymm10",
            "vpmullw ymm5, ymm5, ymm10",
            "vpaddw  ymm1, ymm1, ymm11",
            "vpaddw  ymm5, ymm5, ymm11",
            "vpsrlw  ymm1, ymm1, 6",
            "vpsrlw  ymm5, ymm5, 6",
            // green = (((px >> 5) & 0x3F) * 259 + 33) >> 6, moved to the high byte
            "vpsrlw  ymm2, ymm0, 5",
            "vpsrlw  ymm6, ymm4, 5",
            "vpand   ymm2, ymm2, ymm9",
            "vpand   ymm6, ymm6, ymm9",
            "vpmullw ymm2, ymm2, ymm12",
            "vpmullw ymm6, ymm6, ymm12",
            "vpaddw  ymm2, ymm2, ymm13",
            "vpaddw  ymm6, ymm6, ymm13",
            "vpsrlw  ymm2, ymm2, 6",
            "vpsrlw  ymm6, ymm6, 6",
            "vpsllw  ymm2, ymm2, 8",
            "vpsllw  ymm6, ymm6, 8",
            "vpor    ymm1, ymm1, ymm2", // R | G << 8
            "vpor    ymm5, ymm5, ymm6",
            // blue = ((px & 0x1F) * 527 + 23) >> 6, alpha in the high byte
            "vpand   ymm0, ymm0, ymm8",
            "vpand   ymm4, ymm4, ymm8",
            "vpmullw ymm0, ymm0, ymm10",
            "vpmullw ymm4, ymm4, ymm10",
            "vpaddw  ymm0, ymm0, ymm11",
            "vpaddw  ymm4, ymm4, ymm11",
            "vpsrlw  ymm0, ymm0, 6",
            "vpsrlw  ymm4, ymm4, 6",
            "vpor    ymm0, ymm0, ymm14", // B | 0xFF00
            "vpor    ymm4, ymm4, ymm14",
            // interleave to R,G,B,A and restore pixel order across the two 128-bit halves
            "vpunpcklwd ymm2, ymm1, ymm0",
            "vpunpckhwd ymm3, ymm1, ymm0",
            "vpunpcklwd ymm6, ymm5, ymm4",
            "vpunpckhwd ymm7, ymm5, ymm4",
            "vperm2i128 ymm0, ymm2, ymm3, 0x20",
            "vperm2i128 ymm1, ymm2, ymm3, 0x31",
            "vperm2i128 ymm4, ymm6, ymm7, 0x20",
            "vperm2i128 ymm5, ymm6, ymm7, 0x31",
            "vmovdqu ymmword ptr [{d}], ymm0",
            "vmovdqu ymmword ptr [{d} + 32], ymm1",
            "vmovdqu ymmword ptr [{d} + 64], ymm4",
            "vmovdqu ymmword ptr [{d} + 96], ymm5",
            "add {s}, 64",
            "add {d}, 128",
            "dec {n}",
            "jnz 2b",
            "vzeroupper",
            k = in(reg) ASM_CONSTANTS.as_ptr(),
            s = inout(reg) src.as_ptr() => _,
            d = inout(reg) dst.as_mut_ptr() => _,
            n = inout(reg) blocks => _,
            out("ymm0") _, out("ymm1") _, out("ymm2") _, out("ymm3") _, out("ymm4") _,
            out("ymm5") _, out("ymm6") _, out("ymm7") _, out("ymm8") _, out("ymm9") _,
            out("ymm10") _, out("ymm11") _, out("ymm12") _, out("ymm13") _, out("ymm14") _,
            options(nostack),
        );
    }
    row_portable(&src[blocks * 64..], &mut dst[blocks * 128..]);
}

/// Flip and convert a whole bitmap. Mirrors `bitmapToRGBA` for 16 bpp: `data` is `stride` pixels
/// wide and `src_h` rows tall, the output is `w` by `h`; rows the source does not cover stay zero.
pub fn to_rgba(data: &[u8], stride: usize, src_h: usize, w: usize, h: usize, dst: &mut [u8], row: RowFn) {
    for y in 0..h {
        let out = &mut dst[y * w * 4..(y + 1) * w * 4];
        let start = match src_h.checked_sub(1 + y) {
            Some(src_y) => src_y * stride * 2,
            None => { out.fill(0); continue; }
        };
        match data.get(start..start + w * 2) {
            Some(line) => row(line, out),
            None => out.fill(0),
        }
    }
}
