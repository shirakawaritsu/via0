use crate::{geometry::Warp, receiver::ConfirmedLogical, wire::*};
use crate::ldpc::{decode_with_code, N};

const S: usize = 17;
const SPREAD_LUT: [u16; N] = {
    let mut lut = [0u16; N];
    let mut i = 0;
    while i < N {
        lut[i] = ((i * 389 + 97) % N) as u16;
        i += 1;
    }
    lut
};
#[inline(always)]
fn spread(i: usize) -> usize {
    SPREAD_LUT[i] as usize
}
fn pam(a: u8, b: u8) -> i16 {
    (if a == 0 { 1 } else { -1 }) * (if b == 0 { 3 } else { 1 })
}
fn training(x: usize, y: usize, phase: u32) -> [i16; 2] {
    let v = mix((x as u32 + (y as u32) * 479).wrapping_mul(83) + phase * 7);
    [
        pam((v & 1) as u8, ((v >> 1) & 1) as u8),
        pam(((v >> 2) & 1) as u8, ((v >> 3) & 1) as u8),
    ]
}
pub fn tile_dims(l: Layout) -> (usize, usize) {
    if l.nx != l.ny {
        if l.dense {
            (18, 11)
        } else {
            (16, 10)
        }
    } else {
        (9, 9)
    }
}
pub fn dims(l: Layout) -> (usize, usize) {
    let (nx, ny) = tile_dims(l);
    (nx * S, ny * S)
}
fn location(nx: usize, t: usize, i: usize, c: usize) -> (usize, usize, usize) {
    if nx >= 16 {
        let col = if nx == 16 && t % 2 == 0 {
            (t % nx / 2 + ((i + 3 * (i / 8)) % 8)) % (nx / 2)
        } else {
            t % nx / 2
        };
        (
            t / nx * nx + col * 2 + i / 128,
            2 * (i % 128) + c / 2,
            t % 2,
        )
    } else {
        (t, i, c % 2)
    }
}
fn addresses(nx: usize, ny: usize) -> &'static [u16] {
    use std::sync::OnceLock;
    static MAP: [OnceLock<Vec<u16>>; 3] = [const { OnceLock::new() }; 3];
    let profile = match nx {
        9 => 0,
        16 => 1,
        18 => 2,
        _ => unreachable!(),
    };
    MAP[profile].get_or_init(|| {
        let mut offsets = Vec::with_capacity(nx * ny * 256);
        for t in 0..nx * ny {
            for i in 0..256 {
                let (p, pos, _) = location(nx, t, i, 0);
                let k = (p / nx * S + 1 + pos / 16) * nx * S + p % nx * S + 1 + pos % 16;
                offsets.push(u16::try_from(k).unwrap());
            }
        }
        offsets
    })
}

pub fn grid(l: Layout, epoch: u32, packets: &[[u8; PACKET]], out: &mut [u8]) {
    let (nx, ny) = tile_dims(l);
    let (w, h) = (nx * S, ny * S);
    let index = |[r, b]: [i16; 2]| ((r + 3) * 2 + (b + 3) / 2) as u8;
    let map = addresses(nx, ny);
    for y in 0..h {
        for x in (0..w).step_by(if y % S == 0 { 1 } else { S }) {
            out[y * w + x] = index(training(x, y, epoch & 3));
        }
    }
    for order in 0..nx * ny {
        let t = if nx >= 16 {
            order * 2 % (nx * ny) + order / (nx * ny / 2)
        } else {
            order
        };
        let bits = crate::spectrum::code(packets[t], t);
        let b = |j: usize| {
            let pos = spread(j);
            (bits[pos / 32] >> (pos % 32) & 1) as u8
        };
        for (i, &offset) in map[t * 256..][..256].iter().enumerate() {
            let k = offset as usize;
            let j = i * 4;
            if nx >= 16 {
                let first = (b(j) << 2) | b(j + 1);
                let second = (b(j + 2) << 2) | b(j + 3);
                if t % 2 == 0 {
                    out[k] = 15 ^ (first * 3);
                    out[k + 1] = 15 ^ (second * 3);
                } else {
                    out[k] ^= first;
                    out[k + 1] ^= second;
                }
            } else {
                out[k] = index([pam(b(j), b(j + 1)), pam(b(j + 2), b(j + 3))]);
            }
        }
    }
    if nx >= 16 {
        for y in 1..h - 1 {
            for x in 1..w - 1 {
                let i = y * w + x;
                let axis = (x + y) & 1;
                let bit = if axis == 0 { 8 } else { 2 };
                let n = [i - 1, i + 1, i - w, i + w]
                    .into_iter()
                    .filter(|&k| out[k] & bit != 0)
                    .count();
                let positive = n < 2 || n == 2 && out[i] & bit != 0;
                out[i] |= 64 | (axis as u8) << 7;
                if !positive {
                    out[i] ^= 64;
                }
            }
        }
    }
}

type Pair = [f32; 2];
pub struct UV<'a> {
    pub y: Option<crate::geometry::Plane<'a>>,
    pub data: &'a [u8],
    pub planar: Option<(&'a [u8], usize)>,
    pub stride: usize,
    pub w: usize,
    pub h: usize,
    pub scale: (f64, f64),
}
impl UV<'_> {
    #[inline(always)]
    pub(crate) fn at(&self, x: f64, y: f64) -> Pair {
        let x = x * self.scale.0;
        let y = y * self.scale.1;
        if x < 0. || y < 0. || x >= (self.w - 1) as f64 || y >= (self.h - 1) as f64 {
            return [0.; 2];
        }
        let i = x as usize;
        let j = y as usize;
        let dx = (x - i as f64) as f32;
        let dy = (y - j as f64) as f32;
        if let Some((cr, step)) = self.planar {
            let interp = |data: &[u8], stride: usize| {
                let n = j * stride + i;
                let a = data[n] as f32;
                let b = data[n + 1] as f32;
                let u = data[n + stride] as f32;
                let v = data[n + stride + 1] as f32;
                (a + (b - a) * dx) * (1. - dy) + (u + (v - u) * dx) * dy - 128.
            };
            return [interp(self.data, self.stride), interp(cr, step)];
        }
        let n = j * self.stride + 2 * i;
        unsafe {
            let p = self.data.as_ptr().add(n);
            let q = p.add(self.stride);
            let a0 = *p as f32;
            let b0 = *p.add(2) as f32;
            let u0 = *q as f32;
            let v0 = *q.add(2) as f32;
            let a1 = *p.add(1) as f32;
            let b1 = *p.add(3) as f32;
            let u1 = *q.add(1) as f32;
            let v1 = *q.add(3) as f32;
            [
                (a0 + (b0 - a0) * dx) * (1. - dy) + (u0 + (v0 - u0) * dx) * dy - 128.,
                (a1 + (b1 - a1) * dx) * (1. - dy) + (u1 + (v1 - u1) * dx) * dy - 128.,
            ]
        }
    }
}

fn cubic_lut() -> &'static [[f32; 4]; 256] {
    use std::sync::OnceLock;
    static LUT: OnceLock<[[f32; 4]; 256]> = OnceLock::new();
    LUT.get_or_init(|| {
        std::array::from_fn(|idx| {
            let t = idx as f32 * (1. / 256.);
            let u = 1. - t;
            [
                -0.65 * t * u * u,
                1. - 2.35 * t * t + 1.35 * t * t * t,
                1. - 2.35 * u * u + 1.35 * u * u * u,
                -0.65 * u * t * t,
            ]
        })
    })
}

fn cubic(uv: &UV, x: f64, y: f64) -> Pair {
    let (x, y) = (x * uv.scale.0, y * uv.scale.1);
    if x < 1. || y < 1. || x >= uv.w.saturating_sub(2) as f64 || y >= uv.h.saturating_sub(2) as f64
    {
        return uv.at(x / uv.scale.0, y / uv.scale.1);
    }
    let lut = cubic_lut();
    let ix = x as usize;
    let iy = y as usize;
    let hx = lut[((x - ix as f64) * 256.0) as usize & 255];
    let hy = lut[((y - iy as f64) * 256.0) as usize & 255];
    let mut r0 = -128.0f32;
    let mut r1 = -128.0f32;
    let base = (iy - 1) * uv.stride + (ix - 1) * 2;
    unsafe {
        let mut ptr = uv.data.as_ptr().add(base);
        for j in 0..4 {
            let wy = hy[j];
            let a0 = hx[0] * (*ptr as f32)
                + hx[1] * (*ptr.add(2) as f32)
                + hx[2] * (*ptr.add(4) as f32)
                + hx[3] * (*ptr.add(6) as f32);
            let a1 = hx[0] * (*ptr.add(1) as f32)
                + hx[1] * (*ptr.add(3) as f32)
                + hx[2] * (*ptr.add(5) as f32)
                + hx[3] * (*ptr.add(7) as f32);
            r0 += wy * a0;
            r1 += wy * a1;
            ptr = ptr.add(uv.stride);
        }
    }
    [r0, r1]
}

