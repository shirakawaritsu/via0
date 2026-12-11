use crate::geometry::{Plane, Warp};

// Estimate sensor-row brightness from two disjoint parts of the transmitted
// field. Random payload texture averages out; coherent scan bands survive.
pub struct Envelope {
    gain: Vec<f32>,
    scan_x: bool,
}
impl Envelope {
    #[inline(always)]
    pub fn coord(&self, p: (f64, f64)) -> f64 {
        if self.scan_x {
            p.0
        } else {
            p.1
        }
    }
    pub fn measure(im: &Plane, warp: &Warp) -> Self {
        let scan_x = im.w < im.h;
        let l = warp.layout;
        let a = l.w() as f64;
        let b = l.h() as f64;
        let corners = [
            warp.get(a * 0.09, b * 0.09),
            warp.get(a * 0.91, b * 0.09),
            warp.get(a * 0.91, b * 0.91),
            warp.get(a * 0.09, b * 0.91),
        ];
        let axis_len = if scan_x { im.w } else { im.h };
        let mut bands = vec![[0f32; 2]; axis_len.div_ceil(4)];
        let mut first = bands.len();
        let mut end = 0;
        if !scan_x {
            for (idx, row) in bands.iter_mut().enumerate() {
                let y = (4 * idx + 2).min(im.h - 1);
                let mut lo = f64::INFINITY;
                let mut hi = f64::NEG_INFINITY;
                for k in 0..4 {
                    let p = corners[k];
                    let q = corners[(k + 1) % 4];
                    if (p.1 > y as f64) != (q.1 > y as f64) {
                        let x = p.0 + (q.0 - p.0) * (y as f64 - p.1) / (q.1 - p.1);
                        lo = lo.min(x);
                        hi = hi.max(x);
                    }
                }
                if !(hi - lo > 80.) {
                    continue;
                }
                let left = (lo.ceil() as usize).min(im.w);
                let right = (hi as usize).min(im.w);
                if right <= left + 50 {
                    continue;
                }
                let mid = (left + right) / 2;
                let line = &im.data[y * im.stride..y * im.stride + im.w];
                for (c, (x0, x1)) in [(left, mid), (mid, right)].into_iter().enumerate() {
                    let values = line[x0..x1].iter().step_by(3);
                    let n = values.len();
                    let sum: u32 = values.map(|&v| v as u32).sum();
                    row[c] = sum as f32 / n.max(1) as f32;
                }
                first = first.min(idx);
                end = idx + 1;
            }
        } else {
            for (idx, row) in bands.iter_mut().enumerate() {
                let x = (4 * idx + 2).min(im.w - 1);
                let mut lo = f64::INFINITY;
                let mut hi = f64::NEG_INFINITY;
                for k in 0..4 {
                    let p = corners[k];
                    let q = corners[(k + 1) % 4];
                    if (p.0 > x as f64) != (q.0 > x as f64) {
                        let y = p.1 + (q.1 - p.1) * (x as f64 - p.0) / (q.0 - p.0);
                        lo = lo.min(y);
                        hi = hi.max(y);
                    }
                }
                if !(hi - lo > 80.) {
                    continue;
                }
                let top = (lo.ceil() as usize).min(im.h);
                let bot = (hi as usize).min(im.h);
                if bot <= top + 50 {
                    continue;
                }
                let mid = (top + bot) / 2;
                for (c, (y0, y1)) in [(top, mid), (mid, bot)].into_iter().enumerate() {
                    let mut sum = 0u32;
                    let mut n = 0usize;
                    let mut yy = y0;
                    while yy < y1 {
                        sum += im.data[yy * im.stride + x] as u32;
                        n += 1;
                        yy += 3;
                    }
                    row[c] = sum as f32 / n.max(1) as f32;
                }
                first = first.min(idx);
                end = idx + 1;
            }
        }
        if end < first.saturating_add(12) {
            return Self {
                gain: vec![],
                scan_x,
            };
        }
        let field = &bands[first..end];
        let mut ratios = vec![[0.; 2]; field.len()];
        let mut cov = 0.;
        let mut vx = 0.;
        let mut vy = 0.;
        for j in 0..field.len() {
            let smooth = |r: usize, c: usize| {
                let group = &field[j.saturating_sub(r)..=(j + r).min(field.len() - 1)];
                group.iter().map(|v| v[c]).sum::<f32>() / group.len() as f32
            };
            for c in 0..2 {
                ratios[j][c] = smooth(1, c) / smooth(11, c).max(20.) - 1.;
            }
            let [a, b] = ratios[j];
            cov += a * b;
            vx += a * a;
            vy += b * b;
        }
        if cov < field.len() as f32 * 0.0006 || cov < 0.52 * (vx * vy).sqrt() {
            return Self {
                gain: vec![],
                scan_x,
            };
        }
        let mut gain = vec![1.; axis_len];
        for (pos_i, g) in gain.iter_mut().enumerate() {
            let pos = ((pos_i as f32 - 2.) * 0.25 - first as f32)
                .clamp(0., (field.len() - 1) as f32);
            let j = pos as usize;
            let t = pos - j as f32;
            let next = (j + 1).min(field.len() - 1);
            let r = ((ratios[j][0] + ratios[j][1]) * (1. - t)
                + (ratios[next][0] + ratios[next][1]) * t)
                * 0.5;
            *g = 1. / (1. + r).clamp(0.66, 1.45);
        }
        Self { gain, scan_x }
    }
    pub fn correct(&self, values: &mut [f32], from: f64, to: f64) {
        if self.gain.is_empty() {
            return;
        }
        let mut y = from as f32;
        let step = (to - from) as f32 / (values.len() - 1) as f32;
        let end = self.gain.len() - 1;
        for p in values {
            *p *= self.gain[(y as usize).min(end)];
            y += step;
        }
    }
}
