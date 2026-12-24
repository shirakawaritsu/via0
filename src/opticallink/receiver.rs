use crate::{
    fountain::Sink,
    geometry::{locate, Plane, Pt, Warp},
    wire::*,
};
const SIDE: usize = 38;
const N: usize = SIDE * SIDE;

#[derive(Clone)]
struct Sample {
    v: Vec<f32>,
    decoded: Option<(usize, [u32; 32])>,
    phase: [f32; 4],
}
fn at(im: &Plane, p: Pt) -> f32 {
    im.at(p.0, p.1)
}
#[derive(Clone, Copy, Default)]
struct Rail {
    phase: [f32; 4],
    upper: bool,
    row: f64,
}

pub fn predict_slot(
    header: crate::descriptor::Descriptor,
    l: Layout,
    epoch: u32,
    tile: usize,
    lane: usize,
) -> (usize, u32) {
    let n = l.nx * l.ny * 2;
    let slot = epoch as usize * n + lane * n / 2 + (tile + epoch as usize * 37) % (n / 2);
    if header.lengths[0] <= 4 {
        return (1, (slot as u32) & crate::fountain::ORD_MASK);
    }
    let preview = header.lengths[0].div_ceil(BODY);
    let boundary = preview + preview.div_ceil(2) + n;
    if slot < boundary || header.lengths[1] == 4 {
        return (0, (slot as u32) & crate::fountain::ORD_MASK);
    }
    let t = slot - boundary;
    const PERIOD: usize = 11;
    if t % PERIOD == 0 {
        (0, ((boundary + t / PERIOD) as u32) & crate::fountain::ORD_MASK)
    } else {
        (1, ((t - 1 - t / PERIOD) as u32) & crate::fountain::ORD_MASK)
    }
}

#[inline]
fn slot_known(
    layers: &[Sink; 2],
    header: crate::descriptor::Descriptor,
    l: Layout,
    epoch: u32,
    tile: usize,
    lane: usize,
) -> bool {
    let (layer, ord) = predict_slot(header, l, epoch, tile, lane);
    layers[layer].should_skip(ord, header.lengths[layer], header.session)
}

#[inline]
fn verify_epoch_from_packet(
    p: &[u8; PACKET],
    header: crate::descriptor::Descriptor,
    l: Layout,
    tile: usize,
    clock: usize,
) -> Option<u32> {
    let tag = u32::from_le_bytes(p[..4].try_into().unwrap());
    let pkt_layer = (tag >> 31) as usize;
    let pkt_ord = tag & crate::fountain::ORD_MASK;
    let n = l.nx * l.ny * 2;
    let slot = if header.lengths[0] <= 4 {
        if pkt_layer != 1 {
            return None;
        }
        pkt_ord as usize
    } else {
        let preview = header.lengths[0].div_ceil(BODY);
        let boundary = preview + preview.div_ceil(2) + n;
        if header.lengths[1] == 4 {
            if pkt_layer != 0 {
                return None;
            }
            pkt_ord as usize
        } else if pkt_layer == 0 {
            let ord = pkt_ord as usize;
            if ord < boundary {
                ord
            } else {
                boundary + (ord - boundary) * 11
            }
        } else {
            let u = pkt_ord as usize;
            // Inverse of u = t - 1 - t / 11 (where t % 11 != 0): t = u + 1 + u / 10
            boundary + u + 1 + u / 10
        }
    };
    let epoch = (slot / n) as u32;
    if (epoch as usize) % 8 != clock {
        return None;
    }
    let (chk_layer, chk_ord) = predict_slot(header, l, epoch, tile, 0);
    if chk_layer == pkt_layer && chk_ord == pkt_ord {
        Some(epoch)
    } else {
        None
    }
}

struct Curve {
    rails: [Vec<Rail>; 2],
    scan_x: bool,
}
impl Curve {
    fn measure(im: &Plane, w: &Warp) -> Self {
        let scan_x = im.w < im.h;
        let l = w.layout;
        let mut rails = [Vec::new(), Vec::new()];
        for ty in 0..=l.ny {
            for tx in 0..l.nx {
                let x = (BORDER + tx * TILE) as f64;
                let y = (BORDER + ty * TILE) as f64;
                let mut levels = [0.; 6];
                for (g, v) in levels.iter_mut().enumerate() {
                    *v = at(im, w.get(x + 6.5 + g as f64 * 5., y));
                }
                let low = levels[0].min(levels[1]);
                let range = (levels[0] - levels[1]).abs();
                if range < 14. {
                    continue;
                }
                let mut phase =
                    std::array::from_fn(|k| ((levels[k + 2] - low) / range).clamp(0., 1.));
                let sum = phase.iter().sum::<f32>();
                if !(0.35..1.9).contains(&sum) {
                    continue;
                }
                phase = phase.map(|v| v / sum);
                let group = usize::from(l.nx == 16 && tx % 2 == 0);
                let pt = w.get(x + 19., y);
                rails[group].push(Rail {
                    phase,
                    upper: levels[0] > levels[1],
                    row: if scan_x { pt.0 } else { pt.1 },
                });
            }
        }
        Self { rails, scan_x }
    }
    fn sample(&self, w: &Warp, tx: usize, ty: usize) -> Rail {
        let l = w.layout;
        let group = usize::from(l.nx == 16 && tx % 2 == 0);
        let pt = w.get(
            (BORDER + tx * TILE + 19) as f64,
            (BORDER + ty * TILE + 19) as f64,
        );
        let row = if self.scan_x { pt.0 } else { pt.1 };
        let mut weights = [0.; 4];
        let mut norm = 0.;
        let mut upper = 0.;
        let mut nearest = Rail::default();
        let mut best = f64::INFINITY;
        for r in &self.rails[group] {
            let d = (r.row - row).abs();
            if d < best {
                nearest = *r;
                best = d;
            }
            let weight = (1. - d as f32 / 90.).max(0.).powi(2);
            norm += weight;
            if r.upper {
                upper += weight;
            }
            for k in 0..4 {
                weights[k] += weight * r.phase[k];
            }
        }
        if norm < 0.01 {
            return nearest;
        }
        Rail {
            phase: weights.map(|v| v / norm),
            upper: upper > 0.5 * norm,
            row,
        }
    }
}