fn normalize_chroma(data: &mut [Pair], w: usize, h: usize, prefix: &mut Vec<[f32; 4]>) {
    let stride = w + 1;
    let total = stride * (h + 1);
    if prefix.len() < total {
        prefix.resize(total, [0.; 4]);
    }
    prefix[..stride].fill([0.; 4]);
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        for y in 0..h {
            prefix[(y + 1) * stride] = [0.; 4];
            let mut sum = f32x4_splat(0.0);
            let d_row = data.as_ptr().add(y * w);
            let p_prev = prefix.as_ptr().add(y * stride + 1);
            let p_curr = prefix.as_mut_ptr().add((y + 1) * stride + 1);
            for x in 0..w {
                let v = *d_row.add(x);
                let vals = f32x4(v[0], v[1], v[0] * v[0], v[1] * v[1]);
                sum = f32x4_add(sum, vals);
                let up = v128_load(p_prev.add(x) as *const v128);
                v128_store(p_curr.add(x) as *mut v128, f32x4_add(up, sum));
            }
        }
        let c4 = f32x4_splat(4.0);
        let c20 = f32x4_splat(20.0);
        let c05 = f32x4_splat(0.5);
        let c30 = f32x4_splat(3.0);
        let c085 = f32x4_splat(0.85);
        for y in 0..h {
            let ya = y.saturating_sub(8);
            let yb = (y + 9).min(h);
            let dy = (yb - ya) as f32;
            let p_yb = prefix.as_ptr().add(yb * stride);
            let p_ya = prefix.as_ptr().add(ya * stride);
            let d_row = data.as_mut_ptr().add(y * w);
            let mut x = 0;
            while x + 1 < w {
                let xa0 = x.saturating_sub(8);
                let xb0 = (x + 9).min(w);
                let inv0 = f32x4_splat(1.0 / ((xb0 - xa0) as f32 * dy));
                let s0 = f32x4_mul(
                    f32x4_sub(
                        f32x4_add(
                            v128_load(p_yb.add(xb0) as *const v128),
                            v128_load(p_ya.add(xa0) as *const v128),
                        ),
                        f32x4_add(
                            v128_load(p_yb.add(xa0) as *const v128),
                            v128_load(p_ya.add(xb0) as *const v128),
                        ),
                    ),
                    inv0,
                );
                let xa1 = (x + 1).saturating_sub(8);
                let xb1 = (x + 10).min(w);
                let inv1 = f32x4_splat(1.0 / ((xb1 - xa1) as f32 * dy));
                let s1 = f32x4_mul(
                    f32x4_sub(
                        f32x4_add(
                            v128_load(p_yb.add(xb1) as *const v128),
                            v128_load(p_ya.add(xa1) as *const v128),
                        ),
                        f32x4_add(
                            v128_load(p_yb.add(xa1) as *const v128),
                            v128_load(p_ya.add(xb1) as *const v128),
                        ),
                    ),
                    inv1,
                );
                let m = i32x4_shuffle::<0, 1, 4, 5>(s0, s1);
                let q = i32x4_shuffle::<2, 3, 6, 7>(s0, s1);
                let sd = f32x4_sqrt(f32x4_max(f32x4_sub(q, f32x4_mul(m, m)), c4));
                let gain = f32x4_min(f32x4_max(f32x4_div(c20, sd), c05), c30);
                let cur = v128_load(d_row.add(x) as *const v128);
                let out = f32x4_mul(f32x4_sub(cur, f32x4_mul(c085, m)), gain);
                v128_store(d_row.add(x) as *mut v128, out);
                x += 2;
            }
            while x < w {
                let xa = x.saturating_sub(8);
                let xb = (x + 9).min(w);
                let n = ((xb - xa) * (yb - ya)) as f32;
                let moment = |k: usize| {
                    (prefix[yb * stride + xb][k] + prefix[ya * stride + xa][k]
                        - prefix[yb * stride + xa][k]
                        - prefix[ya * stride + xb][k])
                        / n
                };
                for c in 0..2 {
                    let m = moment(c);
                    let sd = (moment(c + 2) - m * m).max(4.).sqrt();
                    data[y * w + x][c] =
                        (data[y * w + x][c] - 0.85 * m) * (20. / sd).clamp(0.5, 3.);
                }
                x += 1;
            }
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for y in 0..h {
            prefix[(y + 1) * stride] = [0.; 4];
            let mut sum = [0.; 4];
            for x in 0..w {
                let v = data[y * w + x];
                let values = [v[0], v[1], v[0] * v[0], v[1] * v[1]];
                for k in 0..4 {
                    sum[k] += values[k];
                    prefix[(y + 1) * stride + x + 1][k] = prefix[y * stride + x + 1][k] + sum[k];
                }
            }
        }
        for y in 0..h {
            let ya = y.saturating_sub(8);
            let yb = (y + 9).min(h);
            for x in 0..w {
                let xa = x.saturating_sub(8);
                let xb = (x + 9).min(w);
                let n = ((xb - xa) * (yb - ya)) as f32;
                let moment = |k: usize| {
                    (prefix[yb * stride + xb][k] + prefix[ya * stride + xa][k]
                        - prefix[yb * stride + xa][k]
                        - prefix[ya * stride + xb][k])
                        / n
                };
                for c in 0..2 {
                    let m = moment(c);
                    let sd = (moment(c + 2) - m * m).max(4.).sqrt();
                    data[y * w + x][c] =
                        (data[y * w + x][c] - 0.85 * m) * (20. / sd).clamp(0.5, 3.);
                }
            }
        }
    }
}

const F: usize = 18;
type Feature = [f32; F];

#[derive(Default)]
struct WorkBufs {
    sharpened: Vec<u8>,
    sharp_tmp: Vec<i16>,
    luminance: Vec<f32>,
    data: Vec<Pair>,
    row: Vec<f32>,
    prefix: Vec<[f32; 4]>,
    wide_soft: Vec<[Pair; 4]>,
    soft_ready: Vec<u8>,
    row_ends: Vec<(f64, f64)>,
}

fn sharpen_uv_5x5(
    src: &[u8],
    w: usize,
    h: usize,
    stride: usize,
    ux0: usize,
    ux1: usize,
    uy0: usize,
    uy1: usize,
    tmp: &mut Vec<i16>,
    dst: &mut Vec<u8>,
) {
    let min_len = (h - 1) * stride + 2 * w;
    if dst.len() < src.len() {
        dst.resize(src.len(), 0);
    }
    if tmp.len() < min_len {
        tmp.resize(min_len, 0);
    }
    let uy0 = uy0.min(h);
    let uy1 = uy1.min(h);
    let ux0 = ux0.min(w);
    let ux1 = ux1.min(w);
    if uy0 >= uy1 || ux0 >= ux1 {
        return;
    }
    let y0 = uy0.max(2);
    let y1 = uy1.min(h - 2);
    let x0 = (ux0 * 2).max(4);
    let x1 = (ux1 * 2).min(2 * w - 4);

    // Copy unsharpened border strips within the requested ROI so edge taps match verbatim.
    let bx0 = ux0 * 2;
    let bx1 = ux1 * 2;
    for y in uy0..y0.min(uy1) {
        let off = y * stride;
        dst[off + bx0..off + bx1].copy_from_slice(&src[off + bx0..off + bx1]);
    }
    for y in y1.max(uy0)..uy1 {
        let off = y * stride;
        dst[off + bx0..off + bx1].copy_from_slice(&src[off + bx0..off + bx1]);
    }
    if y0 >= y1 || x0 >= x1 {
        for y in y0..y1 {
            let off = y * stride;
            dst[off + bx0..off + bx1].copy_from_slice(&src[off + bx0..off + bx1]);
        }
        return;
    }
    if bx0 < x0 || x1 < bx1 {
        for y in y0..y1 {
            let off = y * stride;
            if bx0 < x0 {
                dst[off + bx0..off + x0].copy_from_slice(&src[off + bx0..off + x0]);
            }
            if x1 < bx1 {
                dst[off + x1..off + bx1].copy_from_slice(&src[off + x1..off + bx1]);
            }
        }
    }

    let n = x1 - x0;
    let y_h0 = y0 - 2;
    let y_h1 = y1 + 2;
    for y in y_h0..y_h1 {
        let off = y * stride;
        let r = &src[off..off + 2 * w];
        let rm4 = &r[x0 - 4..x1 - 4];
        let rm2 = &r[x0 - 2..x1 - 2];
        let r0 = &r[x0..x1];
        let rp2 = &r[x0 + 2..x1 + 2];
        let rp4 = &r[x0 + 4..x1 + 4];
        let out = &mut tmp[off + x0..off + x1];
        for k in 0..n {
            out[k] = 24 * r0[k] as i16 - 5 * (rm2[k] as i16 + rp2[k] as i16)
                + rm4[k] as i16
                + rp4[k] as i16;
        }
    }
    for y in y0..y1 {
        let tm2 = &tmp[(y - 2) * stride + x0..(y - 2) * stride + x1];
        let tm1 = &tmp[(y - 1) * stride + x0..(y - 1) * stride + x1];
        let t0 = &tmp[y * stride + x0..y * stride + x1];
        let tp1 = &tmp[(y + 1) * stride + x0..(y + 1) * stride + x1];
        let tp2 = &tmp[(y + 2) * stride + x0..(y + 2) * stride + x1];
        let out = &mut dst[y * stride + x0..y * stride + x1];
        for k in 0..n {
            let z = 24 * t0[k] as i32
                - 5 * (tm1[k] as i32 + tp1[k] as i32)
                + tm2[k] as i32
                + tp2[k] as i32;
            out[k] = ((z + 128) >> 8).clamp(0, 255) as u8;
        }
    }
}

