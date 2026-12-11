use crate::wire::{Layout, BORDER, TILE};
pub type Pt = (f64, f64);
pub struct Plane<'a> {
    pub data: &'a [u8],
    pub w: usize,
    pub h: usize,
    pub stride: usize,
}
impl Plane<'_> {
    pub fn line(&self, a: Pt, b: Pt, out: &mut [f32]) {
        let d = (out.len() - 1) as f64;
        let sx = (b.0 - a.0) / d;
        let sy = (b.1 - a.1) / d;
        let margin = (out.len() + 1) as f64 / 131072.;
        let inside = |p: Pt| {
            p.0 >= margin
                && p.1 >= margin
                && p.0 < (self.w - 1) as f64 - margin
                && p.1 < (self.h - 1) as f64 - margin
        };
        if !inside(a) || !inside(b) {
            for (i, v) in out.iter_mut().enumerate() {
                *v = self.at(a.0 + sx * i as f64, a.1 + sy * i as f64);
            }
            return;
        }
        let (mut x, mut y) = ((a.0 * 65536.).round() as i32, (a.1 * 65536.).round() as i32);
        let (dx, dy) = ((sx * 65536.).round() as i32, (sy * 65536.).round() as i32);
        let stride = self.stride;
        let base_ptr = self.data.as_ptr();
        let scale = 1.0f32 / 65536.0;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use core::arch::wasm32::*;
            let vscale = f32x4_splat(scale);
            let mut chunks = out.chunks_exact_mut(4);
            for ch in &mut chunks {
                let mut iv = [0i32; 4];
                for k in 0..4 {
                    let fx = (x >> 8) & 255;
                    let fy = (y >> 8) & 255;
                    let idx = (y >> 16) as usize * stride + (x >> 16) as usize;
                    let p = base_ptr.add(idx);
                    let q = p.add(stride);
                    let top = (*p as i32) * (256 - fx) + (*p.add(1) as i32) * fx;
                    let bottom = (*q as i32) * (256 - fx) + (*q.add(1) as i32) * fx;
                    iv[k] = top * (256 - fy) + bottom * fy;
                    x += dx;
                    y += dy;
                }
                let fv = f32x4_mul(
                    f32x4_convert_i32x4(v128_load(iv.as_ptr() as *const v128)),
                    vscale,
                );
                v128_store(ch.as_mut_ptr() as *mut v128, fv);
            }
            for v in chunks.into_remainder() {
                let fx = (x >> 8) & 255;
                let fy = (y >> 8) & 255;
                let idx = (y >> 16) as usize * stride + (x >> 16) as usize;
                let p = base_ptr.add(idx);
                let q = p.add(stride);
                let top = (*p as i32) * (256 - fx) + (*p.add(1) as i32) * fx;
                let bottom = (*q as i32) * (256 - fx) + (*q.add(1) as i32) * fx;
                *v = (top * (256 - fy) + bottom * fy) as f32 * scale;
                x += dx;
                y += dy;
            }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        for v in out {
            let fx = (x >> 8) & 255;
            let fy = (y >> 8) & 255;
            let idx = (y >> 16) as usize * stride + (x >> 16) as usize;
            unsafe {
                let p = base_ptr.add(idx);
                let q = p.add(stride);
                let top = (*p as i32) * (256 - fx) + (*p.add(1) as i32) * fx;
                let bottom = (*q as i32) * (256 - fx) + (*q.add(1) as i32) * fx;
                *v = (top * (256 - fy) + bottom * fy) as f32 * scale;
            }
            x += dx;
            y += dy;
        }
    }
    #[inline(always)]
    pub fn at(&self, x: f64, y: f64) -> f32 {
        if !(x >= 0. && y >= 0. && x < (self.w - 1) as f64 && y < (self.h - 1) as f64) {
            return 0.;
        }
        let a = x as usize;
        let b = y as usize;
        let dx = (x - a as f64) as f32;
        let dy = (y - b as f64) as f32;
        let i = b * self.stride + a;
        let k = self.stride;
        unsafe {
            let p = self.data.as_ptr().add(i);
            let v = *p as f32;
            let t = *p.add(k) as f32;
            let top = v + dx * (*p.add(1) as f32 - v);
            let bot = t + dx * (*p.add(k + 1) as f32 - t);
            top + dy * (bot - top)
        }
    }
}
fn add(a: Pt, b: Pt) -> Pt {
    (a.0 + b.0, a.1 + b.1)
}
fn sub(a: Pt, b: Pt) -> Pt {
    (a.0 - b.0, a.1 - b.1)
}
fn scale(a: Pt, b: f64) -> Pt {
    (a.0 * b, a.1 * b)
}
fn dot(a: Pt, b: Pt) -> f64 {
    a.0 * b.0 + a.1 * b.1
}
fn dist(a: Pt, b: Pt) -> f64 {
    dot(sub(a, b), sub(a, b)).sqrt()
}
fn solve<const N: usize>(mut m: [[f64; N]; N], mut b: [Pt; N]) -> Option<[Pt; N]> {
    for i in 0..N {
        let j = (i..N).max_by(|&a, &b| m[a][i].abs().total_cmp(&m[b][i].abs()))?;
        m.swap(i, j);
        b.swap(i, j);
        let d = m[i][i];
        if d.abs() < 1e-9 {
            return None;
        }
        for k in i..N {
            m[i][k] /= d;
        }
        b[i] = scale(b[i], 1. / d);
        for j in 0..N {
            if j == i {
                continue;
            }
            let a = m[j][i];
            for k in i..N {
                m[j][k] -= a * m[i][k];
            }
            b[j] = sub(b[j], scale(b[i], a));
        }
    }
    Some(b)
}