fn samples(
    im: &Plane,
    w: &Warp,
    tx: usize,
    ty: usize,
    env: &crate::envelope::Envelope,
    rail: Rail,
    mut v: Vec<f32>,
) -> Sample {
    let x = (BORDER + tx * TILE) as f64;
    let y = (BORDER + ty * TILE) as f64;
    v.resize(N, 0.);
    // 3-point quadratic finite-difference stepping along tile left/right edges (< 0.0002 px vs full cubic).
    let a0 = w.get(x + 0.5, y + 0.5);
    let am = w.get(x + 0.5, y + 19.0);
    let a1 = w.get(x + 0.5, y + 37.5);
    let b0 = w.get(x + SIDE as f64 - 0.5, y + 0.5);
    let bm = w.get(x + SIDE as f64 - 0.5, y + 19.0);
    let b1 = w.get(x + SIDE as f64 - 0.5, y + 37.5);
    let h = 18.5f64;
    let inv_h = 1.0 / h;
    let inv_hh = 1.0 / (h * h);
    let step_params = |p0: (f64, f64), pm: (f64, f64), p1: (f64, f64)| {
        let c2x = (p0.0 - 2.0 * pm.0 + p1.0) * inv_hh;
        let c2y = (p0.1 - 2.0 * pm.1 + p1.1) * inv_hh;
        let c1x = (pm.0 - p0.0) * inv_h - 0.5 * h * c2x;
        let c1y = (pm.1 - p0.1) * inv_h - 0.5 * h * c2y;
        ((c1x + 0.5 * c2x, c1y + 0.5 * c2y), (c2x, c2y))
    };
    let (mut da, dda) = step_params(a0, am, a1);
    let (mut db, ddb) = step_params(b0, bm, b1);
    let mut a = a0;
    let mut b = b0;
    for j in 0..SIDE {
        im.line(a, b, &mut v[j * SIDE..(j + 1) * SIDE]);
        env.correct(&mut v[j * SIDE..(j + 1) * SIDE], env.coord(a), env.coord(b));
        a = (a.0 + da.0, a.1 + da.1);
        da = (da.0 + dda.0, da.1 + dda.1);
        b = (b.0 + db.0, b.1 + db.1);
        db = (db.0 + ddb.0, db.1 + ddb.1);
    }
    let phase = rail.phase;
    let mut mean = [[0f32; 8]; 8];
    for j in 0..32 {
        let row_s = &v[(j + 3) * SIDE + 3..(j + 3) * SIDE + 35];
        let m_row = &mut mean[j / 4];
        for i in 0..8 {
            let c = &row_s[i * 4..i * 4 + 4];
            m_row[i] += (c[0] + c[1] + c[2] + c[3]) * (1. / 16.);
        }
    }
    const NORM: [f32; 8] = [6., 8., 9., 9., 9., 9., 8., 6.];
    let mut horizontal = [[0.; 8]; 8];
    for j in 0..8 {
        for i in 0usize..8 {
            for k in i.saturating_sub(2)..=(i + 2).min(7) {
                horizontal[j][i] += mean[j][k] * (3 - i.abs_diff(k)) as f32;
            }
        }
    }
    let smoothed = std::array::from_fn::<_, 8, _>(|j| {
        std::array::from_fn::<_, 8, _>(|i| {
            let mut sum = 0.;
            for k in j.saturating_sub(2)..=(j + 2).min(7) {
                sum += horizontal[k][i] * (3 - j.abs_diff(k)) as f32;
            }
            128. / (sum / (NORM[j] * NORM[i])).max(25.)
        })
    });
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let c128 = f32x4_splat(128.0);
        for j in 0..SIDE {
            let srow = &smoothed[(j.saturating_sub(3) / 4).min(7)];
            let rptr = v.as_mut_ptr().add(j * SIDE);
            for i in 0..3 {
                *rptr.add(i) = *rptr.add(i) * srow[0] - 128.0;
            }
            for blk in 0..8 {
                let p = rptr.add(3 + blk * 4) as *mut v128;
                let g = f32x4_splat(srow[blk]);
                v128_store(p, f32x4_sub(f32x4_mul(v128_load(p), g), c128));
            }
            for i in 35..SIDE {
                *rptr.add(i) = *rptr.add(i) * srow[7] - 128.0;
            }
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for j in 0..SIDE {
            let srow = &smoothed[(j.saturating_sub(3) / 4).min(7)];
            for i in 0..SIDE {
                v[j * SIDE + i] = v[j * SIDE + i] * srow[(i.saturating_sub(3) / 4).min(7)] - 128.;
            }
        }
    }
    Sample {
        v,
        phase,
        decoded: None,
    }
}

pub(crate) fn inverse_filter(buf: &[f32], out: &mut [f32; N], a: f32, b: f32) {
    let rho = a.clamp(0., 0.99);
    let table = crate::filter_table::FILTERS;
    let pos = table
        .partition_point(|row| row.0 < rho)
        .min(table.len() - 1);
    out.fill(0.);
    let py = table
        .partition_point(|row| row.0 < b.clamp(0., 0.99))
        .min(table.len() - 1);
    for ((hx, sign), (mut hy, _)) in table[pos].1.into_iter().zip(table[py].1) {
        if hx.iter().zip(hy).map(|(x, y)| x * y).sum::<f32>() < 0. {
            hy = hy.map(|v| -v);
        }
        if hx.iter().map(|x| x.abs()).sum::<f32>() < 0.05 {
            continue;
        }

        let mut tmp = [0.; N];
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use core::arch::wasm32::*;
            let hx0 = f32x4_splat(hx[0]);
            let hx1 = f32x4_splat(hx[1]);
            let hx2 = f32x4_splat(hx[2]);
            let hx3 = f32x4_splat(hx[3]);
            for j in 0..SIDE {
                let bptr = buf.as_ptr().add(j * SIDE);
                let tptr = tmp.as_mut_ptr().add(j * SIDE);
                for blk in 0..8 {
                    let idx = 3 + blk * 4;
                    let c0 = v128_load(bptr.add(idx) as *const v128);
                    let l1 = v128_load(bptr.add(idx - 1) as *const v128);
                    let r1 = v128_load(bptr.add(idx + 1) as *const v128);
                    let l2 = v128_load(bptr.add(idx - 2) as *const v128);
                    let r2 = v128_load(bptr.add(idx + 2) as *const v128);
                    let l3 = v128_load(bptr.add(idx - 3) as *const v128);
                    let r3 = v128_load(bptr.add(idx + 3) as *const v128);
                    let acc = f32x4_add(
                        f32x4_add(f32x4_mul(c0, hx0), f32x4_mul(f32x4_add(l1, r1), hx1)),
                        f32x4_add(f32x4_mul(f32x4_add(l2, r2), hx2), f32x4_mul(f32x4_add(l3, r3), hx3)),
                    );
                    v128_store(tptr.add(idx) as *mut v128, acc);
                }
            }
            let hy0 = f32x4_splat(sign * hy[0]);
            let hy1 = f32x4_splat(sign * hy[1]);
            let hy2 = f32x4_splat(sign * hy[2]);
            let hy3 = f32x4_splat(sign * hy[3]);
            for j in 3..SIDE - 3 {
                let tptr = tmp.as_ptr().add(j * SIDE);
                let optr = out.as_mut_ptr().add(j * SIDE);
                for blk in 0..8 {
                    let idx = 3 + blk * 4;
                    let c0 = v128_load(tptr.add(idx) as *const v128);
                    let u1 = v128_load(tptr.add(idx - SIDE) as *const v128);
                    let d1 = v128_load(tptr.add(idx + SIDE) as *const v128);
                    let u2 = v128_load(tptr.add(idx - 2 * SIDE) as *const v128);
                    let d2 = v128_load(tptr.add(idx + 2 * SIDE) as *const v128);
                    let u3 = v128_load(tptr.add(idx - 3 * SIDE) as *const v128);
                    let d3 = v128_load(tptr.add(idx + 3 * SIDE) as *const v128);
                    let prev = v128_load(optr.add(idx) as *const v128);
                    let acc = f32x4_add(
                        f32x4_add(f32x4_mul(c0, hy0), f32x4_mul(f32x4_add(u1, d1), hy1)),
                        f32x4_add(f32x4_mul(f32x4_add(u2, d2), hy2), f32x4_mul(f32x4_add(u3, d3), hy3)),
                    );
                    v128_store(optr.add(idx) as *mut v128, f32x4_add(prev, acc));
                }
            }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            for j in 0..SIDE {
                for i in 3..SIDE - 3 {
                    let k = j * SIDE + i;
                    tmp[k] = buf[k] * hx[0]
                        + (buf[k - 1] + buf[k + 1]) * hx[1]
                        + (buf[k - 2] + buf[k + 2]) * hx[2]
                        + (buf[k - 3] + buf[k + 3]) * hx[3];
                }
            }
            for j in 3..SIDE - 3 {
                for i in 3..SIDE - 3 {
                    let k = j * SIDE + i;
                    out[k] += sign
                        * (tmp[k] * hy[0]
                            + (tmp[k - SIDE] + tmp[k + SIDE]) * hy[1]
                            + (tmp[k - 2 * SIDE] + tmp[k + 2 * SIDE]) * hy[2]
                            + (tmp[k - 3 * SIDE] + tmp[k + 3 * SIDE]) * hy[3]);
                }
            }
        }
    }
}