impl WorkBufs {
    fn sample_into(&mut self, warp: &Warp, uv: &UV) -> (usize, usize) {
        let (w0, h0) = dims(warp.layout);
        let a = warp.get(0., 0.);
        let b = warp.get(warp.layout.w() as f64, 0.);
        let c = warp.get(0., warp.layout.h() as f64);
        let pitch = ((a.0 - b.0).hypot(a.1 - b.1) / w0 as f64)
            .min((a.0 - c.0).hypot(a.1 - c.1) / h0 as f64);
        let luma = uv.y.as_ref();
        let filtered;
        let uv_ref = if pitch < 4.13 && uv.w >= 5 && uv.h >= 5 && uv.planar.is_none() {
            let lw = warp.layout.w() as f64;
            let lh = warp.layout.h() as f64;
            let (mut min_x, mut max_x) = (f64::INFINITY, f64::NEG_INFINITY);
            let (mut min_y, mut max_y) = (f64::INFINITY, f64::NEG_INFINITY);
            for gy in 0..=4 {
                let v = lh * (gy as f64 * 0.25);
                for gx in 0..=4 {
                    let p = warp.get(lw * (gx as f64 * 0.25), v);
                    min_x = min_x.min(p.0 * uv.scale.0);
                    max_x = max_x.max(p.0 * uv.scale.0);
                    min_y = min_y.min(p.1 * uv.scale.1);
                    max_y = max_y.max(p.1 * uv.scale.1);
                }
            }
            let ux0 = ((min_x.floor() as isize) - 16).clamp(0, uv.w as isize) as usize;
            let ux1 = ((max_x.ceil() as isize) + 17).clamp(0, uv.w as isize) as usize;
            let uy0 = ((min_y.floor() as isize) - 16).clamp(0, uv.h as isize) as usize;
            let uy1 = ((max_y.ceil() as isize) + 17).clamp(0, uv.h as isize) as usize;
            sharpen_uv_5x5(
                uv.data,
                uv.w,
                uv.h,
                uv.stride,
                ux0,
                ux1,
                uy0,
                uy1,
                &mut self.sharp_tmp,
                &mut self.sharpened,
            );
            filtered = UV {
                y: None,
                data: &self.sharpened,
                ..*uv
            };
            &filtered
        } else {
            uv
        };

        let (w, h) = (w0, h0);
        let total = w * h;
        self.luminance.resize(total, 0.);
        self.data.resize(total, [0.; 2]);
        self.row.resize(total, 0.);

        let sx = warp.layout.w() as f64 / w as f64;
        let sy = warp.layout.h() as f64 / h as f64;
        let scan_x = uv_scan_x(uv);
        let use_cubic = pitch < 4.9 && uv_ref.planar.is_none();

        if !use_cubic {
            // Fast 16.16 fixed-point dual-plane (UV + Luma) segment sampler (both NV12 interleaved & I420/planar)!
            let uv_sx = uv_ref.scale.0;
            let uv_sy = uv_ref.scale.1;
            let uv_w_lim = (uv_ref.w - 1) as f64 - 0.002;
            let uv_h_lim = (uv_ref.h - 1) as f64 - 0.002;
            let y_lim = luma.map(|im| ((im.w - 1) as f64 - 0.002, (im.h - 1) as f64 - 0.002));
            let inv65536 = 1.0f32 / 65536.0;

            for j in 0..h {
                let v = (j as f64 + 0.5) * sy;
                let mut p = warp.get(0.5 * sx, v);
                for tx in 0..w / S {
                    let x = tx * S;
                    let q = warp.get(((x + S) as f64 + 0.5) * sx, v);
                    let dx = (q.0 - p.0) * (1.0 / S as f64);
                    let dy = (q.1 - p.1) * (1.0 / S as f64);
                    let p_uv = (p.0 * uv_sx, p.1 * uv_sy);
                    let e_uv = ((p.0 + dx * (S - 1) as f64) * uv_sx, (p.1 + dy * (S - 1) as f64) * uv_sy);
                    let uv_ok = p_uv.0 >= 0.002
                        && p_uv.1 >= 0.002
                        && e_uv.0 >= 0.002
                        && e_uv.1 >= 0.002
                        && p_uv.0 < uv_w_lim
                        && p_uv.1 < uv_h_lim
                        && e_uv.0 < uv_w_lim
                        && e_uv.1 < uv_h_lim;
                    let y_ok = y_lim.is_some_and(|(yw, yh)| {
                        let ex = p.0 + dx * (S - 1) as f64;
                        let ey = p.1 + dy * (S - 1) as f64;
                        p.0 >= 0.002 && p.1 >= 0.002 && ex >= 0.002 && ey >= 0.002
                            && p.0 < yw && p.1 < yh && ex < yw && ey < yh
                    });

                    if uv_ok && (luma.is_none() || y_ok) {
                        let mut ux = (p_uv.0 * 65536.0).round() as i32;
                        let mut uy = (p_uv.1 * 65536.0).round() as i32;
                        let dux = (dx * uv_sx * 65536.0).round() as i32;
                        let duy = (dy * uv_sy * 65536.0).round() as i32;
                        let mut yx = (p.0 * 65536.0).round() as i32;
                        let mut yy = (p.1 * 65536.0).round() as i32;
                        let dyx = (dx * 65536.0).round() as i32;
                        let dyy = (dy * 65536.0).round() as i32;
                        let uv_stride = uv_ref.stride;
                        let base_idx = j * w + x;
                        if let Some((cr_data, cr_stride)) = uv_ref.planar {
                            unsafe {
                                let u_ptr = uv_ref.data.as_ptr();
                                let v_ptr = cr_data.as_ptr();
                                for k in 0..S {
                                    let i = base_idx + k;
                                    let fx = (ux >> 8) & 255;
                                    let fy = (uy >> 8) & 255;
                                    let ui = (ux >> 16) as usize;
                                    let uj = (uy >> 16) as usize;
                                    let pu = u_ptr.add(uj * uv_stride + ui);
                                    let qu = pu.add(uv_stride);
                                    let pv = v_ptr.add(uj * cr_stride + ui);
                                    let qv = pv.add(cr_stride);
                                    let t0 = (*pu as i32) * (256 - fx) + (*pu.add(1) as i32) * fx;
                                    let b0 = (*qu as i32) * (256 - fx) + (*qu.add(1) as i32) * fx;
                                    let t1 = (*pv as i32) * (256 - fx) + (*pv.add(1) as i32) * fx;
                                    let b1 = (*qv as i32) * (256 - fx) + (*qv.add(1) as i32) * fx;
                                    *self.data.get_unchecked_mut(i) = [
                                        (t0 * (256 - fy) + b0 * fy) as f32 * inv65536 - 128.0,
                                        (t1 * (256 - fy) + b1 * fy) as f32 * inv65536 - 128.0,
                                    ];
                                    *self.row.get_unchecked_mut(i) =
                                        (if scan_x { yx } else { yy }) as f32 * inv65536;
                                    if let Some(im) = luma {
                                        let lfx = (yx >> 8) & 255;
                                        let lfy = (yy >> 8) & 255;
                                        let loff = (yy >> 16) as usize * im.stride + (yx >> 16) as usize;
                                        let lp = im.data.as_ptr().add(loff);
                                        let lq = lp.add(im.stride);
                                        let lt = (*lp as i32) * (256 - lfx) + (*lp.add(1) as i32) * lfx;
                                        let lb = (*lq as i32) * (256 - lfx) + (*lq.add(1) as i32) * lfx;
                                        *self.luminance.get_unchecked_mut(i) =
                                            (lt * (256 - lfy) + lb * lfy) as f32 * inv65536 - 128.0;
                                    } else {
                                        *self.luminance.get_unchecked_mut(i) = 0.0;
                                    }
                                    ux += dux;
                                    uy += duy;
                                    yx += dyx;
                                    yy += dyy;
                                }
                            }
                        } else {
                            unsafe {
                                let uv_ptr = uv_ref.data.as_ptr();
                                for k in 0..S {
                                    let i = base_idx + k;
                                    let fx = (ux >> 8) & 255;
                                    let fy = (uy >> 8) & 255;
                                    let off = (uy >> 16) as usize * uv_stride + ((ux >> 16) as usize) * 2;
                                    let p0 = uv_ptr.add(off);
                                    let q0 = p0.add(uv_stride);
                                    let t0 = (*p0 as i32) * (256 - fx) + (*p0.add(2) as i32) * fx;
                                    let b0 = (*q0 as i32) * (256 - fx) + (*q0.add(2) as i32) * fx;
                                    let t1 = (*p0.add(1) as i32) * (256 - fx) + (*p0.add(3) as i32) * fx;
                                    let b1 = (*q0.add(1) as i32) * (256 - fx) + (*q0.add(3) as i32) * fx;
                                    *self.data.get_unchecked_mut(i) = [
                                        (t0 * (256 - fy) + b0 * fy) as f32 * inv65536 - 128.0,
                                        (t1 * (256 - fy) + b1 * fy) as f32 * inv65536 - 128.0,
                                    ];
                                    *self.row.get_unchecked_mut(i) =
                                        (if scan_x { yx } else { yy }) as f32 * inv65536;
                                    if let Some(im) = luma {
                                        let lfx = (yx >> 8) & 255;
                                        let lfy = (yy >> 8) & 255;
                                        let loff = (yy >> 16) as usize * im.stride + (yx >> 16) as usize;
                                        let lp = im.data.as_ptr().add(loff);
                                        let lq = lp.add(im.stride);
                                        let lt = (*lp as i32) * (256 - lfx) + (*lp.add(1) as i32) * lfx;
                                        let lb = (*lq as i32) * (256 - lfx) + (*lq.add(1) as i32) * lfx;
                                        *self.luminance.get_unchecked_mut(i) =
                                            (lt * (256 - lfy) + lb * lfy) as f32 * inv65536 - 128.0;
                                    } else {
                                        *self.luminance.get_unchecked_mut(i) = 0.0;
                                    }
                                    ux += dux;
                                    uy += duy;
                                    yx += dyx;
                                    yy += dyy;
                                }
                            }
                        }
                    } else {
                        for k in 0..S {
                            let a = p.0 + dx * k as f64;
                            let b = p.1 + dy * k as f64;
                            let i = j * w + x + k;
                            self.data[i] = uv_ref.at(a, b);
                            self.row[i] = (if scan_x { a } else { b }) as f32;
                            self.luminance[i] = luma.map_or(0., |im| im.at(a, b) - 128.);
                        }
                    }
                    p = q;
                }
            }
        } else {
            for j in 0..h {
                let v = (j as f64 + 0.5) * sy;
                let mut p = warp.get(0.5 * sx, v);
                for tx in 0..w / S {
                    let x = tx * S;
                    let q = warp.get(((x + S) as f64 + 0.5) * sx, v);
                    for k in 0..S {
                        let f = k as f64 / S as f64;
                        let a = p.0 + f * (q.0 - p.0);
                        let b = p.1 + f * (q.1 - p.1);
                        let i = j * w + x + k;
                        self.data[i] = if use_cubic {
                            cubic(uv_ref, a, b)
                        } else {
                            uv_ref.at(a, b)
                        };
                        self.row[i] = (if scan_x { a } else { b }) as f32;
                        self.luminance[i] = luma.map_or(0., |im| im.at(a, b) - 128.);
                    }
                    p = q;
                }
            }
        }
        normalize_chroma(&mut self.data[..total], w, h, &mut self.prefix);
        (w, h)
    }

    #[inline(always)]
    fn feature(&self, w: usize, h: usize, x: usize, y: usize) -> Feature {
        if x < 2 || x + 2 >= w || y < 2 || y + 2 >= h {
            let mut f = [0.; F];
            f[0] = 1.;
            let sample = |dx: isize, dy: isize, c: usize| {
                self.data[y.saturating_add_signed(dy).min(h - 1) * w
                    + x.saturating_add_signed(dx).min(w - 1)][c]
            };
            for c in 0..2 {
                let d = 1 + 7 * c;
                f[d] = sample(0, 0, c);
                f[d + 1] = (sample(-1, 0, c) + sample(1, 0, c)) * 0.5;
                f[d + 2] = (sample(0, -1, c) + sample(0, 1, c)) * 0.5;
                f[d + 3] =
                    (sample(-1, -1, c) + sample(-1, 1, c) + sample(1, -1, c) + sample(1, 1, c))
                        * 0.25;
                f[d + 4] = (sample(-1, 0, c) - sample(1, 0, c)) * 0.5;
                f[d + 5] = (sample(0, -1, c) - sample(0, 1, c)) * 0.5;
                f[d + 6] =
                    (sample(-2, 0, c) + sample(2, 0, c) + sample(0, -2, c) + sample(0, 2, c))
                        * 0.25;
            }
            let yn = self.luminance[y * w + x];
            f[15] = yn;
            f[16] = yn * f[1] * (1. / 64.);
            f[17] = yn * f[8] * (1. / 64.);
            return f;
        }
        let i = y * w + x;
        let p = &self.data;
        let mut f = [0.; F];
        f[0] = 1.;
        unsafe {
            let c0 = *p.get_unchecked(i);
            let l1 = *p.get_unchecked(i - 1);
            let r1 = *p.get_unchecked(i + 1);
            let u1 = *p.get_unchecked(i - w);
            let d1 = *p.get_unchecked(i + w);
            let ul = *p.get_unchecked(i - w - 1);
            let ur = *p.get_unchecked(i - w + 1);
            let dl = *p.get_unchecked(i + w - 1);
            let dr = *p.get_unchecked(i + w + 1);
            let l2 = *p.get_unchecked(i - 2);
            let r2 = *p.get_unchecked(i + 2);
            let u2 = *p.get_unchecked(i - 2 * w);
            let d2 = *p.get_unchecked(i + 2 * w);
            for c in 0..2 {
                let d = 1 + 7 * c;
                f[d] = c0[c];
                f[d + 1] = (l1[c] + r1[c]) * 0.5;
                f[d + 2] = (u1[c] + d1[c]) * 0.5;
                f[d + 3] = (ul[c] + ur[c] + dl[c] + dr[c]) * 0.25;
                f[d + 4] = (l1[c] - r1[c]) * 0.5;
                f[d + 5] = (u1[c] - d1[c]) * 0.5;
                f[d + 6] = (l2[c] + r2[c] + u2[c] + d2[c]) * 0.25;
            }
            let yn = *self.luminance.get_unchecked(i);
            f[15] = yn;
            f[16] = yn * c0[0] * (1. / 64.);
            f[17] = yn * c0[1] * (1. / 64.);
        }
        f
    }
}

const BINS: usize = 12;
#[derive(Clone)]
struct Fit<const D: usize> {
    xx: [[f32; D]; D],
    xy: [[Pair; 4]; D],
    yy: [f32; 4],
    n: f32,
}
impl<const D: usize> Default for Fit<D> {
    fn default() -> Self {
        Self {
            xx: [[0.; D]; D],
            xy: [[[0.; 2]; 4]; D],
            yy: [0.; 4],
            n: 0.,
        }
    }
}
impl<const D: usize> Fit<D> {
    #[inline]
    fn add(&mut self, f: &[f32; D], t: [Pair; 4], size: usize) {
        self.n += 1.;
        for a in 0..size {
            let fa = f[a];
            let row = &mut self.xx[a];
            for b in 0..=a {
                row[b] += fa * f[b];
            }
            let xy = &mut self.xy[a];
            for k in 0..4 {
                xy[k][0] += fa * t[k][0];
                xy[k][1] += fa * t[k][1];
            }
        }
        for k in 0..4 {
            self.yy[k] += t[k][0] * t[k][0] + t[k][1] * t[k][1];
        }
    }
}

