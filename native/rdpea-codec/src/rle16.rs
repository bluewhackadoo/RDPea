//! Interleaved RLE decompression for 16-bpp bitmaps (MS-RDPBCGR 2.2.9.1.1.3.1.2.4).
//!
//! A faithful port of `decompressRLE16` in electron/rdp/bitmap.ts: same output for every input,
//! including truncated and malformed streams (the fuzz test in tests/ compares the two). The input
//! comes from the server, so this file is safe Rust only: every access is bounds-checked or clipped.
//!
//! `dst` holds pixels, bottom-up exactly as the server sends them, and must be zero-filled.
//! `row` is the bitmap width in pixels.

pub fn decompress(src: &[u8], dst: &mut [u16], row: usize) {
    let n = dst.len();
    let mut s = 0usize; // read position in src
    let mut d = 0usize; // write position in dst, in pixels
    let mut fg: u16 = 0xFFFF;
    let mut insert_fg = false;
    let mut first_line = true;

    // A 16-bit read past the end yields zero bits, as `src[i] | (src[i + 1] << 8)` does in JS
    let rd16 = |i: usize| -> u16 {
        src.get(i).copied().unwrap_or(0) as u16 | (src.get(i + 1).copied().unwrap_or(0) as u16) << 8
    };

    while s < src.len() && d < n {
        if first_line && d >= row {
            first_line = false;
            insert_fg = false;
        }

        let byte = src[s];
        let code = if byte & 0xC0 != 0xC0 {
            byte >> 5 // regular order: top three bits
        } else if byte & 0xF0 == 0xF0 {
            byte // mega-mega and special orders: the whole byte
        } else {
            byte >> 4 // lite order: top nibble
        };

        // Run lengths. When the extension byte is missing the JS arithmetic becomes NaN and
        // decoding stops, hence the early return.
        macro_rules! regular {
            ($mask:expr, $base:expr) => {{
                let mut rl = (byte & $mask) as usize;
                s += 1;
                if rl == 0 {
                    match src.get(s) {
                        Some(&b) => { rl = b as usize + $base; s += 1; }
                        None => return,
                    }
                }
                rl
            }};
        }
        macro_rules! fgbg_len {
            ($mask:expr) => {{
                let mut rl = (byte & $mask) as usize;
                s += 1;
                if rl == 0 {
                    match src.get(s) {
                        Some(&b) => { rl = b as usize + 1; s += 1; }
                        None => return,
                    }
                } else {
                    rl *= 8;
                }
                rl
            }};
        }
        macro_rules! mega {
            () => {{
                s += 1;
                let rl = rd16(s) as usize;
                s += 2;
                rl
            }};
        }

        // Background runs are the only orders that arm the "insert foreground pixel" rule
        if code == 0 || code == 0xF0 {
            let rl = if code == 0 { regular!(0x1F, 32) } else { mega!() };
            let len = clip(d, rl, n);
            if len > 0 && insert_fg {
                // The first pixel is XORed before the rest is copied: a run longer than one row
                // reads its own first pixel back.
                dst[d] = if d >= row { dst[d - row] ^ fg } else { fg };
                xor_prev(dst, d + 1, len - 1, row, 0);
            } else if len > 0 {
                xor_prev(dst, d, len, row, 0);
            }
            d += rl;
            insert_fg = true;
            continue;
        }
        insert_fg = false;

        match code {
            1 => { let rl = regular!(0x1F, 32); fg_run(dst, d, rl, row, fg); d += rl; }
            2 => { let rl = fgbg_len!(0x1F); fgbg(dst, d, src, s, rl, row, fg); s += (rl + 7) / 8; d += rl; }
            3 => { let rl = regular!(0x1F, 32); let c = rd16(s); s += 2; color_run(dst, d, rl, c); d += rl; }
            4 => { let rl = regular!(0x1F, 32); color_image(dst, d, src, s, rl); s += rl * 2; d += rl; }
            0x0C => { let rl = regular!(0x0F, 16); fg = rd16(s); s += 2; fg_run(dst, d, rl, row, fg); d += rl; }
            0x0D => { let rl = fgbg_len!(0x0F); fg = rd16(s); s += 2; fgbg(dst, d, src, s, rl, row, fg); s += (rl + 7) / 8; d += rl; }
            0x0E => { let rl = regular!(0x0F, 16); let c1 = rd16(s); let c2 = rd16(s + 2); s += 4; dithered(dst, d, rl, c1, c2); d += rl * 2; }
            0xF1 => { let rl = mega!(); fg_run(dst, d, rl, row, fg); d += rl; }
            0xF2 => { let rl = mega!(); fgbg(dst, d, src, s, rl, row, fg); s += (rl + 7) / 8; d += rl; }
            0xF3 => { let rl = mega!(); let c = rd16(s); s += 2; color_run(dst, d, rl, c); d += rl; }
            0xF4 => { let rl = mega!(); color_image(dst, d, src, s, rl); s += rl * 2; d += rl; }
            0xF6 => { let rl = mega!(); fg = rd16(s); s += 2; fg_run(dst, d, rl, row, fg); d += rl; }
            0xF7 => { let rl = mega!(); fg = rd16(s); s += 2; fgbg(dst, d, src, s, rl, row, fg); s += (rl + 7) / 8; d += rl; }
            0xF8 => { let rl = mega!(); let c1 = rd16(s); let c2 = rd16(s + 2); s += 4; dithered(dst, d, rl, c1, c2); d += rl * 2; }
            0xF9 => { s += 1; fgbg_fixed(dst, d, row, fg, 0x03); d += 8; }
            0xFA => { s += 1; fgbg_fixed(dst, d, row, fg, 0x05); d += 8; }
            0xFD => { s += 1; if d < n { dst[d] = 0xFFFF; } d += 1; }
            0xFE => { s += 1; if d < n { dst[d] = 0; } d += 1; }
            _ => { s += 1; }
        }
    }
}