fn psf(v: &[f32]) -> (f32, f32) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let mut vxx = f32x4_splat(0.0);
        let mut vxy = f32x4_splat(0.0);
        let mut vyy = f32x4_splat(0.0);
        let mut sxx = 0.0f32;
        let mut sxy = 0.0f32;
        let mut syy = 0.0f32;
        let ptr = v.as_ptr();
        for j in 4..34 {
            let row = ptr.add(j * SIDE);
            let dn = row.add(SIDE);
            for blk in 0..7 {
                let i = 4 + blk * 4;
                let c = v128_load(row.add(i) as *const v128);
                let r = v128_load(row.add(i + 1) as *const v128);
                let d = v128_load(dn.add(i) as *const v128);
                vxx = f32x4_add(vxx, f32x4_mul(c, c));
                vxy = f32x4_add(vxy, f32x4_mul(c, r));
                vyy = f32x4_add(vyy, f32x4_mul(c, d));
            }
            for i in 32..34 {
                let x = *row.add(i);
                sxx += x * x;
                sxy += x * *row.add(i + 1);
                syy += x * *dn.add(i);
            }
        }
        let sum4 = |q: v128| {
            f32x4_extract_lane::<0>(q)
                + f32x4_extract_lane::<1>(q)
                + f32x4_extract_lane::<2>(q)
                + f32x4_extract_lane::<3>(q)
        };
        let xx = sxx + sum4(vxx);
        let xy = sxy + sum4(vxy);
        let yy = syy + sum4(vyy);
        (
            (xy / xx.max(1.) + 0.045).clamp(0., 0.99),
            (yy / xx.max(1.) + 0.045).clamp(0., 0.99),
        )
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let (mut xx, mut xy, mut yy) = (0., 0., 0.);
        for j in 4..34 {
            for i in 4..34 {
                let k = j * SIDE + i;
                let x = v[k];
                xx += x * x;
                xy += x * v[k + 1];
                yy += x * v[k + SIDE];
            }
        }
        (
            (xy / xx.max(1.) + 0.045).clamp(0., 0.99),
            (yy / xx.max(1.) + 0.045).clamp(0., 0.99),
        )
    }
}

fn weights(obs: &[&Sample], target: usize) -> ([f32; 3], f32) {
    let n = obs.len();
    let mut m = [[0.; 4]; 3];
    for i in 0..n {
        for j in 0..n {
            m[i][j] = obs[i]
                .phase
                .iter()
                .zip(obs[j].phase)
                .map(|(a, b)| a * b)
                .sum::<f32>()
                + if i == j { 0.015 } else { 0. };
        }
        m[i][n] = obs[i].phase[target];
    }
    for i in 0..n {
        let d = m[i][i];
        for k in i..=n {
            m[i][k] /= d;
        }
        for j in 0..n {
            if j != i {
                let a = m[j][i];
                for k in i..=n {
                    m[j][k] -= a * m[i][k];
                }
            }
        }
    }
    let mut out = [0.; 3];
    let mut quality = 0.;
    for i in 0..n {
        out[i] = m[i][n];
        quality += out[i] * obs[i].phase[target];
    }
    (out, quality)
}

fn refine_bits(
    v: &[f32; N],
    bits: [u32; 32],
    tile: usize,
    header: crate::descriptor::Descriptor,
) -> Option<[u8; PACKET]> {
    let mut lut = [0.; 2];
    let mut count = [0f32; 2];
    let mut soft = [0.; 1024];
    for j in 0..32 {
        for i in 0..32 {
            let k = (bits[j] >> i & 1) as usize;
            let x = v[(j + 3) * SIDE + i + 3];
            lut[k] += x;
            count[k] += 1.;
            soft[32 * j + i] = x;
        }
    }
    for k in 0..2 {
        lut[k] /= count[k].max(1f32);
    }
    for j in 0..32 {
        for i in 0..32 {
            let k = (bits[j] >> i & 1) as usize;
            soft[j * 32 + i] = (lut[k] - soft[j * 32 + i]) * 0.21;
        }
    }
    crate::ldpc::decode(&soft, tile, header)
}

#[derive(Clone, Copy)]
pub struct ConfirmedLogical {
    pub row: f64,
    pub epoch: u32,
    pub purity: f32,
}