#[derive(Clone)]
struct Model<const D: usize> {
    coef: [[Pair; D]; 4],
    quality: [f32; 4],
    leak: [[f32; 4]; 4],
}
impl<const D: usize> Default for Model<D> {
    fn default() -> Self {
        Self {
            coef: [[[0.; 2]; D]; 4],
            quality: [0.; 4],
            leak: [[0.; 4]; 4],
        }
    }
}

fn solve_models<const D: usize>(raw: &[Fit<D>; BINS], size: usize) -> [Model<D>; BINS] {
    std::array::from_fn(|idx| {
        let mut m = [[0f64; 26]; D];
        let mut count = 0.;
        let mut power = [0f32; 4];
        for j in idx.saturating_sub(1)..=(idx + 1).min(BINS - 1) {
            let fit = &raw[j];
            let weight = if j == idx { 1. } else { 0.32 };
            count += fit.n * weight;
            for a in 0..size {
                for b in 0..size {
                    m[a][b] += (weight * fit.xx[a.max(b)][a.min(b)]) as f64;
                }
                for k in 0..4 {
                    for c in 0..2 {
                        m[a][size + k * 2 + c] += (weight * fit.xy[a][k][c]) as f64;
                    }
                }
            }
            for k in 0..4 {
                power[k] += fit.yy[k] * weight;
            }
        }
        let original = m;
        for a in 0..size {
            m[a][a] += count as f64 * if a == 0 { 0.01 } else { 0.04 };
        }
        for a in 0..size {
            let d = m[a][a].max(1e-8);
            for b in a..size + 8 {
                m[a][b] /= d;
            }
            for j in 0..size {
                if a == j {
                    continue;
                }
                let g = m[j][a];
                for b in a..size + 8 {
                    m[j][b] -= g * m[a][b];
                }
            }
        }
        let mut result = Model::<D>::default();
        for k in 0..4 {
            let mut explained = 0.;
            for a in 0..size {
                for c in 0..2 {
                    result.coef[k][a][c] = m[a][size + k * 2 + c] as f32;
                    explained += m[a][size + k * 2 + c] * original[a][size + k * 2 + c];
                }
            }
            result.quality[k] = (explained as f32 / power[k].max(1.)).clamp(0., 1.);
            for t in 0..4 {
                let mut response = 0.;
                for a in 0..size {
                    for c in 0..2 {
                        response += m[a][size + 2 * k + c] * original[a][size + 2 * t + c];
                    }
                }
                result.leak[k][t] = response as f32 / power[t].max(1.);
            }
        }
        result
    })
}

#[derive(Clone)]
struct Evidence {
    time: f64,
    soft: Box<[f32; N]>,
}
#[derive(Clone)]
struct Decision {
    time: f64,
    values: Box<[[i8; 2]; 256]>,
}
#[derive(Clone, Copy)]
struct Header {
    epoch: u32,
    layer: usize,
    len: usize,
    session: u32,
    time: f64,
}
impl Header {
    fn from_packet(p: &[u8; PACKET], count: usize, time: f64) -> Option<Self> {
        let read = |i| u32::from_le_bytes(p[i..i + 4].try_into().unwrap());
        let tag = read(0);
        let ord = tag & crate::fountain::ORD_MASK;
        let len = read(4) as usize;
        if ord < 1 << 22 || !crate::fountain::valid_tag(tag, len) {
            return None;
        }
        Some(Self {
            epoch: (ord - (1 << 22)) / count as u32,
            layer: (tag >> 31) as usize,
            len,
            session: read(8),
            time,
        })
    }
    #[inline]
    fn ordinal(&self, tile: usize, count: usize) -> u32 {
        (1 << 22)
            | ((self
                .epoch
                .wrapping_mul(count as u32)
                .wrapping_add(((tile + self.epoch as usize * 37) % count) as u32))
                & ((1 << 22) - 1))
    }
    fn from_logical(
        epoch: u32,
        tile_probe: usize,
        desc: crate::descriptor::Descriptor,
        layout: Layout,
        time: f64,
    ) -> Self {
        let (layer, _) = crate::receiver::predict_slot(desc, layout, epoch, tile_probe, 0);
        Self {
            epoch,
            layer,
            len: desc.lengths[layer],
            session: desc.session,
            time,
        }
    }
    #[inline]
    fn tile_known(
        &self,
        tile: usize,
        count: usize,
        desc: crate::descriptor::Descriptor,
        layout: Layout,
        layers: &[crate::fountain::Sink; 2],
    ) -> bool {
        let (layer, _) = crate::receiver::predict_slot(desc, layout, self.epoch, tile, 0);
        let ord = self.ordinal(tile, count);
        layers[layer].should_skip(ord, desc.lengths[layer], desc.session)
    }
    fn apply(&self, soft: &mut [f32; N], tile: usize, count: usize) -> bool {
        let ord = self.ordinal(tile, count);
        let tag = crate::fountain::packet_tag(ord, self.len, self.layer);
        let mut p = [0u8; 12];
        p[..4].copy_from_slice(&tag.to_le_bytes());
        p[4..8].copy_from_slice(&(self.len as u32).to_le_bytes());
        p[8..].copy_from_slice(&self.session.to_le_bytes());
        body_mask(&mut p, tag, tile, 2);
        whiten(&mut p, tile, 2);
        let mut cross = 0.;
        let mut power = 0.;
        for i in 0..32 {
            let sign = if p[i / 8] >> (i % 8) & 1 == 0 {
                1.
            } else {
                -1.
            };
            cross += soft[i] * sign;
            power += soft[i].abs();
        }
        if cross < 0.42 * power {
            return false;
        }
        for i in 0..32 {
            soft[i] = if p[i / 8] >> (i % 8) & 1 == 0 {
                12.
            } else {
                -12.
            };
        }
        true
    }
}

fn aperture(uv: &UV, p: (f64, f64), dx: (f64, f64), dy: (f64, f64)) -> Pair {
    let a = uv.at(p.0 + dx.0 + dy.0, p.1 + dx.1 + dy.1);
    let b = uv.at(p.0 + dx.0 - dy.0, p.1 + dx.1 - dy.1);
    let c = uv.at(p.0 - dx.0 + dy.0, p.1 - dx.1 + dy.1);
    let d = uv.at(p.0 - dx.0 - dy.0, p.1 - dx.1 - dy.1);
    [
        (a[0] + b[0] + c[0] + d[0]) * 0.25,
        (a[1] + b[1] + c[1] + d[1]) * 0.25,
    ]
}
#[inline(always)]
fn uv_scan_x(uv: &UV) -> bool {
    uv.y.as_ref().map_or(uv.w < uv.h, |im| im.w < im.h)
}
#[inline(always)]
fn pt_scan(p: (f64, f64), scan_x: bool) -> f64 {
    if scan_x {
        p.0
    } else {
        p.1
    }
}
fn sensor_band(warp: &Warp, scan_x: bool) -> (f64, f64) {
    let rows = warp
        .layout
        .corners()
        .map(|(x, y)| pt_scan(warp.get(x, y), scan_x));
    let lo = rows.into_iter().fold(f64::INFINITY, f64::min);
    let hi = rows.into_iter().fold(f64::NEG_INFINITY, f64::max);
    (lo, (hi - lo).max(1.))
}
#[inline]
fn band_of(row: f64, lo: f64, span: f64) -> usize {
    (((row - lo) * BINS as f64 / span) as usize).min(BINS - 1)
}

fn pure_color(warp: &Warp, uv: &UV) -> Option<(usize, [Model<3>; BINS])> {
    let (w, h) = dims(warp.layout);
    let sx = warp.layout.w() as f64 / w as f64;
    let sy = warp.layout.h() as f64 / h as f64;
    let scan_x = uv_scan_x(uv);
    let (lo, span) = sensor_band(warp, scan_x);
    let mut raw: [Fit<3>; BINS] = Default::default();
    for y in (2..h - 2).step_by(3) {
        for tx in 1..w / S {
            let x = tx * S;
            let p = warp.get((x as f64 + 0.5) * sx, (y as f64 + 0.5) * sy);
            let [u, v] = if warp.layout.nx != warp.layout.ny {
                uv.at(p.0, p.1)
            } else {
                let q = warp.get((x as f64 + 0.74) * sx, (y as f64 + 0.5) * sy);
                let r = warp.get((x as f64 + 0.5) * sx, (y as f64 + 0.74) * sy);
                aperture(uv, p, (q.0 - p.0, q.1 - p.1), (r.0 - p.0, r.1 - p.1))
            };
            let f = [1., u, v];
            let truth = std::array::from_fn(|k| training(x, y, k as u32).map(|z| z as f32));
            raw[band_of(pt_scan(p, scan_x), lo, span)].add(&f, truth, 3);
        }
    }
    let model = solve_models(&raw, 3);
    let mid = &model[BINS / 2];
    let phase = (0..4)
        .max_by(|&a, &b| mid.quality[a].total_cmp(&mid.quality[b]))
        .unwrap();
    let reliable = model.iter().filter(|m| m.quality[phase] > 0.93).count();
    if reliable < 8 || model.iter().any(|m| m.quality[phase] < 0.70) {
        return None;
    }
    Some((phase, model))
}

#[derive(Default)]
pub struct ColorRx {
    fast_pause: usize,
    pub descriptor: crate::descriptor::Descriptor,
    headers: [[Option<Header>; 4]; BINS],
    decisions: Vec<[Option<Decision>; 4]>,
    pending: Vec<[Option<Evidence>; 4]>,
    history: Vec<Vec<Pair>>,
    recycled_eq: Vec<Vec<Pair>>,
    bufs: WorkBufs,
    last: f64,
    seen: Vec<[f64; 4]>,
    pub attempted: usize,
}