#[derive(Clone, Copy)]
struct FastQuad {
    a: Pt,
    ab: Pt,
    ad: Pt,
    g: f64,
    h: f64,
    u0: f64,
    v0: f64,
    inv_du: f64,
    inv_dv: f64,
}
impl FastQuad {
    #[inline]
    fn from_dst(l: Layout, dst: [Pt; 4]) -> Option<Self> {
        let [a, b, c, d] = dst;
        let e = sub(b, c);
        let f = sub(d, c);
        let v = add(sub(a, b), sub(c, d));
        let det = e.0 * f.1 - e.1 * f.0;
        if det.abs() < 1. {
            return None;
        }
        let g = (v.0 * f.1 - v.1 * f.0) / det;
        let h = (e.0 * v.1 - e.1 * v.0) / det;
        for j in [0.0, 1.0] {
            for i in [0.0, 1.0] {
                if (1. + g * i + h * j).abs() < 0.25 {
                    return None;
                }
            }
        }
        let ab = add(sub(b, a), scale(b, g));
        let ad = add(sub(d, a), scale(d, h));
        let cr = l.corners();
        Some(Self {
            a,
            ab,
            ad,
            g,
            h,
            u0: cr[0].0,
            v0: cr[0].1,
            inv_du: 1. / (cr[1].0 - cr[0].0),
            inv_dv: 1. / (cr[3].1 - cr[0].1),
        })
    }
    #[inline(always)]
    fn get(&self, x: f64, y: f64) -> Pt {
        let u = (x - self.u0) * self.inv_du;
        let v = (y - self.v0) * self.inv_dv;
        let k = 1. + self.g * u + self.h * v;
        scale(add(self.a, add(scale(self.ab, u), scale(self.ad, v))), 1. / k)
    }
}