/// How many of `count` pixels starting at `d` fit in a buffer of `n`.
#[inline]
fn clip(d: usize, count: usize, n: usize) -> usize {
    if d >= n { 0 } else { count.min(n - d) }
}

/// dst[p] = (pixel one row up, or 0 on the first row) ^ x, for `len` pixels from `d`, in order.
/// Caller guarantees d + len <= dst.len().
#[inline]
fn xor_prev(dst: &mut [u16], mut d: usize, mut len: usize, row: usize, x: u16) {
    if d < row {
        let k = len.min(row - d);
        dst[d..d + k].fill(x);
        d += k;
        len -= k;
    }
    // At most `row` pixels at a time: such a chunk never overlaps the row it copies from
    while len > 0 {
        let k = len.min(row);
        let (head, tail) = dst.split_at_mut(d);
        let above = &head[d - row..d - row + k];
        if x == 0 {
            tail[..k].copy_from_slice(above);
        } else {
            for (out, &up) in tail[..k].iter_mut().zip(above) { *out = up ^ x; }
        }
        d += k;
        len -= k;
    }
}

#[inline]
fn fg_run(dst: &mut [u16], d: usize, count: usize, row: usize, fg: u16) {
    let len = clip(d, count, dst.len());
    if len > 0 { xor_prev(dst, d, len, row, fg); }
}

/// One mask bit per pixel: set = pixel above ^ fg, clear = pixel above. Mask bytes past the end read as 0.
#[inline]
fn fgbg(dst: &mut [u16], d: usize, src: &[u8], mask_at: usize, count: usize, row: usize, fg: u16) {
    let len = clip(d, count, dst.len());
    let mut i = 0;
    while i < len {
        let mask = src.get(mask_at + (i >> 3)).copied().unwrap_or(0);
        let k = (len - i).min(8);
        let p = d + i;
        if p >= row && row >= 8 {
            // One mask byte, up to 8 pixels, no branches: the row above cannot overlap this chunk
            let (head, tail) = dst.split_at_mut(p);
            let above = &head[p - row..p - row + k];
            for (j, (out, &up)) in tail[..k].iter_mut().zip(above).enumerate() {
                *out = up ^ (fg & 0u16.wrapping_sub(((mask >> j) & 1) as u16));
            }
        } else {
            for j in 0..k {
                let above = if p + j >= row { dst[p + j - row] } else { 0 };
                dst[p + j] = if (mask >> j) & 1 != 0 { above ^ fg } else { above };
            }
        }
        i += k;
    }
}

#[inline]
fn fgbg_fixed(dst: &mut [u16], d: usize, row: usize, fg: u16, mask: u8) {
    let len = clip(d, 8, dst.len());
    for i in 0..len {
        let p = d + i;
        let above = if p >= row { dst[p - row] } else { 0 };
        dst[p] = if (mask >> i) & 1 != 0 { above ^ fg } else { above };
    }
}

#[inline]
fn color_run(dst: &mut [u16], d: usize, count: usize, color: u16) {
    let len = clip(d, count, dst.len());
    if len > 0 { dst[d..d + len].fill(color); }
}

/// Raw pixels copied from the stream. The copy is counted in bytes, as in JS, so a stream that ends
/// mid-pixel still delivers that pixel's low byte.
#[inline]
fn color_image(dst: &mut [u16], d: usize, src: &[u8], s: usize, count: usize) {
    let room = clip(d, count, dst.len()) * 2;
    let bytes = room.min(src.len().saturating_sub(s));
    let full = bytes / 2;
    for i in 0..full {
        dst[d + i] = src[s + 2 * i] as u16 | (src[s + 2 * i + 1] as u16) << 8;
    }
    if bytes % 2 == 1 {
        dst[d + full] = src[s + bytes - 1] as u16;
    }
}

#[inline]
fn dithered(dst: &mut [u16], d: usize, count: usize, c1: u16, c2: u16) {
    let n = dst.len();
    let mut p = d;
    for _ in 0..count {
        if p >= n { break; }
        dst[p] = c1;
        if p + 1 < n { dst[p + 1] = c2; }
        p += 2;
    }
}