impl ColorRx {
    pub fn push(
        &mut self,
        warp: &Warp,
        uv: &UV,
        time: f64,
        layers: &[crate::fountain::Sink; 2],
        y_confirmed: &[ConfirmedLogical],
    ) -> Vec<[u8; PACKET]> {
        let wide_layout = warp.layout.nx != warp.layout.ny;
        let scan_x = uv_scan_x(uv);
        // Propagate Y-confirmed 60Hz logical epochs into UV band headers!
        let (lo_b, span_b) = sensor_band(warp, scan_x);
        let mut y_band_epoch: [Option<u32>; BINS] = [None; BINS];
        if !y_confirmed.is_empty() {
            let mut best_purity = [0f32; BINS];
            for c in y_confirmed {
                let b = band_of(c.row, lo_b, span_b);
                let color_ep = if wide_layout { c.epoch } else { c.epoch / 2 };
                if c.purity > best_purity[b] {
                    best_purity[b] = c.purity;
                    y_band_epoch[b] = Some(color_ep);
                }
            }
            for b in 0..BINS {
                if let Some(ep) = y_band_epoch[b] {
                    let seam_safe = (b.saturating_sub(1)..=(b + 1).min(BINS - 1))
                        .all(|nb| y_band_epoch[nb].map_or(true, |nep| nep == ep));
                    if best_purity[b] > 0.90 && seam_safe {
                        let ph = (ep & 3) as usize;
                        self.headers[b][ph] =
                            Some(Header::from_logical(ep, 0, self.descriptor, warp.layout, time));
                    }
                }
            }
        }

        // Pre-Sample Top-Down Gate for Wide Mode (~0.03 ms sparse pilot check):
        // Avoids full Field::sample + normalize + equalize + Fit on VSync duplicates,
        // 100%-redundant late-stage frames, and dead blurred-out frames.
        if wide_layout {
            let (nx, ny) = tile_dims(warp.layout);
            let tile_count = nx * ny;
            let (w, h) = (nx * S, ny * S);
            let sx = warp.layout.w() as f64 / w as f64;
            let sy = warp.layout.h() as f64 / h as f64;
            let mut raw_pre: [Fit<3>; BINS] = Default::default();
            for y in (4..h - 4).step_by(6) {
                let v = (y as f64 + 0.5) * sy;
                for tx in (1..nx).step_by(2) {
                    let x = tx * S;
                    let p = warp.get((x as f64 + 0.5) * sx, v);
                    let [cu, cv] = uv.at(p.0, p.1);
                    let f = [1., cu, cv];
                    let truth =
                        std::array::from_fn(|k| training(x, y, k as u32).map(|z| z as f32));
                    raw_pre[band_of(pt_scan(p, scan_x), lo_b, span_b)].add(&f, truth, 3);
                }
            }
            let pre_mod = solve_models(&raw_pre, 3);

            // 1. Heavy blur/whiteout frame where Y confirmed zero clean bands and UV pilot quality is collapsed!
            let max_pre_q = pre_mod
                .iter()
                .flat_map(|m| m.quality)
                .fold(0.0f32, f32::max);
            if max_pre_q < 0.025 || (y_confirmed.is_empty() && max_pre_q < 0.045) {
                self.attempted = 0;
                return vec![];
            }

            // 2. Check if every band has a single clean dominant phase AND all tiles are already seen (VSync dup)
            //    or already in Sink row-space for both current & next refresh!
            let clean_bands = pre_mod.iter().all(|m| {
                let mut q = m.quality;
                q.sort_by(f32::total_cmp);
                q[3] > 0.74 && q[2] < 0.20
            });
            if clean_bands && self.seen.len() == tile_count && time > self.last && time - self.last < 39_000. {
                let mut all_unneeded = true;
                'check: for ty in 0..ny {
                    for tx in 0..nx {
                        let tile = ty * nx + tx;
                        let xm = if nx == 16 && tx % 2 == 0 {
                            w / 2
                        } else {
                            tx * S + S / 2
                        };
                        let ym = ty * S + S / 2;
                        let p = warp.get((xm as f64 + 0.5) * sx, (ym as f64 + 0.5) * sy);
                        let b = band_of(pt_scan(p, scan_x), lo_b, span_b);
                        let dom_p = (0..4)
                            .max_by(|&i, &j| pre_mod[b].quality[i].total_cmp(&pre_mod[b].quality[j]))
                            .unwrap();
                        let age = time - self.seen[tile][dom_p];
                        if (0.0..41000.).contains(&age) {
                            continue;
                        }
                        if let Some(hdr) = self.headers[b][dom_p]
                            .filter(|h| time >= h.time && time - h.time < 40_000.)
                        {
                            let next_hdr = Header::from_logical(
                                hdr.epoch + 1,
                                tile,
                                self.descriptor,
                                warp.layout,
                                time,
                            );
                            if hdr.tile_known(tile, tile_count, self.descriptor, warp.layout, layers)
                                && next_hdr.tile_known(
                                    tile,
                                    tile_count,
                                    self.descriptor,
                                    warp.layout,
                                    layers,
                                )
                            {
                                continue;
                            }
                        }
                        all_unneeded = false;
                        break 'check;
                    }
                }
                if all_unneeded {
                    self.attempted = 0;
                    return vec![];
                }
            }
        }