#[derive(Clone)]
pub struct Warp {
    pub layout: Layout,
    coef: [Pt; 10],
}
impl Warp {
    fn basis(l: Layout, u: f64, v: f64) -> [f64; 10] {
        let x = u / l.w() as f64 - 0.5;
        let y = v / l.h() as f64 - 0.5;
        [
            1.,
            x,
            y,
            x * x,
            x * y,
            y * y,
            x * x * x,
            x * x * y,
            x * y * y,
            y * y * y,
        ]
    }
    #[inline(always)]
    pub fn get(&self, u: f64, v: f64) -> Pt {
        let x = u / self.layout.w() as f64 - 0.5;
        let y = v / self.layout.h() as f64 - 0.5;
        let xx = x * x;
        let xy = x * y;
        let yy = y * y;
        let b = [1., x, y, xx, xy, yy, xx * x, xx * y, x * yy, yy * y];
        let c = &self.coef;
        (
            b[0] * c[0].0 + b[1] * c[1].0 + b[2] * c[2].0 + b[3] * c[3].0 + b[4] * c[4].0
                + b[5] * c[5].0 + b[6] * c[6].0 + b[7] * c[7].0 + b[8] * c[8].0 + b[9] * c[9].0,
            b[0] * c[0].1 + b[1] * c[1].1 + b[2] * c[2].1 + b[3] * c[3].1 + b[4] * c[4].1
                + b[5] * c[5].1 + b[6] * c[6].1 + b[7] * c[7].1 + b[8] * c[8].1 + b[9] * c[9].1,
        )
    }
    fn fit<const N: usize>(l: Layout, points: &[(Pt, Pt)]) -> Option<Self> {
        let mut m = [[0.; N]; N];
        let mut rhs = [(0., 0.); N];
        for &(src, dst) in points {
            let b = Self::basis(l, src.0, src.1);
            for i in 0..N {
                rhs[i] = add(rhs[i], scale(dst, b[i]));
                for j in 0..N {
                    m[i][j] += b[i] * b[j];
                }
            }
        }
        let mut coef = [(0., 0.); 10];
        coef[..N].copy_from_slice(&solve(m, rhs)?);
        Some(Self { layout: l, coef })
    }
    pub fn rotated(&self, quarter: usize) -> Option<Self> {
        let l = self.layout;
        let (w, h) = (l.w() as f64, l.h() as f64);
        let mut pts = Vec::with_capacity(25);
        for y in 0..5 {
            for x in 0..5 {
                let u = w * x as f64 / 4.;
                let v = h * y as f64 / 4.;
                let (a, b) = match quarter {
                    1 => (v * w / h, h - u * h / w),
                    2 => (w - u, h - v),
                    3 => (w - v * w / h, u * h / w),
                    _ => return None,
                };
                pts.push(((u, v), self.get(a, b)));
            }
        }
        Self::fit::<10>(l, &pts)
    }
    fn quadrilateral(l: Layout, dst: [Pt; 4]) -> Option<Self> {
        let fq = FastQuad::from_dst(l, dst)?;
        let c = l.corners();
        let mut points = Vec::with_capacity(25);
        for j in 0..5 {
            for i in 0..5 {
                let u = c[0].0 + (i as f64 * 0.25) * (c[1].0 - c[0].0);
                let v = c[0].1 + (j as f64 * 0.25) * (c[3].1 - c[0].1);
                points.push(((u, v), fq.get(u, v)));
            }
        }
        Self::fit::<10>(l, &points)
    }
    pub fn local(&self, u: f64, v: f64) -> (Pt, Pt, Pt) {
        let p = self.get(u, v);
        (p, sub(self.get(u + 1., v), p), sub(self.get(u, v + 1.), p))
    }
}