pub struct Receiver {
    reader: crate::descriptor::Reader,
    pub descriptor: Option<crate::descriptor::Descriptor>,
    pub session: Option<u32>,
    previous_session: Option<(u32, f64)>,
    pub warp: Option<Warp>,
    pub hits: usize,
    pub tiles: usize,
    pub invalid: usize,
    pub attempted: usize,
    pub color: crate::chroma::ColorRx,
    hist: Vec<Vec<Option<Sample>>>,
    recycled: Vec<Vec<f32>>,
    quiet: usize,
    no_header_streak: u8,
    sequence: usize,
    seen: Vec<[f64; 4]>,
    pub layers: [Sink; 2],
    pub last_time: f64,
    pub confirmed_logical: Vec<ConfirmedLogical>,
}
impl Receiver {
    pub fn new() -> Self {
        let mut layers = [Sink::new(), Sink::new()];
        layers[0].set_defer_bridges(true);
        layers[1].set_defer_bridges(true);
        Self {
            reader: Default::default(),
            descriptor: None,
            session: None,
            previous_session: None,
            warp: None,
            hits: 0,
            tiles: 0,
            invalid: 0,
            attempted: 0,
            color: Default::default(),
            hist: vec![],
            recycled: vec![],
            quiet: 0,
            no_header_streak: 0,
            sequence: 0,
            seen: vec![],
            layers,
            last_time: -1.,
            confirmed_logical: Vec::with_capacity(160),
        }
    }
    pub fn accept(&mut self, p: &[u8; PACKET]) -> bool {
        let word = |i| u32::from_le_bytes(p[i..i + 4].try_into().unwrap());
        let tag = word(0);
        let len = word(4) as usize;
        let session = word(8);
        if !crate::fountain::valid_tag(tag, len) {
            return false;
        }
        if self.session != Some(session) {
            if self.previous_session.is_some_and(|(id, t)| {
                id == session && self.last_time >= t && self.last_time - t < 250_000.
            }) {
                return false;
            }
            self.previous_session = self.session.map(|old| (old, self.last_time));
            self.session = Some(session);
            self.layers = [Sink::new(), Sink::new()];
            self.layers[0].set_defer_bridges(true);
            self.layers[1].set_defer_bridges(true);
        }
        self.layers[(tag >> 31) as usize].insert(tag, len, session, &p[12..12 + BODY])
    }
    pub fn push_color(&mut self, uv: crate::chroma::UV) {
        let Some(w) = self.warp.as_ref() else { return };
        let packets = self.color.push(
            w,
            &uv,
            self.last_time,
            &self.layers,
            &self.confirmed_logical,
        );
        for p in packets {
            if self.accept(&p) {
                self.tiles += 1;
            }
        }
        self.layers[0].flush_bridges();
        self.layers[1].flush_bridges();
    }
    pub fn push(&mut self, im: Plane, time: f64) {
        self.confirmed_logical.clear();

        if self.session.is_none() && self.hits < 33 {
            self.warp = None;
        }
        self.tiles = 0;
        self.color.attempted = 0;
        self.hits = 0;
        self.invalid = 0;
        self.attempted = 0;
        let pose = locate(&im, self.warp.as_ref());
        let Some((mut w, hits)) = pose else {
            self.hist.clear();
            self.warp = None;
            self.quiet = 0;
            self.no_header_streak = 0;
            return;
        };

        let layout_changed = self
            .warp
            .as_ref()
            .is_some_and(|p| p.layout.nx != w.layout.nx);
        let fresh_quad = hits > 30;
        let reset_hist = time - self.last_time > 24000.
            || time <= self.last_time
            || layout_changed;
        if reset_hist {
            self.hist.clear();
        }
        self.last_time = time;
        self.hits = hits;
        let mut header = self.reader.read(&im, &w);
        if header.is_none()
            && (self.descriptor.is_none()
                || self.warp.is_none()
                || layout_changed
                || fresh_quad
                || self.no_header_streak >= 3)
        {
            for angle in [2, 1, 3] {
                let Some(rotated) = w.rotated(angle) else {
                    continue;
                };
                let mut reader = crate::descriptor::Reader::default();
                if let Some(h) = reader.read(&im, &rotated) {
                    w = rotated;
                    header = Some(h);
                    self.reader = reader;
                    break;
                }
            }
        }
        if let Some(h) = header {
            self.descriptor = Some(h);
            self.no_header_streak = 0;
        } else {
            self.no_header_streak = self.no_header_streak.saturating_add(1);
            if self.no_header_streak >= 10 && self.descriptor.is_some() && self.quiet >= 6 {
                self.hist.clear();
                self.warp = None;
                self.no_header_streak = 0;
                return;
            }
        }
        let Some(header) = self.descriptor else {
            self.warp = Some(w);
            return;
        };
        w.layout.dense = header.dense && w.layout.nx == 16;
        if self.color.descriptor.session != header.session
            || self.color.descriptor.dense != header.dense
        {
            self.color = Default::default();
            self.seen.clear();
            self.hist.clear();
            self.quiet = 0;
            self.no_header_streak = 0;
        }
        self.color.descriptor = header;
        if self.session == Some(header.session)
            && (header.lengths[0] <= 4 || self.layers[0].done)
            && (header.lengths[1] <= 4 || self.layers[1].done)
        {
            self.warp = Some(w);
            return;
        }
        self.sequence = self.sequence.wrapping_add(1);
        let nt = w.layout.nx * w.layout.ny;
        // `warp` can be gone before a session starts, so compare the stored frames too.
        if self.hist.last().is_some_and(|frame| frame.len() != nt) {
            self.hist.clear();
        }
        if self.seen.len() != nt {
            self.seen = vec![[-1e9; 4]; nt];
            self.quiet = 0;
        }
        let envelope = crate::envelope::Envelope::measure(&im, &w);
        let curve = Curve::measure(&im, &w);
        let mut epochs = [[None; 8]; 32];
        let mut group_epochs: [[Option<u32>; 8]; 2] = [[None; 8]; 2];
        let sparse = self.quiet >= 4;
        let mut useful = 0;
        let macro_cell = w.layout.coarse();
        let scan_len = (if im.w < im.h { im.w } else { im.h }).max(1);

        if !macro_cell {
            // Wide Mode: Two-Phase Canary-First Top-Down Pull!
            let mut rails_vec = Vec::with_capacity(nt);
            let mut order = Vec::with_capacity(nt);
            let mut seen_all_dup = true;
            for ty in 0..w.layout.ny {
                for tx in 0..w.layout.nx {
                    let tile = ty * w.layout.nx + tx;
                    let rail = curve.sample(&w, tx, ty);
                    rails_vec.push(rail);
                    let (best_p, &best_w) = rail
                        .phase
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .unwrap();
                    let age = time - self.seen[tile][best_p];
                    if !(best_w > 0.94 && (0.0..26000.).contains(&age) && !(w.layout.dense && tile % 2 != 0)) {
                        seen_all_dup = false;
                    }
                    order.push((tile, best_w));
                }
            }
            // Fast VSync exact-duplicate exit: every tile's dominant pure phase was already decoded <26ms ago!
            // Preserve self.hist untouched so temporal equalizer never loses the prior distinct phase!
            if seen_all_dup && !sparse {
                self.warp = Some(w);
                return;
            }

            // Pick up to 1 high-purity canary per (group, clock) to lock frame_epochs BEFORE sampling the rest!
            let mut frame: Vec<Option<Sample>> = (0..nt).map(|_| None).collect();
            let mut processed = vec![false; nt];
            let mut canary_picked = [[false; 8]; 2];
            // Sort candidate canaries by highest phase purity
            let mut sorted_by_purity = order.clone();
            sorted_by_purity.sort_by(|a, b| b.1.total_cmp(&a.1));
            let mut run_list = Vec::with_capacity(nt);
            for &(tile, best_w) in &sorted_by_purity {
                if best_w < 0.86 {
                    break;
                }
                let tx = tile % w.layout.nx;
                let group = usize::from(w.layout.nx == 16 && tx % 2 == 0);
                let rail = rails_vec[tile];
                let best_p = rail
                    .phase
                    .iter()
                    .enumerate()
                    .max_by(|a, b| a.1.total_cmp(b.1))
                    .unwrap()
                    .0;
                let clock = best_p + 4 * rail.upper as usize;
                if !canary_picked[group][clock] && !(0.0..26000.).contains(&(time - self.seen[tile][best_p])) {
                    canary_picked[group][clock] = true;
                    processed[tile] = true;
                    run_list.push(tile);
                }
            }
            // Append remaining tiles in natural scan order
            for tile in 0..nt {
                if !processed[tile] {
                    run_list.push(tile);
                }
            }

            let top_purity = sorted_by_purity.first().map_or(0.0, |x| x.1);
            let mut probed_ldpc = 0usize;
            let mut blur_tiles = 0usize;
            let mut probed_rows = 0u32;
            let mut shake_aborted = false;

            for tile in run_list {
                if sparse && (tile + self.sequence / 3) % 8 != 0 {
                    continue;
                }
                if !sparse
                    && self.hist.len() >= 2
                    && top_purity > 0.88
                    && probed_ldpc >= 20
                    && blur_tiles >= 16
                    && probed_rows.count_ones() >= 3
                    && self.tiles == 0
                {
                    shake_aborted = true;
                    break;
                }
                let tx = tile % w.layout.nx;
                let ty = tile / w.layout.nx;
                let rail = rails_vec[tile];
                let group = usize::from(w.layout.nx == 16 && tx % 2 == 0);
                let band = (rail.row.max(0.) as usize * 16 / scan_len).min(15) * 2 + group;

                // Check if this tile can be skipped BEFORE pixel sampling `samples()`!
                let (dom_p, &dom_w) = rail
                    .phase
                    .iter()
                    .enumerate()
                    .max_by(|a, b| a.1.total_cmp(b.1))
                    .unwrap();
                let dom_clock = dom_p + 4 * rail.upper as usize;
                let known_epoch = group_epochs[group][dom_clock].or(epochs[band][dom_clock]);

                let mut skip_decode_only = false;
                if dom_w > 0.88 {
                    if let Some(ep) = known_epoch {
                        let has_detail = (!w.layout.dense && tx == 7) || (w.layout.dense && tile % 2 != 0);
                        let logical_ep = if w.layout.dense && group == 1 { ep / 2 } else { ep };
                        let curr_base_known = slot_known(&self.layers, header, w.layout, ep, tile, 0);
                        let curr_det_known = !has_detail
                            || slot_known(&self.layers, header, w.layout, logical_ep, tile, 1);
                        if curr_base_known && curr_det_known {
                            // Also check next refresh (ep + 1): if next refresh is ALSO already in Sink,
                            // we don't even need `samples()` in `self.hist` for future transition cancellation!
                            let next_ep = ep + 1;
                            let next_log = if w.layout.dense && group == 1 { next_ep / 2 } else { next_ep };
                            let next_base_known =
                                slot_known(&self.layers, header, w.layout, next_ep, tile, 0);
                            let next_det_known = !has_detail
                                || slot_known(&self.layers, header, w.layout, next_log, tile, 1);
                            if next_base_known && next_det_known {
                                // Complete X=0 skip: zero pixel gather, zero PSF, zero inverse filter, zero LDPC!
                                continue;
                            } else {
                                skip_decode_only = true;
                            }
                        }
                    }
                }

                let mut s = samples(
                    &im,
                    &w,
                    tx,
                    ty,
                    &envelope,
                    rail,
                    self.recycled.pop().unwrap_or_default(),
                );
                if skip_decode_only {
                    frame[tile] = Some(s);
                    continue;
                }

                let mut observations = [&s; 3];
                let mut n = 1;
                for old in self.hist.iter().rev() {
                    if let Some(o) = &old[tile] {
                        observations[n] = o;
                        n += 1;
                    } else {
                        break;
                    }
                }
                let all = &observations[..n];
                let pure = s.phase.iter().position(|&x| x > 0.993);
                let mut candidates: Vec<_> = if let Some(p) = pure {
                    vec![(p, [1., 0., 0.], 1.)]
                } else {
                    (0..4)
                        .map(|phase| {
                            let (m, q) = weights(all, phase);
                            (phase, m, q)
                        })
                        .filter(|(_, m, q)| *q > 0.48 && m[0].abs() > 0.13)
                        .collect()
                };
                candidates.sort_by(|a, b| b.2.total_cmp(&a.2));

                let mut detail = None;
                let mut psf_cached: Option<(f32, f32)> = None;
                let mut get_psf = |v: &[f32]| -> (f32, f32) {
                    *psf_cached.get_or_insert_with(|| psf(v))
                };

                if w.layout.dense
                    && tile % 2 != 0
                    && n >= 2
                    && (0..4).any(|p| s.phase[p] > 0.72 && all[1].phase[p] > 0.72)
                {
                    let (ax, ay) = get_psf(&s.v);
                    let mut diff = [0.; N];
                    for (i, v) in diff.iter_mut().enumerate() {
                        *v = s.v[i] - all[1].v[i];
                    }
                    let mut restored = [0.; N];
                    inverse_filter(&diff, &mut restored, ax, ay);
                    self.attempted += 1024;
                    detail =
                        crate::spectrum::slice(&restored, 0.24, tile, header, &mut self.invalid);
                }

                let mut accepted: Option<([u8; PACKET], usize, [u32; 32])> = None;
                for (phase, m, _) in candidates.into_iter().take(2) {
                    let age = time - self.seen[tile][phase];
                    if (0.0..26000.).contains(&age) {
                        continue;
                    }
                    let clock = phase + 4 * rail.upper as usize;
                    let ep_opt = group_epochs[group][clock].or(epochs[band][clock]);
                    let prediction = ep_opt.filter(|_| s.phase[phase] > 0.85).map(|ep| {
                        let (lyr, ord) = predict_slot(header, w.layout, ep, tile, 0);
                        (lyr, ord)
                    });
                    if let Some((lyr, ord)) = prediction {
                        if self.layers[lyr].should_skip(ord, header.lengths[lyr], header.session) {
                            // If tx==7 in non-dense mode, check detail lane too before skipping base!
                            let need_tx7_detail = !w.layout.dense
                                && tx == 7
                                && detail.is_none()
                                && !slot_known(&self.layers, header, w.layout, ep_opt.unwrap(), tile, 1);
                            if !need_tx7_detail {
                                continue;
                            }
                        }
                    }
                    let (ax, ay) = get_psf(&s.v);
                    probed_ldpc += 1;
                    if ax.max(ay) > 0.78 {
                        blur_tiles += 1;
                    }
                    probed_rows |= 1u32 << (ty.min(31));
                    let mut mixed = [0.; N];
                    let signal = if pure.is_some() {
                        s.v.as_slice()
                    } else {
                        for (obs, weight) in all.iter().zip(m) {
                            for (v, x) in mixed.iter_mut().zip(&obs.v) {
                                *v += x * weight;
                            }
                        }
                        &mixed[..]
                    };
                    let mut restored = [0.; N];
                    inverse_filter(signal, &mut restored, ax, ay);
                    self.attempted += 1024;
                    let packed_pred = prediction.map(|(lyr, ord)| ((lyr as u32) << 31) | ord);
                    if let Some((p, code_words)) = crate::spectrum::pinned_with_code(
                        &restored,
                        0.085,
                        tile,
                        header,
                        &mut self.invalid,
                        packed_pred,
                    ) {
                        if s.phase[phase] > 0.85 {
                            if let Some(ep) = verify_epoch_from_packet(&p, header, w.layout, tile, clock) {
                                epochs[band][clock] = Some(ep);
                                group_epochs[group][clock] = Some(ep);
                                let logical = if w.layout.dense && group == 1 { ep / 2 } else { ep };
                                self.confirmed_logical.push(ConfirmedLogical {
                                    row: rail.row,
                                    epoch: logical,
                                    purity: s.phase[phase],
                                });
                            }
                        }
                        if !w.layout.dense && tx == 7 && detail.is_none() {
                            let run_det = group_epochs[group][clock].map_or(true, |ep| {
                                !slot_known(&self.layers, header, w.layout, ep, tile, 1)
                            });
                            if run_det {
                                detail = refine_bits(&restored, code_words, tile, header);
                            }
                        }
                        accepted = Some((p, phase, code_words));
                        break;
                    }
                }

                if accepted.is_none() && !w.layout.dense && n >= 2 {
                    if let Some((prior, bits)) = all[1].decoded {
                        let phase = (prior + 1) % 4;
                        if s.phase[phase] > 0.23 && s.phase[prior] > 0.065 {
                            let (ax, ay) = get_psf(&s.v);
                            let mut z = [0.; N];
                            inverse_filter(&s.v, &mut z, ax, ay);
                            for row in 0..4 {
                                let mut a = 0.;
                                for j in row * 8..row * 8 + 8 {
                                    for i in 0..32 {
                                        a += z[(j + 3) * SIDE + i + 3]
                                            * if bits[j] >> i & 1 == 0 { 1. } else { -1. };
                                    }
                                }
                                a = (a / 256.).max(0.);
                                for j in row * 8..row * 8 + 8 {
                                    for i in 0..32 {
                                        z[(j + 3) * SIDE + i + 3] -=
                                            if bits[j] >> i & 1 == 0 { a } else { -a };
                                    }
                                }
                            }
                            self.attempted += 1024;
                            if let Some((p, cw)) = crate::spectrum::pinned_with_code(
                                &z,
                                0.085 / s.phase[phase].max(0.4),
                                tile,
                                header,
                                &mut self.invalid,
                                None,
                            ) {
                                accepted = Some((p, phase, cw));
                            }
                        }
                    }
                }
                if let Some((p, phase, cw)) = accepted {
                    if !w.layout.dense {
                        s.decoded = Some((phase, cw));
                    }
                    if self.accept(&p) {
                        self.tiles += 1;
                        self.seen[tile][phase] = time;
                        useful += 1;
                    }
                }
                if let Some(p) = detail {
                    if self.accept(&p) {
                        self.tiles += 1;
                        useful += 1;
                    }
                }
                frame[tile] = Some(s);
            }

            if shake_aborted {
                self.quiet = self.quiet.saturating_add(1);
                self.recycled
                    .extend(frame.into_iter().flatten().map(|s| s.v));
                self.warp = Some(w);
                return;
            }

            // Broadcast confirmed group_epochs[0] (and group_epochs[1]/2) across ALL tile rows so UV has full 12-band coverage!
            for ty in 0..w.layout.ny {
                for tx in [1usize, 8, 14, 0] {
                    if tx >= w.layout.nx {
                        continue;
                    }
                    let tile = ty * w.layout.nx + tx;
                    let rail = rails_vec[tile];
                    let grp = usize::from(w.layout.nx == 16 && tx % 2 == 0);
                    let (dp, &dw) = rail
                        .phase
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .unwrap();
                    if dw > 0.88 {
                        let clk = dp + 4 * rail.upper as usize;
                        if let Some(ep) = group_epochs[grp][clk] {
                            let logical = if w.layout.dense && grp == 1 { ep / 2 } else { ep };
                            self.confirmed_logical.push(ConfirmedLogical {
                                row: rail.row,
                                epoch: logical,
                                purity: dw,
                            });
                        }
                    }
                }
            }

            if !sparse && w.layout.nx == 16 {
                for index in 0..13 {
                    // Check strip epoch via group 0 (60Hz logical clock) at the strip's scan row!
                    let (sx0, sy0) = strip_origin(index, 16);
                    let strip_ty = ((sy0.saturating_sub(BORDER)) / TILE).min(w.layout.ny - 1);
                    let rail = rails_vec[strip_ty * w.layout.nx + 1]; // odd column -> group 0 (logical clock)
                    let (dom_p, &dom_w) = rail
                        .phase
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .unwrap();
                    if dom_w > 0.88 {
                        let clock = dom_p + 4 * rail.upper as usize;
                        if let Some(ep) = group_epochs[0][clock] {
                            if slot_known(&self.layers, header, w.layout, ep, 16 * 4 + 2 * index, 1) {
                                continue;
                            }
                        }
                    }
                    let _ = sx0;
                    let mut soft = [0.; 1024];
                    for k in 0..32 {
                        let (x, y) = strip_origin(index, k);
                        let (x, y) = ((x + 1) as f64, y as f64);
                        let mut line = [0f32; 32];
                        im.line(w.get(x, y + 0.5), w.get(x, y + 31.5), &mut line);
                        let avg = line.iter().sum::<f32>() / 32.;
                        for j in 0usize..32 {
                            let edge =
                                2. * line[j] - line[j.saturating_sub(1)] - line[(j + 1).min(31)];
                            soft[j * 32 + k] = (line[j] - avg + 0.55 * edge) * 0.075;
                        }
                    }
                    self.attempted += 1024;
                    if let Some(p) = crate::ldpc::decode(&soft, 256 + index, header) {
                        if self.accept(&p) {
                            self.tiles += 1;
                        }
                    }
                }
            }

            if useful > 0 {
                self.quiet = 0;
            } else {
                self.quiet = self.quiet.saturating_add(1);
            }
            if self.hist.len() == 2 {
                self.recycled
                    .extend(self.hist.remove(0).into_iter().flatten().map(|s| s.v));
            }
            self.hist.push(frame);
            self.warp = Some(w);
            self.layers[0].flush_bridges();
            self.layers[1].flush_bridges();
            return;
        }

        // Standard (Square) macro-cell path
        let mut frame = Vec::with_capacity(nt);
        for ty in 0..w.layout.ny {
            for tx in 0..w.layout.nx {
                let tile = ty * w.layout.nx + tx;
                let rail = curve.sample(&w, tx, ty);
                let band = (rail.row.max(0.) as usize * 16 / scan_len).min(15) * 2;
                let mut s = samples(
                    &im,
                    &w,
                    tx,
                    ty,
                    &envelope,
                    rail,
                    self.recycled.pop().unwrap_or_default(),
                );
                if tx < 2 && ty < 4 {
                    s.phase = [0.; 4];
                    for k in 0..4 {
                        let epoch = k + 4 * (rail.upper as usize);
                        s.phase[((epoch + (ty / 2 & 1)) / 2) % 4] += rail.phase[k];
                    }
                }
                frame.push(Some(s));
                if tx % 2 == 1 && ty % 2 == 1 {
                    let anchor = tile - 1 - w.layout.nx;
                    let group = [anchor, anchor + 1, tile - 1, tile];
                    let mut phases = [0.; 4];
                    for t in group {
                        let part = frame[t].as_ref().unwrap();
                        for k in 0..4 {
                            phases[k] += part.phase[k];
                        }
                    }
                    let phase = (0..4)
                        .filter(|&p| time - self.seen[anchor][p] >= 26000.)
                        .max_by(|a, b| phases[*a].total_cmp(&phases[*b]))
                        .unwrap_or(0);
                    if phases[phase] < 0.60 || time - self.seen[anchor][phase] < 26000. {
                        continue;
                    }
                    let held = tx == 1 && ty < 4;
                    let clock = phase + 4 * rail.upper as usize;
                    let prediction = epochs[band][clock]
                        .filter(|_| !held && phases[phase] > 3.4 && header.lengths[0] == 4)
                        .map(|epoch: u32| {
                            (epoch as usize * nt * 2 + (anchor + epoch as usize * 37) % nt) as u32
                        });
                    if let Some(ord) = prediction {
                        if [
                            ord,
                            ord + nt as u32,
                            ord / nt as u32 * nt as u32 + nt as u32 + (ord + 1) % nt as u32,
                        ]
                        .into_iter()
                        .all(|n| self.layers[1].contains(n, header.lengths[1], header.session))
                        {
                            continue;
                        }
                    }
                    let mut coarse = [0.; N];
                    let mut fields = [[0.; N]; 4];
                    for (q, t) in group.into_iter().enumerate() {
                        let part = frame[t].as_ref().unwrap();
                        let mut obs = [part; 3];
                        let mut count = 1;
                        for old in self.hist.iter().rev() {
                            let Some(v) = &old[t] else { break };
                            obs[count] = v;
                            count += 1;
                        }
                        let (m, _) = weights(&obs[..count], phase);
                        let field = &mut fields[q];
                        for (sample, weight) in obs[..count].iter().zip(m) {
                            if weight.abs() < 0.01 {
                                continue;
                            }
                            for (d, x) in field.iter_mut().zip(&sample.v) {
                                *d += weight * x;
                            }
                        }
                        for j in 0..16 {
                            for i in 0..16 {
                                let k = (3 + 2 * j) * SIDE + 3 + 2 * i;
                                let d = (3 + j + 16 * (q / 2)) * SIDE + 3 + i + 16 * (q % 2);
                                coarse[d] = (field[k]
                                    + field[k + 1]
                                    + field[k + SIDE]
                                    + field[k + SIDE + 1])
                                    * 0.25;
                            }
                        }
                    }
                    let mut restored = [0.; N];
                    let erase_finder = |v: &mut [f32], stride: usize, margin: usize| {
                        if (tx == 1 || tx + 1 == w.layout.nx)
                            && (ty == 1 || ty + 1 == w.layout.ny)
                        {
                            let x = margin + if tx == 1 { 0 } else { 26 };
                            let y = margin + if ty == 1 { 0 } else { 26 };
                            for j in y..y + 6 {
                                v[j * stride + x..j * stride + x + 6].fill(0.);
                            }
                        }
                    };
                    let (a, b) = psf(&coarse);
                    inverse_filter(&coarse, &mut restored, a.min(0.58), b.min(0.58));
                    self.attempted += 1024;
                    erase_finder(&mut restored, SIDE, 3);
                    let packed_pred = prediction.map(|ord| (1u32 << 31) | ord);
                    let mut decoded = crate::spectrum::pinned_with_code(
                        &restored,
                        0.15,
                        anchor,
                        header,
                        &mut self.invalid,
                        packed_pred,
                    );
                    if decoded.is_none() && !held && phases[phase] < 3.85 {
                        if let Some((prev, bits)) = self
                            .hist
                            .last()
                            .and_then(|h| h[anchor].as_ref())
                            .and_then(|s| s.decoded)
                        {
                            if (prev + 1) % 4 == phase {
                                let mut raw = [0.; N];
                                for (q, t) in group.into_iter().enumerate() {
                                    let v = &frame[t].as_ref().unwrap().v;
                                    for j in 0..16 {
                                        for i in 0..16 {
                                            let k = (3 + j * 2) * SIDE + 3 + i * 2;
                                            let d = (3 + j + 16 * (q / 2)) * SIDE
                                                + 3
                                                + i
                                                + 16 * (q % 2);
                                            raw[d] = (v[k]
                                                + v[k + 1]
                                                + v[k + SIDE]
                                                + v[k + SIDE + 1])
                                                * 0.25;
                                        }
                                    }
                                }
                                let (x, y) = psf(&raw);
                                inverse_filter(&raw, &mut restored, x.min(0.58), y.min(0.58));
                                for q in 0..4 {
                                    let mut cross = 0.;
                                    let rows = 16 * (q / 2)..16 * (q / 2) + 16;
                                    let cols = 16 * (q % 2)..16 * (q % 2) + 16;
                                    for j in rows.clone() {
                                        for i in cols.clone() {
                                            cross += restored[(3 + j) * SIDE + 3 + i]
                                                * if bits[j] >> i & 1 == 0 { 1. } else { -1. };
                                        }
                                    }
                                    let a = (cross / 256.).max(0.);
                                    for j in rows {
                                        for i in cols.clone() {
                                            restored[(3 + j) * SIDE + 3 + i] -=
                                                if bits[j] >> i & 1 == 0 { a } else { -a };
                                        }
                                    }
                                }
                                self.attempted += 1024;
                                erase_finder(&mut restored, SIDE, 3);
                                decoded = crate::spectrum::pinned_with_code(
                                    &restored,
                                    0.60 / phases[phase].max(1.5),
                                    anchor,
                                    header,
                                    &mut self.invalid,
                                    None,
                                );
                            }
                        }
                    }
                    if let Some((p, words)) = decoded {
                        if !held && phases[phase] > 3.4 && header.lengths[0] == 4 {
                            let ord = (u32::from_le_bytes(p[..4].try_into().unwrap())
                                & crate::fountain::ORD_MASK)
                                as usize;
                            let epoch = ord / (nt * 2);
                            if epoch % 8 == clock
                                && ord % (nt * 2) == (anchor + epoch * 37) % nt
                            {
                                epochs[band][clock] = Some(epoch as u32);
                            }
                        }
                        if self.accept(&p) {
                            self.tiles += 1;
                            useful += 1;
                            self.seen[anchor][phase] = time;
                            frame[anchor].as_mut().unwrap().decoded = Some((phase, words));
                            let mut axes = [[0.; 1024]; 2];
                            for (q, field) in fields.iter().enumerate() {
                                let mut v = [0.; N];
                                inverse_filter(field, &mut v, 0.37, 0.37);
                                for j in 0..16 {
                                    for i in 0..16 {
                                        let k = (3 + 2 * j) * SIDE + 3 + 2 * i;
                                        let d = (j + 16 * (q / 2)) * 32 + i + 16 * (q % 2);
                                        axes[0][d] =
                                            v[k + 1] + v[k + SIDE + 1] - v[k] - v[k + SIDE];
                                        axes[1][d] =
                                            v[k + SIDE] + v[k + SIDE + 1] - v[k] - v[k + 1];
                                    }
                                }
                            }
                            for (axis, mut soft) in axes.into_iter().enumerate() {
                                let stride = if axis == 0 { 1 } else { 32 };
                                let sign = |i: usize| {
                                    if words[i / 32] >> (i % 32) & 1 == 0 {
                                        1.
                                    } else {
                                        -1.
                                    }
                                };
                                for shift in [0isize, stride, -stride] {
                                    let mut cross = 0.;
                                    for (i, x) in soft.iter().enumerate() {
                                        let j = i.wrapping_add_signed(shift);
                                        if j < 1024 {
                                            cross += x * sign(j);
                                        }
                                    }
                                    for (i, x) in soft.iter_mut().enumerate() {
                                        let j = i.wrapping_add_signed(shift);
                                        if j < 1024 {
                                            *x -= cross / 1024. * sign(j);
                                        }
                                    }
                                }
                                for (i, x) in soft.iter_mut().enumerate() {
                                    *x *= if words[i / 32] >> (i % 32) & 1 == 0 {
                                        0.060
                                    } else {
                                        -0.060
                                    };
                                }
                                self.attempted += 1024;
                                erase_finder(&mut soft, 32, 0);
                                if let Some(p) = crate::ldpc::decode(&soft, anchor, header) {
                                    if self.accept(&p) {
                                        self.tiles += 1;
                                        useful += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if useful > 0 {
            self.quiet = 0;
        } else {
            self.quiet = self.quiet.saturating_add(1);
        }
        if self.hist.len() == 2 {
            self.recycled
                .extend(self.hist.remove(0).into_iter().flatten().map(|s| s.v));
        }
        self.hist.push(frame);
        self.warp = Some(w);
        self.layers[0].flush_bridges();
        self.layers[1].flush_bridges();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Aiming can misread one wide frame as square. The next correct frame then
    // meets a history of 100 tiles instead of 144.
    #[test]
    fn layout_change_before_a_session_drops_the_old_history() {
        let data: Vec<u8> = (0..60_000u32).map(|i| mix(i) as u8).collect();
        let mut enc = crate::encoder::Encoder::new(&[], &data, true, 7);
        let (sw, sh) = crate::encoder::dims(true);
        let mut rgba = vec![0; sw * sh * 4];
        enc.draw(&mut rgba);
        let (w, h) = (1920, 1200);
        let mut luma = vec![235; w * h];
        for y in 0..sh {
            for x in 0..sw {
                let p = &rgba[(y * sw + x) * 4..][..3];
                luma[(y + (h - sh) / 2) * w + x + (w - sw) / 2] =
                    ((77 * p[0] as u32 + 150 * p[1] as u32 + 29 * p[2] as u32) >> 8) as u8;
            }
        }
        let plane = || Plane {
            data: &luma,
            w,
            h,
            stride: w,
        };
        let mut first = Receiver::new();
        first.push(plane(), 1e6);
        assert_eq!(first.session, Some(7));

        let mut rx = Receiver::new();
        rx.descriptor = first.descriptor;
        rx.color.descriptor = first.color.descriptor;
        rx.last_time = 1e6;
        rx.hist = vec![vec![None; 100]];
        rx.push(plane(), 1e6 + 16_667.);
        assert_eq!(rx.session, Some(7));
        assert!(rx.tiles > 0);
        assert!(rx.hist.iter().all(|frame| frame.len() == 144));
    }
}