        if self.fast_pause > 0 {
            self.fast_pause -= 1;
        } else if let Some((phase, model)) = pure_color(warp, uv) {
            let (nx, ny) = tile_dims(warp.layout);
            let count = nx * ny;
            if self.seen.len() != count || time <= self.last || time - self.last > 70000. {
                self.seen = vec![[-1e9; 4]; count];
            }
            let (w, h) = (nx * S, ny * S);
            let sx = warp.layout.w() as f64 / w as f64;
            let sy = warp.layout.h() as f64 / h as f64;
            let mut result = vec![];
            let (lo, span) = sensor_band(warp, scan_x);
            let mut attempts = 0;

            if nx >= 16 {
                // Wide 32-QAM High-Purity Direct Affine Slicer!
                // Require Nyquist-safe UV cell pitch (>= 2.15 UV px/cell) so rotated/distant 4:2:0 frames go straight to 18D spatial equalizer.
                let p_tl = warp.get(0.0, 0.0);
                let p_tr = warp.get(warp.layout.w() as f64, 0.0);
                let p_bl = warp.get(0.0, warp.layout.h() as f64);
                let uv_dx = ((p_tr.0 - p_tl.0) * uv.scale.0)
                    .hypot((p_tr.1 - p_tl.1) * uv.scale.1)
                    / w as f64;
                let uv_dy = ((p_bl.0 - p_tl.0) * uv.scale.0)
                    .hypot((p_bl.1 - p_tl.1) * uv.scale.1)
                    / h as f64;
                let high_snr = uv_dx.min(uv_dy) >= 2.45
                    && model.iter().filter(|m| m.quality[phase] > 0.93).count() >= 10
                    && model.iter().all(|m| m.quality[phase] >= 0.86);
                if !high_snr {
                    let (w, h) = self.bufs.sample_into(warp, uv);
                    return self.push_field(w, h, warp.layout, time, layers);
                }
                let map = addresses(nx, ny);
                let radius = if nx == 18 { 2.0 } else { 2.13 };

                // Precompute row endpoints into reusable buffer (zero heap alloc!)
                self.bufs.row_ends.clear();
                self.bufs.row_ends.reserve(h * (nx + 1));
                for y in 0..h {
                    let v = (y as f64 + 0.5) * sy;
                    for tx in 0..=nx {
                        self.bufs.row_ends.push(warp.get(((tx * S) as f64 + 0.5) * sx, v));
                    }
                }
                self.bufs.data.resize(w * h, [0.; 2]);
                let mut row_sampled = [false; 200]; // h <= 187

                // Sample an entire tile-row `ty` (16 data rows × 16 tile segments × 16 cells) via 16.16 fixed-point in one burst!
                let sample_tile_row = |ty: usize,
                                       row_sampled: &mut [bool; 200],
                                       row_ends: &[(f64, f64)],
                                       out_cells: &mut [Pair]| {
                    if row_sampled[ty] {
                        return;
                    }
                    row_sampled[ty] = true;
                    let uv_sx = uv.scale.0;
                    let uv_sy = uv.scale.1;
                    let uv_w_lim = (uv.w - 1) as f64 - 0.002;
                    let uv_h_lim = (uv.h - 1) as f64 - 0.002;
                    let inv65536 = 1.0f32 / 65536.0;
                    let uv_stride = uv.stride;
                    for j in 1..S {
                        let cy = ty * S + j;
                        let r_base = cy * (nx + 1);

                        for tx in 0..nx {
                            let p0 = row_ends[r_base + tx];
                            let p1 = row_ends[r_base + tx + 1];
                            let b = band_of(
                                (pt_scan(p0, scan_x) + pt_scan(p1, scan_x)) * 0.5,
                                lo,
                                span,
                            );
                            let coeff = &model[b].coef[phase];
                            let inv_q = 1.0 / model[b].quality[phase].max(0.30);
                            let c00 = coeff[0][0] * inv_q;
                            let c10 = coeff[1][0] * inv_q;
                            let c20 = coeff[2][0] * inv_q;
                            let c01 = coeff[0][1] * inv_q;
                            let c11 = coeff[1][1] * inv_q;
                            let c21 = coeff[2][1] * inv_q;
                            let step_x = (p1.0 - p0.0) * (1.0 / S as f64);
                            let step_y = (p1.1 - p0.1) * (1.0 / S as f64);
                            let sx0 = (p0.0 + step_x) * uv_sx;
                            let sy0 = (p0.1 + step_y) * uv_sy;
                            let sx1 = (p0.0 + step_x * 16.0) * uv_sx;
                            let sy1 = (p0.1 + step_y * 16.0) * uv_sy;
                            let cell_base = cy * w + tx * S + 1;
                            if sx0 >= 0.002
                                && sy0 >= 0.002
                                && sx1 >= 0.002
                                && sy1 >= 0.002
                                && sx0 < uv_w_lim
                                && sy0 < uv_h_lim
                                && sx1 < uv_w_lim
                                && sy1 < uv_h_lim
                            {
                                let mut ux = (sx0 * 65536.0).round() as i32;
                                let mut uy = (sy0 * 65536.0).round() as i32;
                                let dux = (step_x * uv_sx * 65536.0).round() as i32;
                                let duy = (step_y * uv_sy * 65536.0).round() as i32;
                                if let Some((cr_data, cr_stride)) = uv.planar {
                                    unsafe {
                                        let u_ptr = uv.data.as_ptr();
                                        let v_ptr = cr_data.as_ptr();
                                        for k in 0..16 {
                                            let fx = (ux >> 8) & 255;
                                            let fy = (uy >> 8) & 255;
                                            let ui = (ux >> 16) as usize;
                                            let uj = (uy >> 16) as usize;
                                            let pu = u_ptr.add(uj * uv_stride + ui);
                                            let qu = pu.add(uv_stride);
                                            let pv = v_ptr.add(uj * cr_stride + ui);
                                            let qv = pv.add(cr_stride);
                                            let t0 = (*pu as i32) * (256 - fx) + (*pu.add(1) as i32) * fx;
                                            let b0 = (*qu as i32) * (256 - fx) + (*qu.add(1) as i32) * fx;
                                            let t1 = (*pv as i32) * (256 - fx) + (*pv.add(1) as i32) * fx;
                                            let b1 = (*qv as i32) * (256 - fx) + (*qv.add(1) as i32) * fx;
                                            let u = (t0 * (256 - fy) + b0 * fy) as f32 * inv65536 - 128.0;
                                            let v = (t1 * (256 - fy) + b1 * fy) as f32 * inv65536 - 128.0;
                                            *out_cells.get_unchecked_mut(cell_base + k) =
                                                [c00 + u * c10 + v * c20, c01 + u * c11 + v * c21];
                                            ux += dux;
                                            uy += duy;
                                        }
                                    }
                                } else {
                                    unsafe {
                                        let uv_ptr = uv.data.as_ptr();
                                        for k in 0..16 {
                                            let fx = (ux >> 8) & 255;
                                            let fy = (uy >> 8) & 255;
                                            let off = (uy >> 16) as usize * uv_stride
                                                + ((ux >> 16) as usize) * 2;
                                            let p = uv_ptr.add(off);
                                            let q = p.add(uv_stride);
                                            let t0 = (*p as i32) * (256 - fx) + (*p.add(2) as i32) * fx;
                                            let b0 = (*q as i32) * (256 - fx) + (*q.add(2) as i32) * fx;
                                            let t1 =
                                                (*p.add(1) as i32) * (256 - fx) + (*p.add(3) as i32) * fx;
                                            let b1 =
                                                (*q.add(1) as i32) * (256 - fx) + (*q.add(3) as i32) * fx;
                                            let u = (t0 * (256 - fy) + b0 * fy) as f32 * inv65536 - 128.0;
                                            let v = (t1 * (256 - fy) + b1 * fy) as f32 * inv65536 - 128.0;
                                            *out_cells.get_unchecked_mut(cell_base + k) =
                                                [c00 + u * c10 + v * c20, c01 + u * c11 + v * c21];
                                            ux += dux;
                                            uy += duy;
                                        }
                                    }
                                }
                            } else {
                                for k in 0..16 {
                                    let px = p0.0 + step_x * (k + 1) as f64;
                                    let py = p0.1 + step_y * (k + 1) as f64;
                                    let [u, v] = uv.at(px, py);
                                    out_cells[cell_base + k] =
                                        [c00 + u * c10 + v * c20, c01 + u * c11 + v * c21];
                                }
                            }
                        }
                    }
                };

                let mut skipped_known = 0usize;
                let mut probe_ok = true;
                for visit in 0..count {
                    let tile = visit * 37 % count;
                    let age = time - self.seen[tile][phase];
                    if (0.0..41000.).contains(&age) {
                        continue;
                    }
                    let (tx, ty) = (tile % nx, tile / nx);
                    let xm = if nx == 16 && tx % 2 == 0 {
                        w / 2
                    } else {
                        tx * S + S / 2
                    };
                    let ym = ty * S + S / 2;
                    let b_mid = band_of(
                        pt_scan(self.bufs.row_ends[ym * (nx + 1) + xm / S], scan_x),
                        lo,
                        span,
                    );
                    let pinned = self.headers[b_mid][phase]
                        .filter(|hdr| time >= hdr.time && time - hdr.time < 40000.);
                    if let Some(hdr) = pinned {
                        if hdr.tile_known(tile, count, self.descriptor, warp.layout, layers) {
                            skipped_known += 1;
                            continue;
                        }
                    }

                    sample_tile_row(ty, &mut row_sampled, &self.bufs.row_ends, &mut self.bufs.data);
                    attempts += 1;
                    let mut soft = [0.; N];
                    let sign = tile % 2 == 0;
                    let rel_scale = 1.6
                        * 0.35
                        * (model[b_mid].quality[phase] / (1.10 - model[b_mid].quality[phase]))
                            .clamp(0.03, 3.);
                    let cells = &self.bufs.data;
                    for i in 0..256 {
                        let j = map[tile * 256 + i] as usize;
                        unsafe {
                            let p0 = *cells.get_unchecked(j);
                            let p1 = *cells.get_unchecked(j + 1);
                            if sign {
                                *soft.get_unchecked_mut(spread(i * 4)) = p0[0] * rel_scale;
                                *soft.get_unchecked_mut(spread(i * 4 + 1)) = p0[1] * rel_scale;
                                *soft.get_unchecked_mut(spread(i * 4 + 2)) = p1[0] * rel_scale;
                                *soft.get_unchecked_mut(spread(i * 4 + 3)) = p1[1] * rel_scale;
                            } else {
                                *soft.get_unchecked_mut(spread(i * 4)) = (p0[0].abs() - radius) * 1.85;
                                *soft.get_unchecked_mut(spread(i * 4 + 1)) = (p0[1].abs() - radius) * 1.85;
                                *soft.get_unchecked_mut(spread(i * 4 + 2)) = (p1[0].abs() - radius) * 1.85;
                                *soft.get_unchecked_mut(spread(i * 4 + 3)) = (p1[1].abs() - radius) * 1.85;
                            }
                        }
                    }
                    if let Some(hdr) = pinned {
                        hdr.apply(&mut soft, tile, count);
                    }
                    if let Some((p, _, _)) = decode_with_code(&soft, tile, self.descriptor) {
                        if let Some(hdr) = Header::from_packet(&p, count, time) {
                            if hdr.epoch as usize % 4 == phase {
                                self.headers[b_mid][phase] = Some(hdr);
                            }
                        }
                        self.seen[tile][phase] = time;
                        result.push(p);
                    }
                    if attempts == 8 && result.len() < 8 {
                        probe_ok = false;
                        break;
                    }
                }
                let covered = self
                    .seen
                    .iter()
                    .filter(|t| (0.0..41000.).contains(&(time - t[phase])))
                    .count()
                    + skipped_known;
                if probe_ok && (attempts == 0 || covered * 100 >= count * 93) {
                    self.recycled_eq.append(&mut self.history);
                    self.last = time;
                    self.attempted = attempts;
                    return result;
                }
                self.fast_pause = 6;
                if time <= self.last || time - self.last > 39000. {
                    result.clear();
                }
                let (w, h) = self.bufs.sample_into(warp, uv);
                result.extend(self.push_field(w, h, warp.layout, time, layers));
                return result;
            }

            for visit in 0..count {
                let tile = visit * 37 % count;
                if time - self.seen[tile][phase] < 52000. {
                    continue;
                }
                let (tx, ty) = (tile % nx, tile / nx);
                let mut soft = [0.; N];
                attempts += 1;
                for j in 0..16 {
                    let y = ty * S + j + 1;
                    let x = tx * S + 1;
                    let v = (y as f64 + 0.5) * sy;
                    let p = warp.get((x as f64 + 0.5) * sx, v);
                    let q = warp.get((x as f64 + 15.5) * sx, v);
                    let r = warp.get((x as f64 + 0.5) * sx, v + 0.24 * sy);
                    let dx = ((q.0 - p.0) * 0.24 / 15., (q.1 - p.1) * 0.24 / 15.);
                    let dy = (r.0 - p.0, r.1 - p.1);
                    for i in 0..16 {
                        let f = i as f64 / 15.;
                        let centre = (p.0 + (q.0 - p.0) * f, p.1 + (q.1 - p.1) * f);
                        let coeff = &model[band_of(pt_scan(centre, scan_x), lo, span)].coef[phase];
                        let [u, v] = if nx == 16 {
                            uv.at(centre.0, centre.1)
                        } else {
                            aperture(uv, centre, dx, dy)
                        };
                        for c in 0..2 {
                            let z = coeff[0][c] + u * coeff[1][c] + v * coeff[2][c];
                            let bit = (j * 16 + i) * 4 + c * 2;
                            soft[spread(bit)] = z;
                            soft[spread(bit + 1)] = z.abs() - 2.;
                        }
                    }
                }
                if let Some((p, _, _)) = decode_with_code(&soft, tile, self.descriptor) {
                    self.seen[tile][phase] = time;
                    result.push(p);
                }
                if attempts == 8 && result.len() < 4 {
                    break;
                }
            }
            let covered = self
                .seen
                .iter()
                .filter(|t| time - t[phase] < 52000.)
                .count();
            if attempts == 0 || covered * 100 >= count * 78 {
                self.history.clear();
                self.last = time;
                self.attempted = attempts;
                return result;
            }
            self.fast_pause = 8;
            let (w, h) = self.bufs.sample_into(warp, uv);
            result.extend(self.push_field(w, h, warp.layout, time, layers));
            return result;
        }
        let (w, h) = self.bufs.sample_into(warp, uv);
        self.push_field(w, h, warp.layout, time, layers)
    }

    fn push_field(
        &mut self,
        w: usize,
        h: usize,
        layout: Layout,
        time: f64,
        layers: &[crate::fountain::Sink; 2],
    ) -> Vec<[u8; PACKET]> {
        self.attempted = 0;
        let total = w * h;
        let lo = self.bufs.row[..total]
            .iter()
            .copied()
            .fold(f32::INFINITY, f32::min);
        let hi = self.bufs.row[..total]
            .iter()
            .copied()
            .fold(f32::NEG_INFINITY, f32::max);
        let inv_span = BINS as f32 / (hi - lo).max(1.);
        let band = |row_v: f32| (((row_v - lo) * inv_span) as usize).min(BINS - 1);

        let mut raw18: [Fit<F>; BINS] = Default::default();
        for y in 2..h - 2 {
            for x in 2..w - 2 {
                if x % S == 0 || y % S == 0 {
                    let truth =
                        std::array::from_fn(|k| training(x, y, k as u32).map(|a| a as f32));
                    let feat = self.bufs.feature(w, h, x, y);
                    raw18[band(self.bufs.row[y * w + x])].add(&feat, truth, F);
                }
            }
        }
        let model = solve_models(&raw18, F);
        let spatial: [[Pair; F]; BINS] = std::array::from_fn(|b| {
            let m = &model[b];
            let k = (0..4)
                .max_by(|&a, &c| m.quality[a].total_cmp(&m.quality[c]))
                .unwrap();
            let gain = 1. / m.quality[k].sqrt().max(0.3);
            m.coef[k].map(|p| [p[0] * gain, p[1] * gain])
        });

        if time <= self.last
            || time - self.last > 39000.
            || self.history.last().is_some_and(|v| v.len() != total)
        {
            self.recycled_eq.append(&mut self.history);
            self.seen.clear();
            self.decisions.clear();
            self.pending.clear();
        }
        let slow = time - self.last > 25000. && time - self.last < 42000.;
        if slow && self.history.len() > 1 {
            self.recycled_eq.push(self.history.remove(0));
        }
        self.last = time;
        let tile_count = (w / S) * (h / S);
        self.seen.resize(tile_count, [-1e9; 4]);
        self.decisions.resize_with(tile_count, Default::default);
        self.pending.resize_with(tile_count, Default::default);

        let mut equalized = self.recycled_eq.pop().unwrap_or_default();
        equalized.resize(total, [0.; 2]);

        // Fast border + unrolled interior 2-channel spatial equalizer.
        for y in [0, 1, h - 2, h - 1] {
            for x in 0..w {
                let i = y * w + x;
                let weights = &spatial[band(self.bufs.row[i])];
                let feat = self.bufs.feature(w, h, x, y);
                let mut s0 = 0.;
                let mut s1 = 0.;
                for k in 0..F {
                    s0 += feat[k] * weights[k][0];
                    s1 += feat[k] * weights[k][1];
                }
                equalized[i] = [s0, s1];
            }
        }
        for y in 2..h - 2 {
            for x in [0, 1, w - 2, w - 1] {
                let i = y * w + x;
                let weights = &spatial[band(self.bufs.row[i])];
                let feat = self.bufs.feature(w, h, x, y);
                let mut s0 = 0.;
                let mut s1 = 0.;
                for k in 0..F {
                    s0 += feat[k] * weights[k][0];
                    s1 += feat[k] * weights[k][1];
                }
                equalized[i] = [s0, s1];
            }
            let p = self.bufs.data.as_ptr();
            let lptr = self.bufs.luminance.as_ptr();
            let rptr = self.bufs.row.as_ptr();
            let eptr = equalized.as_mut_ptr();
            unsafe {
                for x in 2..w - 2 {
                    let i = y * w + x;
                    let wt = &spatial[band(*rptr.add(i))];
                    let c0 = *p.add(i);
                    let l1 = *p.add(i - 1);
                    let r1 = *p.add(i + 1);
                    let u1 = *p.add(i - w);
                    let d1 = *p.add(i + w);
                    let ul = *p.add(i - w - 1);
                    let ur = *p.add(i - w + 1);
                    let dl = *p.add(i + w - 1);
                    let dr = *p.add(i + w + 1);
                    let l2 = *p.add(i - 2);
                    let r2 = *p.add(i + 2);
                    let u2 = *p.add(i - 2 * w);
                    let d2 = *p.add(i + 2 * w);

                    let f1 = c0[0];
                    let f2 = (l1[0] + r1[0]) * 0.5;
                    let f3 = (u1[0] + d1[0]) * 0.5;
                    let f4 = (ul[0] + ur[0] + dl[0] + dr[0]) * 0.25;
                    let f5 = (l1[0] - r1[0]) * 0.5;
                    let f6 = (u1[0] - d1[0]) * 0.5;
                    let f7 = (l2[0] + r2[0] + u2[0] + d2[0]) * 0.25;

                    let f8 = c0[1];
                    let f9 = (l1[1] + r1[1]) * 0.5;
                    let f10 = (u1[1] + d1[1]) * 0.5;
                    let f11 = (ul[1] + ur[1] + dl[1] + dr[1]) * 0.25;
                    let f12 = (l1[1] - r1[1]) * 0.5;
                    let f13 = (u1[1] - d1[1]) * 0.5;
                    let f14 = (l2[1] + r2[1] + u2[1] + d2[1]) * 0.25;

                    let yn = *lptr.add(i);
                    let f16 = yn * f1 * (1. / 64.);
                    let f17 = yn * f8 * (1. / 64.);

                    let o0 = wt[0][0]
                        + f1 * wt[1][0] + f2 * wt[2][0] + f3 * wt[3][0] + f4 * wt[4][0]
                        + f5 * wt[5][0] + f6 * wt[6][0] + f7 * wt[7][0]
                        + f8 * wt[8][0] + f9 * wt[9][0] + f10 * wt[10][0] + f11 * wt[11][0]
                        + f12 * wt[12][0] + f13 * wt[13][0] + f14 * wt[14][0]
                        + yn * wt[15][0] + f16 * wt[16][0] + f17 * wt[17][0];
                    let o1 = wt[0][1]
                        + f1 * wt[1][1] + f2 * wt[2][1] + f3 * wt[3][1] + f4 * wt[4][1]
                        + f5 * wt[5][1] + f6 * wt[6][1] + f7 * wt[7][1]
                        + f8 * wt[8][1] + f9 * wt[9][1] + f10 * wt[10][1] + f11 * wt[11][1]
                        + f12 * wt[12][1] + f13 * wt[13][1] + f14 * wt[14][1]
                        + yn * wt[15][1] + f16 * wt[16][1] + f17 * wt[17][1];
                    *eptr.add(i) = [o0, o1];
                }
            }
        }

        let hist_len = self.history.len();
        let time_size = 3 + 2 * hist_len;
        let obs7 = |i: usize| -> [f32; 7] {
            let mut f = [0.; 7];
            f[0] = 1.;
            f[1] = equalized[i][0];
            f[2] = equalized[i][1];
            if hist_len >= 1 {
                let h0 = &self.history[hist_len - 1];
                f[3] = h0[i][0];
                f[4] = h0[i][1];
                if hist_len >= 2 {
                    let h1 = &self.history[hist_len - 2];
                    f[5] = h1[i][0];
                    f[6] = h1[i][1];
                }
            }
            f
        };

        let mut raw7: [Fit<7>; BINS] = Default::default();
        for y in 0..h {
            if y % S == 0 {
                for x in 0..w {
                    let truth =
                        std::array::from_fn(|k| training(x, y, k as u32).map(|a| a as f32));
                    let i = y * w + x;
                    raw7[band(self.bufs.row[i])].add(&obs7(i), truth, time_size);
                }
            } else {
                for x in (0..w).step_by(S) {
                    let truth =
                        std::array::from_fn(|k| training(x, y, k as u32).map(|a| a as f32));
                    let i = y * w + x;
                    raw7[band(self.bufs.row[i])].add(&obs7(i), truth, time_size);
                }
            }
        }
        let timing = solve_models(&raw7, time_size);

        let mut result = vec![];
        let wide = w / S >= 16;
        let map = addresses(w / S, h / S);

        if wide {
            let mut reliability = [[0f32; 4]; BINS];
            let mut leakage = [[[0f32; 4]; 4]; BINS];
            if w / S == 16 {
                for (b, m) in timing.iter().enumerate() {
                    for (p, &q) in m.quality.iter().enumerate() {
                        reliability[b][p] = (q / (1.10 - q)).clamp(0.03, 3.);
                        leakage[b][p] = m.leak[p].map(|x| {
                            if x.abs() < 0.025 {
                                0.
                            } else {
                                2.05 * x / q.max(0.3)
                            }
                        });
                    }
                }
            }
            // Pre-scan which (tile, phase) pairs actually pass quality, freshness, and Sink::should_skip.
            let mut active_phases: u8 = 0;
            let mut active_list: Vec<(usize, usize)> = Vec::with_capacity(32);
            for ty in 0..h / S {
                for tx in 0..w / S {
                    let xm = if w / S == 16 && tx % 2 == 0 {
                        w / 2
                    } else {
                        tx * S + S / 2
                    };
                    let ym = ty * S + S / 2;
                    let b_mid = band(self.bufs.row[ym * w + xm]);
                    let mid = &timing[b_mid];
                    let mut phases = [0, 1, 2, 3];
                    phases.sort_by(|&a, &b| mid.quality[b].total_cmp(&mid.quality[a]));
                    let tile = ty * (w / S) + tx;
                    let known = &self.decisions[tile];
                    for &phase in phases.iter().take(3) {
                        let age = time - self.seen[tile][phase];
                        if mid.quality[phase] < 0.36
                            || age < 41000.
                            || (slow && age < 94000. && model[b_mid].quality[phase] < 0.22)
                        {
                            continue;
                        }
                        let quality = mid.quality[phase]
                            + (0..4)
                                .filter(|&k| {
                                    k != phase
                                        && known[k].as_ref().is_some_and(|d| time - d.time < 39000.)
                                })
                                .map(|k| mid.leak[phase][k].powi(2) / mid.quality[phase].max(0.1))
                                .sum::<f32>();
                        let min_q = if tile % 2 == 0 { 0.42 } else { 0.78 };
                        if quality < min_q {
                            continue;
                        }
                        let pinned = self.headers[b_mid][phase].filter(|h| {
                            mid.quality[phase] > 0.85 && time >= h.time && time - h.time < 40000.
                        });
                        if let Some(hdr) = pinned {
                            if hdr.tile_known(tile, tile_count, self.descriptor, layout, layers) {
                                continue;
                            }
                        }
                        active_phases |= 1 << phase;
                        if active_list.len() <= 28 {
                            active_list.push((tile, phase));
                        }
                    }
                }
            }

            if active_phases == 0 {
                if self.history.len() == 2 {
                    self.recycled_eq.push(self.history.remove(0));
                }
                self.history.push(equalized);
                return result;
            }

            self.bufs.wide_soft.resize(total, [[0.; 2]; 4]);
            if active_list.len() <= 28 {
                self.bufs.soft_ready.clear();
                self.bufs.soft_ready.resize(total, 0);
                for &(tile, phase) in &active_list {
                    let pbit = 1u8 << phase;
                    for i in 0..256 {
                        let base_cell = map[tile * 256 + i] as usize;
                        for dx in 0..2 {
                            let cell = base_cell + dx;
                            if (self.bufs.soft_ready[cell] & pbit) == 0 {
                                self.bufs.soft_ready[cell] |= pbit;
                                let m = &timing[band(self.bufs.row[cell])];
                                let q = m.quality[phase];
                                if q < 0.18 {
                                    self.bufs.wide_soft[cell][phase] = [0.; 2];
                                } else {
                                    let f = obs7(cell);
                                    let c_arr = &m.coef[phase];
                                    let mut v0 = c_arr[0][0];
                                    let mut v1 = c_arr[0][1];
                                    for k in 1..time_size {
                                        v0 += f[k] * c_arr[k][0];
                                        v1 += f[k] * c_arr[k][1];
                                    }
                                    let inv_q = 1. / q.max(0.30);
                                    self.bufs.wide_soft[cell][phase] = [v0 * inv_q, v1 * inv_q];
                                }
                            }
                        }
                    }
                }
            } else {
                for y in 0..h {
                    if y % S == 0 {
                        continue;
                    }
                    let row_base = y * w;
                    for tx in 0..w / S {
                        let start = row_base + tx * S + 1;
                        for j in start..start + (S - 1) {
                            let m = &timing[band(self.bufs.row[j])];
                            let f = obs7(j);
                            let sym = &mut self.bufs.wide_soft[j];
                            let mut pm = active_phases;
                            while pm != 0 {
                                let phase = pm.trailing_zeros() as usize;
                                pm &= pm - 1;
                                let q = m.quality[phase];
                                if q < 0.18 {
                                    sym[phase] = [0.; 2];
                                    continue;
                                }
                                let c_arr = &m.coef[phase];
                                let mut v0 = c_arr[0][0];
                                let mut v1 = c_arr[0][1];
                                for k in 1..time_size {
                                    v0 += f[k] * c_arr[k][0];
                                    v1 += f[k] * c_arr[k][1];
                                }
                                let inv_q = 1. / q.max(0.30);
                                sym[phase] = [v0 * inv_q, v1 * inv_q];
                            }
                        }
                    }
                }
            }

            for ty in 0..h / S {
                for tx in 0..w / S {
                    let xm = if w / S == 16 && tx % 2 == 0 {
                        w / 2
                    } else {
                        tx * S + S / 2
                    };
                    let ym = ty * S + S / 2;
                    let b_mid = band(self.bufs.row[ym * w + xm]);
                    let mid = &timing[b_mid];
                    let mut phases = [0, 1, 2, 3];
                    phases.sort_by(|&a, &b| mid.quality[b].total_cmp(&mid.quality[a]));
                    for &phase in phases.iter().take(3) {
                        let tile = ty * (w / S) + tx;
                        let age = time - self.seen[tile][phase];
                        if mid.quality[phase] < 0.36
                            || age < 41000.
                            || (slow && age < 94000. && model[b_mid].quality[phase] < 0.22)
                        {
                            continue;
                        }
                        let known = &self.decisions[tile];
                        let quality = mid.quality[phase]
                            + (0..4)
                                .filter(|&k| {
                                    k != phase
                                        && known[k].as_ref().is_some_and(|d| time - d.time < 39000.)
                                })
                                .map(|k| mid.leak[phase][k].powi(2) / mid.quality[phase].max(0.1))
                                .sum::<f32>();
                        if quality < if tile % 2 == 0 { 0.42 } else { 0.78 } {
                            continue;
                        }
                        let pinned = self.headers[b_mid][phase].filter(|h| {
                            mid.quality[phase] > 0.85 && time >= h.time && time - h.time < 40000.
                        });
                        if let Some(header) = pinned {
                            if header.tile_known(
                                tile,
                                tile_count,
                                self.descriptor,
                                layout,
                                layers,
                            ) {
                                continue;
                            }
                        }

                        self.attempted += 1;
                        let mut soft = [0.; N];
                        let sign = tile % 2 == 0;
                        let radius = if w / S == 18 { 2.0 } else { 2.13 };
                        let mut priors = [None; 4];
                        if sign && w / S == 16 {
                            for k in 0..4 {
                                if k != phase {
                                    priors[k] =
                                        known[k].as_ref().filter(|d| time - d.time < 39000.);
                                }
                            }
                        }
                        for i in 0..256 {
                            let j = map[tile * 256 + i] as usize;
                            for dx in 0..2 {
                                let cell = j + dx;
                                let mut pair = self.bufs.wide_soft[cell][phase];
                                if sign && w / S == 16 {
                                    let b = band(self.bufs.row[cell]);
                                    let m = &timing[b];
                                    if m.quality[phase] < 0.75 {
                                        for (k, d) in priors.iter().enumerate() {
                                            let Some(d) = d else { continue };
                                            let gain = leakage[b][phase][k];
                                            let bits = d.values[i][0] >> (2 - 2 * dx);
                                            pair[0] -= if bits & 2 == 0 { gain } else { -gain };
                                            pair[1] -= if bits & 1 == 0 { gain } else { -gain };
                                        }
                                    }
                                    pair = pair.map(|v| v * (1.6 * 0.35) * reliability[b][phase]);
                                } else if !sign {
                                    pair = pair.map(|v| (v.abs() - radius) * 1.85);
                                }
                                soft[spread(i * 4 + dx * 2)] = pair[0];
                                soft[spread(i * 4 + dx * 2 + 1)] = pair[1];
                            }
                        }

                        let pending = &mut self.pending[tile][phase];
                        if let Some(old) =
                            pending.as_ref().filter(|e| time - e.time < 26000.)
                        {
                            for (v, prior) in soft.iter_mut().zip(old.soft.iter()) {
                                *v = (*v + 0.66 * prior).clamp(-12., 12.);
                            }
                        }
                        let original_tag: [f32; 32] = soft[..32].try_into().unwrap();
                        if let Some(header) = pinned {
                            header.apply(&mut soft, tile, tile_count);
                        }
                        if let Some((p, bits, _)) = decode_with_code(&soft, tile, self.descriptor) {
                            if let Some(header) = Header::from_packet(&p, tile_count, time) {
                                if header.epoch as usize % 4 == phase {
                                    self.headers[b_mid][phase] = Some(header);
                                }
                            }
                            self.seen[tile][phase] = time;
                            *pending = None;

                            if w / S == 18 || tile % 2 != 0 {
                                result.push(p);
                                continue;
                            }
                            let values = Box::new(std::array::from_fn(|i| {
                                let b = |j| {
                                    let pos = spread(i * 4 + j);
                                    ((bits[pos / 32] >> (pos % 32)) & 1) as u8
                                };
                                [(b(0) * 8 + b(1) * 4 + b(2) * 2 + b(3)) as i8, 0]
                            }));
                            self.decisions[tile][phase] = Some(Decision { time, values });
                            result.push(p);
                        } else {
                            soft[..32].copy_from_slice(&original_tag);
                            if let Some(old) = pending {
                                old.time = time;
                                old.soft.copy_from_slice(&soft);
                            } else {
                                *pending = Some(Evidence {
                                    time,
                                    soft: Box::new(soft),
                                });
                            }
                        }
                    }
                }
            }
            if self.history.len() == 2 {
                self.recycled_eq.push(self.history.remove(0));
            }
            self.history.push(equalized);
            return result;
        }

        // Standard (Square 9x9) spatial-temporal path
        for ty in 0..h / S {
            for tx in 0..w / S {
                let xm = tx * S + S / 2;
                let ym = ty * S + S / 2;
                let b_mid = band(self.bufs.row[ym * w + xm]);
                let mid = &timing[b_mid];
                let mut phases = [0, 1, 2, 3];
                phases.sort_by(|&a, &b| mid.quality[b].total_cmp(&mid.quality[a]));
                for &phase in phases.iter().take(3) {
                    let tile = ty * (w / S) + tx;
                    let age = time - self.seen[tile][phase];
                    if mid.quality[phase] < 0.36
                        || age < 52000.
                        || (slow && age < 94000. && model[b_mid].quality[phase] < 0.22)
                    {
                        continue;
                    }
                    let known = &self.decisions[tile];
                    let quality = mid.quality[phase]
                        + (0..4)
                            .filter(|&k| {
                                k != phase
                                    && known[k].as_ref().is_some_and(|d| time - d.time < 39000.)
                            })
                            .map(|k| mid.leak[phase][k].powi(2) / mid.quality[phase].max(0.1))
                            .sum::<f32>();
                    if quality < 0.65 {
                        continue;
                    }
                    let pinned = self.headers[b_mid][phase].filter(|h| {
                        mid.quality[phase] > 0.85 && time >= h.time && time - h.time < 40000.
                    });
                    if let Some(header) = pinned {
                        if header.tile_known(tile, tile_count, self.descriptor, layout, layers) {
                            continue;
                        }
                    }
                    self.attempted += 1;
                    let mut soft = [0.; N];
                    for i in 0..256 {
                        let j = map[tile * 256 + i] as usize;
                        for c in 0..2 {
                            let m = &timing[band(self.bufs.row[j])];
                            let feat = obs7(j);
                            let mut v = feat[..time_size]
                                .iter()
                                .zip(m.coef[phase])
                                .map(|(a, k)| a * k[c])
                                .sum::<f32>();
                            for k in 0..4 {
                                if k != phase {
                                    if let Some(d) = &known[k] {
                                        if time - d.time < 60000. {
                                            v -= m.leak[phase][k] * d.values[i][c] as f32;
                                        }
                                    }
                                }
                            }
                            v /= m.quality[phase].max(0.30);
                            soft[spread(i * 4 + c * 2)] = (v * 1.8).clamp(-6., 6.);
                            soft[spread(i * 4 + c * 2 + 1)] =
                                (v.abs() - if slow { 1.92 } else { 1.82 }) * 1.65;
                        }
                    }
                    let pending = &mut self.pending[tile][phase];
                    if let Some(old) = pending.as_ref().filter(|e| time - e.time < 42000.) {
                        for (v, prior) in soft.iter_mut().zip(old.soft.iter()) {
                            *v = (*v + 0.66 * prior).clamp(-12., 12.);
                        }
                    }
                    let original_tag: [f32; 32] = soft[..32].try_into().unwrap();
                    if let Some(header) = pinned {
                        header.apply(&mut soft, tile, tile_count);
                    }
                    if let Some((p, bits, _)) = decode_with_code(&soft, tile, self.descriptor) {
                        if let Some(header) = Header::from_packet(&p, tile_count, time) {
                            if header.epoch as usize % 4 == phase {
                                self.headers[b_mid][phase] = Some(header);
                            }
                        }
                        self.seen[tile][phase] = time;
                        *pending = None;

                        let values = Box::new(std::array::from_fn(|i| {
                            let b = |j| {
                                let pos = spread(i * 4 + j);
                                ((bits[pos / 32] >> (pos % 32)) & 1) as u8
                            };
                            [pam(b(0), b(1)) as i8, pam(b(2), b(3)) as i8]
                        }));
                        self.decisions[tile][phase] = Some(Decision { time, values });
                        result.push(p);
                    } else {
                        soft[..32].copy_from_slice(&original_tag);
                        if let Some(old) = pending {
                            old.time = time;
                            old.soft.copy_from_slice(&soft);
                        } else {
                            *pending = Some(Evidence {
                                time,
                                soft: Box::new(soft),
                            });
                        }
                    }
                }
            }
        }
        if self.history.len() == 2 {
            self.recycled_eq.push(self.history.remove(0));
        }
        self.history.push(equalized);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sharpen_uv_5x5_matches_reference_exact() {
        let (w, h, stride) = (64usize, 40usize, 136usize);
        let mut src = vec![0u8; stride * h];
        for y in 0..h {
            for x in 0..2 * w {
                src[y * stride + x] = mix((y * 1009 + x * 37) as u32) as u8;
            }
        }
        // Reference full-frame 5x5 filter
        let mut ref_out = src.clone();
        let mut ref_tmp = vec![0i16; stride * h];
        for y in 0..h {
            let off = y * stride;
            let row = &src[off..off + 2 * w];
            for x in 4..row.len() - 4 {
                ref_tmp[off + x] = 24 * row[x] as i16 - 5 * (row[x - 2] as i16 + row[x + 2] as i16)
                    + row[x - 4] as i16
                    + row[x + 4] as i16;
            }
        }
        for y in 2..h - 2 {
            for i in y * stride + 4..y * stride + 2 * w - 4 {
                let z = 24 * ref_tmp[i] as i32
                    - 5 * (ref_tmp[i - stride] as i32 + ref_tmp[i + stride] as i32)
                    + ref_tmp[i - 2 * stride] as i32
                    + ref_tmp[i + 2 * stride] as i32;
                ref_out[i] = ((z + 128) >> 8).clamp(0, 255) as u8;
            }
        }

        // Full-frame ROI
        let mut tmp = Vec::new();
        let mut dst = Vec::new();
        sharpen_uv_5x5(&src, w, h, stride, 0, w, 0, h, &mut tmp, &mut dst);
        assert_eq!(dst, ref_out);

        // Interior sub-ROI + border-touching sub-ROI
        for &(ux0, ux1, uy0, uy1) in &[(7, 51, 5, 33), (0, 20, 0, 15), (45, w, 25, h)] {
            dst.fill(0xaa);
            sharpen_uv_5x5(&src, w, h, stride, ux0, ux1, uy0, uy1, &mut tmp, &mut dst);
            for y in uy0..uy1 {
                let off = y * stride;
                assert_eq!(
                    &dst[off + ux0 * 2..off + ux1 * 2],
                    &ref_out[off + ux0 * 2..off + ux1 * 2],
                    "mismatch at row {y} for ROI ({ux0}..{ux1}, {uy0}..{uy1})"
                );
            }
        }
    }

    #[test]
    fn planar_16_16_matches_uv_at() {
        let (w, h) = (32usize, 48usize);
        let u: Vec<u8> = (0..w * h).map(|i| mix(i as u32 * 13 + 7) as u8).collect();
        let v: Vec<u8> = (0..w * h).map(|i| mix(i as u32 * 29 + 11) as u8).collect();
        let uv = UV {
            y: None,
            data: &u,
            planar: Some((&v, w)),
            stride: w,
            w,
            h,
            scale: (0.5, 0.5),
        };
        assert!(uv_scan_x(&uv));
        let inv65536 = 1.0f32 / 65536.0;
        for j in 2..h * 2 - 4 {
            for i in 2..w * 2 - 4 {
                let px = i as f64 + 0.37;
                let py = j as f64 + 0.61;
                let ref_uv = uv.at(px, py);
                let ux = (px * 0.5 * 65536.0).round() as i32;
                let uy = (py * 0.5 * 65536.0).round() as i32;
                let fx = (ux >> 8) & 255;
                let fy = (uy >> 8) & 255;
                let ui = (ux >> 16) as usize;
                let uj = (uy >> 16) as usize;
                let t0 = u[uj * w + ui] as i32 * (256 - fx) + u[uj * w + ui + 1] as i32 * fx;
                let b0 = u[(uj + 1) * w + ui] as i32 * (256 - fx) + u[(uj + 1) * w + ui + 1] as i32 * fx;
                let t1 = v[uj * w + ui] as i32 * (256 - fx) + v[uj * w + ui + 1] as i32 * fx;
                let b1 = v[(uj + 1) * w + ui] as i32 * (256 - fx) + v[(uj + 1) * w + ui + 1] as i32 * fx;
                let fast_u = (t0 * (256 - fy) + b0 * fy) as f32 * inv65536 - 128.0;
                let fast_v = (t1 * (256 - fy) + b1 * fy) as f32 * inv65536 - 128.0;
                assert!((fast_u - ref_uv[0]).abs() < 0.6, "U mismatch: {fast_u} vs {}", ref_uv[0]);
                assert!((fast_v - ref_uv[1]).abs() < 0.6, "V mismatch: {fast_v} vs {}", ref_uv[1]);
            }
        }
    }
}