#[derive(Clone)]
struct Mark {
    p: Pt,
    size: f64,
    n: usize,
}
fn ratios(s: [usize; 5], min_unit: f64) -> bool {
    let unit = s.iter().sum::<usize>() as f64 / 7.;
    unit >= min_unit
        && unit <= 70.
        && s.iter().enumerate().all(|(i, &r)| {
            let expected = if i == 2 { 3. } else { 1. };
            (r as f64 / unit - expected).abs() < if i == 2 { 1.1 } else { 0.72 }
        })
}
fn finders(im: &Plane, threshold: u8) -> Vec<Mark> {
    let mut marks: Vec<Mark> = Vec::new();
    let short = im.w.min(im.h);
    let step = (short / 500).clamp(1, 5);
    let x_step = if short >= 960 { 2 } else { 1 };
    let h_min_unit = if x_step == 2 { 1.7 } else { 1.38 };
    for y in (1..im.h - 1).step_by(step) {
        let row = &im.data[y * im.stride..y * im.stride + im.w];
        let mut start = 0;
        let mut prev = row[0] < threshold;
        let mut runs = [0; 5];
        for x in (x_step..im.w).step_by(x_step) {
            let dark = row[x] < threshold;
            if dark == prev {
                continue;
            }
            runs.rotate_left(1);
            runs[4] = x - start;
            start = x;
            prev = dark;
            if dark || !ratios(runs, h_min_unit) {
                continue;
            }
            let cx = x - runs[4] - runs[3] - runs[2] / 2;
            let size = runs.iter().sum::<usize>();
            let mut up = y;
            let mut down = y;
            let is_dark = |v: usize| im.data[v * im.stride + cx] < threshold;
            let limit = size * 2;
            while up > 0 && is_dark(up - 1) && y - up < limit {
                up -= 1;
            }
            while down + 1 < im.h && is_dark(down + 1) && down - y < limit {
                down += 1;
            }
            let mid = (up + down) as f64 / 2.;
            let mut v = [0, 0, down - up + 1, 0, 0];
            for i in [1, 0] {
                while up > 0 && is_dark(up - 1) == (i == 0) && v[i] < limit {
                    up -= 1;
                    v[i] += 1;
                }
            }
            for i in [3, 4] {
                while down + 1 < im.h && is_dark(down + 1) == (i == 4) && v[i] < limit {
                    down += 1;
                    v[i] += 1;
                }
            }
            if !ratios(v, 1.38) {
                continue;
            }
            let h = v.iter().sum::<usize>();
            if h * 2 < size || size * 2 < h {
                continue;
            }
            let p = (cx as f64 - 0.5, mid);
            if let Some(m) = marks.iter_mut().find(|m| dist(m.p, p) < size as f64 * 0.35) {
                m.p = add(m.p, scale(sub(p, m.p), 1. / (m.n + 1) as f64));
                m.n += 1;
            } else if marks.len() < 256 {
                marks.push(Mark {
                    p,
                    size: size as f64,
                    n: 1,
                });
            }
        }
    }
    marks.retain(|m| m.n >= 2);
    marks.sort_by(|a, b| b.n.cmp(&a.n));
    marks.truncate(14);
    marks
}
fn measure(im: &Plane, approx: Pt, dx: Pt, dy: Pt, radius: i32) -> Option<(Pt, f32)> {
    let sample = |p: Pt| im.at(p.0, p.1);
    let ax = scale(dx, 2.8);
    let ay = scale(dy, 2.8);
    let score = |p| {
        let a = sample(add(p, ax));
        let b = sample(sub(p, ax));
        let c = sample(add(p, ay));
        let d = sample(sub(p, ay));
        let u = a.min(b);
        let v = c.min(d);
        (u.min(v) + u.max(v).min(a.max(b).min(c.max(d)))) * 0.5 - sample(p)
    };
    let mut best = approx;
    let mut high = -999.;
    for j in -radius..=radius {
        for i in -radius..=radius {
            let p = add(approx, add(scale(dx, i as f64), scale(dy, j as f64)));
            let s = score(p) - 0.35 * (i * i + j * j) as f32;
            if s > high {
                high = s;
                best = p;
            }
        }
    }
    if high < 22. {
        return None;
    }
    let mut p = best;
    for pass in 0..2 {
        let mut max_shift = 0.0f64;
        for dir in [dx, dy] {
            let mut mid = [0.; 2];
            for (s, sign) in [-1., 1.].into_iter().enumerate() {
                let mut weight = 0.;
                let mut moment = 0.;
                let mut last = sample(p);
                for k in 1..=8 {
                    let t = k as f64 * 0.5;
                    let level = sample(add(p, scale(dir, sign * t)));
                    let grad = f64::from((level - last).max(0.));
                    last = level;
                    weight += grad;
                    moment += grad * (t - 0.25);
                }
                if weight < 15. {
                    return None;
                }
                mid[s] = moment / weight;
            }
            let shift = (mid[1] - mid[0]) * 0.5;
            max_shift = max_shift.max(shift.abs());
            p = add(p, scale(dir, shift));
        }
        if pass == 0 && radius == 0 && max_shift < 0.012 {
            break;
        }
    }
    Some((p, high))
}
fn refine(im: &Plane, warp: &Warp, radius: i32) -> Option<(Warp, usize)> {
    let mut pts = Vec::new();
    for (u, v) in warp.layout.nodes() {
        let (p, dx, dy) = warp.local(u, v);
        if let Some((q, _)) = measure(im, p, dx, dy, radius) {
            pts.push(((u, v), q));
        }
    }
    if pts.len() < 14 {
        return None;
    }
    let mut model = Warp::fit::<10>(warp.layout, &pts)?;
    for t in [2.8, 1.3, 0.70] {
        pts.retain(|&(a, b)| dist(model.get(a.0, a.1), b) < t);
        if pts.len() < 14 {
            return None;
        }
        model = Warp::fit::<10>(warp.layout, &pts)?;
    }
    let border = BORDER as f64;
    let inside: Vec<_> = pts
        .iter()
        .copied()
        .filter(|&((x, y), _)| {
            x > border
                && y > border
                && x < (warp.layout.w() - BORDER) as f64
                && y < (warp.layout.h() - BORDER) as f64
        })
        .collect();
    if inside.len() * 3 >= (warp.layout.nx - 1) * (warp.layout.ny - 1) * 2 {
        if let Some(interior) = Warp::fit::<10>(warp.layout, &inside) {
            let residual = inside
                .iter()
                .map(|&(uv, p)| dist(interior.get(uv.0, uv.1), p).powi(2))
                .sum::<f64>()
                / inside.len() as f64;
            if residual < 0.065 {
                return Some((interior, inside.len()));
            }
        }
    }
    Some((model, pts.len()))
}
fn oriented(im: &Plane, warp: &Warp) -> bool {
    let mut contrasts = [0.; 7];
    for (i, c) in contrasts.iter_mut().enumerate() {
        let u = warp.layout.w() as f64 * (0.25 + 0.075 * i as f64);
        let sample = |v| {
            let p = warp.get(u, v);
            im.at(p.0, p.1)
        };
        *c = (sample(3.) + sample(13.)) * 0.5 - sample(8.);
    }
    contrasts.sort_unstable_by(f32::total_cmp);
    contrasts[3] > 20.
}
fn oriented_fast(im: &Plane, map_pt: impl Fn(f64, f64) -> Pt, lw: f64) -> bool {
    let mut contrasts = [0.; 7];
    for (i, c) in contrasts.iter_mut().enumerate() {
        let u = lw * (0.25 + 0.075 * i as f64);
        let sample = |v| {
            let p = map_pt(u, v);
            im.at(p.0, p.1)
        };
        *c = (sample(3.) + sample(13.)) * 0.5 - sample(8.);
    }
    contrasts.sort_unstable_by(f32::total_cmp);
    contrasts[3] > 20.
}

pub fn locate(im: &Plane, old: Option<&Warp>) -> Option<(Warp, usize)> {
    if let Some(w) = old {
        let mut tracked = Vec::with_capacity(30);
        for j in 0..5 {
            for i in 0..5 {
                let u = (BORDER + (1 + i * (w.layout.nx - 2) / 4) * TILE) as f64;
                let v = (BORDER + (1 + j * (w.layout.ny - 2) / 4) * TILE) as f64;
                let (p, dx, dy) = w.local(u, v);
                if let Some((q, contrast)) = measure(im, p, dx, dy, 0) {
                    if contrast > 30. && dist(p, q) < 1.35 {
                        tracked.push(((u, v), q));
                    }
                }
            }
        }
        if tracked.len() >= 19 {
            if let Some(next) = Warp::fit::<10>(w.layout, &tracked) {
                let residual = tracked
                    .iter()
                    .map(|&(uv, p)| dist(next.get(uv.0, uv.1), p).powi(2))
                    .sum::<f64>()
                    / tracked.len() as f64;
                if residual < 0.075 && oriented(im, &next) {
                    return Some((next, tracked.len()));
                }
            }
        }
        let mut offsets = Vec::new();
        for y in [1, w.layout.ny / 2, w.layout.ny - 1] {
            for x in [1, w.layout.nx / 2, w.layout.nx - 1] {
                let (u, v) = ((BORDER + x * TILE) as f64, (BORDER + y * TILE) as f64);
                let (p, dx, dy) = w.local(u, v);
                if let Some((q, _)) = measure(im, p, dx, dy, 6) {
                    offsets.push(sub(q, p));
                }
            }
        }
        if offsets.len() >= 5 {
            offsets.sort_by(|a, b| a.0.total_cmp(&b.0));
            let x = offsets[offsets.len() / 2].0;
            offsets.sort_by(|a, b| a.1.total_cmp(&b.1));
            let y = offsets[offsets.len() / 2].1;
            let mut next = w.clone();
            next.coef[0] = add(next.coef[0], (x, y));
            if let Some(hit) = refine(im, &next, if w.layout.nx == 10 { 4 } else { 2 }) {
                if oriented(im, &hit.0) {
                    return Some(hit);
                }
            }
        }
    }

    // Order initial thresholds so high-contrast clean displays hit on the first scan.
    let thresholds = [80, 95, 110, 65, 135, 170];

    for th in thresholds {
        let marks = finders(im, th);
        if marks.len() < 3 {
            continue;
        }
        // Store lightweight (score, layout, dst, fallback_affine) without solving 10x10 polynomial inside O(M^3) loop!
        let mut guesses: Vec<(f32, Layout, [Pt; 4], [Pt; 3], [Pt; 3])> = Vec::new();
        for wide in [false, true] {
            let l = Layout::new(wide);
            let c = l.corners();
            let lw = l.w() as f64;
            for (mi, m) in marks.iter().enumerate() {
                for (ai, a) in marks.iter().enumerate() {
                    if ai == mi {
                        continue;
                    }
                    let ex = sub(a.p, m.p);
                    let lx = dist(a.p, m.p);
                    if lx < m.size * 6. {
                        continue;
                    }
                    for (bi, b) in marks.iter().enumerate() {
                        if bi == mi || bi == ai {
                            continue;
                        }
                        let ey = sub(b.p, m.p);
                        let ly = dist(b.p, m.p);
                        if ly < m.size * 6.
                            || ex.0 * ey.1 - ex.1 * ey.0 < 0.
                            || dot(ex, ey).abs() > lx * ly * 0.38
                        {
                            continue;
                        }
                        for k in 0..4 {
                            let j = (k + 1) % 4;
                            let i = (k + 3) % 4;
                            let sx = lx / dist(c[k], c[j]);
                            let sy = ly / dist(c[k], c[i]);
                            if !(0.72..1.39).contains(&(sx / sy))
                                || !(0.62..1.58).contains(&(m.size / (21. * sx)))
                            {
                                continue;
                            }
                            // Closed-form 3-point affine prediction (zero matrix Gaussian elimination!)
                            let far = (k + 2) % 4;
                            let predicted = sub(add(a.p, b.p), m.p);
                            let fourth = marks
                                .iter()
                                .filter(|v| dist(v.p, predicted) < lx.min(ly) * 0.24)
                                .min_by(|u1, u2| {
                                    dist(u1.p, predicted).total_cmp(&dist(u2.p, predicted))
                                });
                            let mut dst = [(0., 0.); 4];
                            dst[k] = m.p;
                            dst[j] = a.p;
                            dst[i] = b.p;
                            let za = (m.size / a.size).powf(2. / 3.);
                            let zb = (m.size / b.size).powf(2. / 3.);
                            dst[far] = fourth.map_or_else(
                                || {
                                    scale(
                                        sub(add(scale(a.p, za), scale(b.p, zb)), m.p),
                                        1. / (za + zb - 1.).max(0.5),
                                    )
                                },
                                |v| v.p,
                            );

                            let mut contrast = 0.;
                            if let Some(fq) = FastQuad::from_dst(l, dst) {
                                for fraction in [0.27, 0.40, 0.54, 0.68] {
                                    let u = lw * fraction;
                                    let p = fq.get(u, 8.);
                                    let dy = sub(fq.get(u, 9.), p);
                                    let mut s = 0f32;
                                    for d in -5..=5 {
                                        let q = add(p, scale(dy, d as f64));
                                        let r = add(q, scale(dy, 4.));
                                        let t = sub(q, scale(dy, 4.));
                                        s = s.max(
                                            (im.at(r.0, r.1) + im.at(t.0, t.1)) * 0.5
                                                - im.at(q.0, q.1),
                                        );
                                    }
                                    contrast += s;
                                }
                                if oriented_fast(im, |u, v| fq.get(u, v), lw) {
                                    contrast += 480.;
                                }
                            } else {
                                let affine = Warp::fit::<3>(
                                    l,
                                    &[(c[k], m.p), (c[j], a.p), (c[i], b.p)],
                                )
                                .unwrap();
                                for fraction in [0.27, 0.40, 0.54, 0.68] {
                                    let (p, _, dy) = affine.local(lw * fraction, 8.);
                                    let mut s = 0f32;
                                    for d in -5..=5 {
                                        let q = add(p, scale(dy, d as f64));
                                        let r = add(q, scale(dy, 4.));
                                        let t = sub(q, scale(dy, 4.));
                                        s = s.max(
                                            (im.at(r.0, r.1) + im.at(t.0, t.1)) * 0.5
                                                - im.at(q.0, q.1),
                                        );
                                    }
                                    contrast += s;
                                }
                                if oriented(im, &affine) {
                                    contrast += 480.;
                                }
                            }
                            if contrast >= 85. {
                                guesses.push((contrast, l, dst, [c[k], c[j], c[i]], [m.p, a.p, b.p]));
                            }
                        }
                    }
                }
            }
        }
        guesses.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, l, dst, src3, dst3) in guesses.into_iter().take(32) {
            let initial = Warp::quadrilateral(l, dst).or_else(|| {
                Warp::fit::<3>(l, &[(src3[0], dst3[0]), (src3[1], dst3[1]), (src3[2], dst3[2])])
            });
            let Some(initial) = initial else { continue };
            if let Some((mid, _)) = refine(im, &initial, 6) {
                if let Some(hit) = refine(im, &mid, 2) {
                    if oriented(im, &hit.0) {
                        return Some(hit);
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoder::Encoder;

    #[test]
    fn locate_detects_distant_252px_in_720x1280() {
        let payload: Vec<u8> = (0..8192u32).map(|i| ((i.wrapping_mul(1103515245).wrapping_add(12345)) >> 16) as u8).collect();
        let mut enc = Encoder::new(&[], &payload, false, 0x51a9_2520);
        let src_w = 824usize;
        let src_h = 824usize;
        let mut rgb = vec![0u8; src_w * src_h * 3];
        enc.draw(&mut rgb);

        let w = 720usize;
        let h = 1280usize;
        let mut y_plane = vec![30u8; w * h];
        for y in 504..776 {
            for x in 224..496 {
                y_plane[y * w + x] = 15;
            }
        }
        for dy in 0..252usize {
            let y0 = dy * src_h / 252;
            let y1 = ((dy + 1) * src_h / 252).max(y0 + 1).min(src_h);
            for dx in 0..252usize {
                let x0 = dx * src_w / 252;
                let x1 = ((dx + 1) * src_w / 252).max(x0 + 1).min(src_w);
                let mut sum = 0u32;
                let mut cnt = 0u32;
                for sy in y0..y1 {
                    for sx in x0..x1 {
                        let idx = (sy * src_w + sx) * 3;
                        let r = rgb[idx] as u32;
                        let g = rgb[idx + 1] as u32;
                        let b = rgb[idx + 2] as u32;
                        sum += (77 * r + 150 * g + 29 * b + 128) >> 8;
                        cnt += 1;
                    }
                }
                y_plane[(514 + dy) * w + (234 + dx)] = (sum / cnt.max(1)) as u8;
            }
        }
        let plane = Plane {
            data: &y_plane,
            w,
            h,
            stride: w,
        };
        let hit = locate(&plane, None);
        assert!(hit.is_some(), "expected locate() to lock on 252x252 inside 720x1280");
        let (_, hits) = hit.unwrap();
        assert!(hits >= 14, "expected >= 14 inliers on 252x252, got {hits}");
    }
}
