use crate::{fountain::Source, wire::*};
pub struct Encoder {
    layout: Layout,
    has_preview: bool,
    layers: [Source; 2],
    frame: u32,
    base: Vec<u8>,
    colors: Vec<u8>,
    packets: Vec<[u8; PACKET]>,
    columns: Vec<(usize, usize)>,
    runs: Vec<(u16, u16, u16)>,
    rgb: [[u8; 16]; 256],
    rgba: [[u8; 16]; 256],
    lut: [[u8; 4]; 256],
    hz: u32,
    tick: u32,
    color_epoch: u32,
}
pub fn dims(wide: bool) -> (usize, usize) {
    if wide {
        (1632, 1080)
    } else {
        (824, 824)
    }
}
impl Encoder {
    pub fn new(pre: &[u8], fin: &[u8], wide: bool, session: u32) -> Self {
        let l = Layout::new(wide);
        let w = l.w();
        let h = l.h();
        let mut base = vec![48; w * h];
        for y in 6..10 {
            base[y * w + w / 5..y * w + w * 3 / 4].fill(0);
        }
        for (a, b) in l.nodes() {
            for j in -3..3 {
                for i in -3..3 {
                    let r = (i as f64 + 0.5).powi(2) + (j as f64 + 0.5).powi(2);
                    base[(b as usize).wrapping_add_signed(j) * w
                        + (a as usize).wrapping_add_signed(i)] = if r < 4.8 { 0 } else { 48 };
                }
            }
        }
        crate::descriptor::paint(
            &mut base,
            l,
            crate::descriptor::Descriptor {
                dense: false,
                session,
                lengths: [pre.len() + 4, fin.len() + 4],
            },
        );
        let (dw, _) = dims(wide);
        let (cw, ch) = crate::chroma::dims(l);
        let (cx, cy) = crate::chroma::tile_dims(l);
        // Intersect both nearest-neighbour grids once. A run covers at
        // most three pixels. Leave six tail pixels for bounded vector stores.
        let mut runs = Vec::new();
        let mut last = None;
        for x in 0..dw - 6 {
            let pair = ((2 * x + 1) * w / (2 * dw), (2 * x + 1) * cw / (2 * dw));
            if Some(pair) != last {
                runs.push((pair.0 as u16, pair.1 as u16, x as u16));
                last = Some(pair);
            }
        }
        let lut = palette(wide);
        Self {
            runs,
            rgba: lut.map(|p| std::array::from_fn(|i| p[i % 4])),
            rgb: lut.map(|[r, g, b, _]| [r, g, b, r, g, b, r, g, b, r, g, b, r, g, b, r]),
            layout: l,
            has_preview: !pre.is_empty(),
            layers: [Source::new(pre, session), Source::new(fin, session)],
            frame: 0,
            base,
            colors: vec![0; cw * ch],
            packets: Vec::with_capacity(cx * cy),
            columns: (0..dw)
                .map(|x| ((2 * x + 1) * w / (2 * dw), (2 * x + 1) * cw / (2 * dw)))
                .collect(),
            lut,
            hz: 60,
            tick: 0,
            color_epoch: u32::MAX,
        }
    }
    pub fn set_hz(&mut self, hz: u32) {
        self.tick = (self.tick * hz) / self.hz;
        self.hz = hz;
        let dense = hz == 120 && self.layout.nx == 16;
        if self.layout.dense == dense {
            return;
        }
        self.layout.dense = dense;
        self.lut = palette_with_spacing(true, if dense { 1.04 } else { 1.46 });
        self.rgba = self.lut.map(|p| std::array::from_fn(|i| p[i % 4]));
        self.rgb = self
            .lut
            .map(|[r, g, b, _]| [r, g, b, r, g, b, r, g, b, r, g, b, r, g, b, r]);
        self.color_epoch = u32::MAX;
        let (cw, ch) = crate::chroma::dims(self.layout);
        self.colors.resize(cw * ch, 0);
        let dw = self.columns.len();
        self.runs.clear();
        let mut last = None;
        for (x, pair) in self.columns.iter_mut().enumerate() {
            pair.1 = (2 * x + 1) * cw / (2 * dw);
            if x < dw - 6 && last != Some(*pair) {
                self.runs.push((pair.0 as u16, pair.1 as u16, x as u16));
                last = Some(*pair);
            }
        }
        crate::descriptor::paint(
            &mut self.base,
            self.layout,
            crate::descriptor::Descriptor {
                dense,
                session: self.layers[0].hash,
                lengths: [self.layers[0].len, self.layers[1].len],
            },
        );
    }
    pub fn finish(&mut self, data: &[u8]) {
        let session = self.layers[0].hash;
        self.layers[1] = Source::new(data, session);
        crate::descriptor::paint(
            &mut self.base,
            self.layout,
            crate::descriptor::Descriptor {
                dense: self.layout.dense,
                session,
                lengths: [self.layers[0].len, self.layers[1].len],
            },
        );
    }
    fn slot(&self, epoch: u32, tile: usize, lane: usize) -> (usize, u32) {
        let n = self.layout.nx * self.layout.ny * 2;
        let slot = epoch as usize * n + lane * n / 2 + (tile + epoch as usize * 37) % (n / 2);
        let preview = self.layers[0].len.div_ceil(BODY);
        if !self.has_preview {
            return (1, slot as u32);
        }
        let boundary = preview + preview.div_ceil(2) + n;
        if slot < boundary || self.layers[1].len == 4 {
            return (0, slot as u32);
        }
        let t = slot - boundary;
        // Keep a low-rate carousel for late joiners after the preview burst.
        const PERIOD: usize = 11;
        if t % PERIOD == 0 {
            (0, (boundary + t / PERIOD) as u32)
        } else {
            (1, (t - 1 - t / PERIOD) as u32)
        }
    }
    pub fn draw(&mut self, dst: &mut [u8]) {
        let l = self.layout;
        let w = l.w();
        let fast = self.hz == 120 && l.nx != l.ny;

        let logical = self.frame;
        let sub = self.tick >= self.hz / 2;
        let mut grid = std::mem::take(&mut self.base);
        for ty in 0..l.ny {
            for tx in 0..l.nx {
                let tile = ty * l.nx + tx;
                // Alternate independent subclock columns with a held base
                // and a sign-reversing refinement at 120 Hz.
                let macro_cell = l.coarse();
                let paired = fast && tile % 2 != 0 && !macro_cell;
                let held = macro_cell && tx < 2 && ty < 4;
                let pam = paired || !fast && !macro_cell && tx == 7;
                let epoch = if held {
                    (logical + (ty as u32 / 2 & 1)) / 2
                } else if fast && !paired && !macro_cell {
                    logical * 2 + sub as u32
                } else {
                    logical
                };
                let x = BORDER + tx * TILE;
                let y = BORDER + ty * TILE;
                let anchor = if macro_cell {
                    tile - (ty % 2) * l.nx - tx % 2
                } else {
                    tile
                };
                let (layer, slot) = self.slot(epoch, anchor, 0);
                let words = crate::spectrum::code(self.layers[layer].packet(slot, layer), anchor);
                let mut delta = [0; 32];
                let mut vertical = [0; 32];
                if pam || macro_cell {
                    let (layer, slot) = self.slot(logical, anchor, 1);
                    delta = crate::spectrum::code(self.layers[layer].packet(slot, layer), anchor);
                    if macro_cell {
                        let (layer, slot) = self.slot(logical, anchor + 1, 1);
                        vertical =
                            crate::spectrum::code(self.layers[layer].packet(slot, layer), anchor);
                    }
                }
                for (j, word) in words.into_iter().enumerate() {
                    let start = (y + 3 + j) * w + x + 3;
                    if macro_cell {
                        let r = j / 2 + 16 * (ty % 2);
                        for (i, pair) in grid[start..start + 32].chunks_exact_mut(2).enumerate() {
                            let c = i + 16 * (tx % 2);
                            let high = words[r] >> c & 1 == 0;

                            if !held {
                                // A signed DC level plus two directional contrasts.
                                // The four samples are a permutation for each fixed sign.
                                let x = (delta[r] >> c) as usize & 1;
                                let y = (vertical[r] >> c) as usize & 1;
                                for col in 0..2 {
                                    let d = usize::from(x == col) + usize::from(y == j % 2);
                                    pair[col] = if high {
                                        [48, 32, 64][d]
                                    } else {
                                        [0, 16, 80][d]
                                    };
                                }
                                continue;
                            }
                            pair.fill(if high { 48 } else { 0 });
                            if (vertical[r] >> c) as usize & 1 == j % 2 {
                                pair[(delta[r] >> c) as usize & 1] ^= 48;
                            }
                        }
                        continue;
                    }
                    for (i, pixel) in grid[start..start + 32].iter_mut().enumerate() {
                        let positive = word >> i & 1 == 0;
                        let plus = (delta[j] >> i ^ (paired && sub) as u32) & 1 != 0;
                        *pixel = match (positive, pam && positive != plus) {
                            (true, false) => 48,
                            (true, true) => 32,
                            (false, false) => 0,
                            (false, true) => 16,
                        };
                    }
                }
                for g in 0..6 {
                    let clock = if fast && !paired && !macro_cell {
                        epoch
                    } else {
                        logical
                    };
                    let val =
                        if g == 1 - ((clock >> 2) & 1) as usize || g == 2 + (clock % 4) as usize {
                            if macro_cell {
                                32
                            } else {
                                48
                            }
                        } else if macro_cell {
                            16
                        } else {
                            0
                        };
                    for dy in -2..2 {
                        for dx in 0..5 {
                            grid[(y.wrapping_add_signed(dy)) * w + x + 4 + g * 5 + dx] = val;
                            if ty + 1 == l.ny {
                                grid[(y + TILE).wrapping_add_signed(dy) * w + x + 4 + g * 5 + dx] =
                                    val;
                            }
                        }
                    }
                }
            }
        }
        // Keep each strip word in one or two adjacent scan rows.
        for index in 0..if l.nx == 16 { 13 } else { 0 } {
            let (layer, slot) = self.slot(logical, l.nx * 4 + 2 * index, 1);
            let words = crate::spectrum::code(self.layers[layer].packet(slot, layer), 256 + index);
            for k in 0..32 {
                let (x, y) = strip_origin(index, k);
                for j in 0..32 {
                    let p = (y + j) * w + x;
                    grid[p..p + 2].fill(if words[j] >> k & 1 == 0 { 48 } else { 0 });
                }
            }
        }
        for (a, b) in l.corners() {
            let (cx, cy) = (a as usize, b as usize);
            for j in -14isize..14 {
                for i in -14isize..14 {
                    let d = (i as f64 + 0.5).abs().max((j as f64 + 0.5).abs());
                    grid[cy.wrapping_add_signed(j) * w + cx.wrapping_add_signed(i)] =
                        if d < 4.5 || (7.5..10.5).contains(&d) {
                            0
                        } else {
                            48
                        };
                }
            }
        }
        // The centre mesh pilot doubles as a stationary autofocus target. Its inner
        // transition matches the other pilots so tracking can also use this point.
        let centre = (w / 2, l.h() / 2);
        for j in -6isize..6 {
            for i in -6isize..6 {
                let radius = (i as f32 + 0.5).powi(2) + (j as f32 + 0.5).powi(2);
                if radius < 32. {
                    grid[centre.1.wrapping_add_signed(j) * w + centre.0.wrapping_add_signed(i)] =
                        if radius < 4.8 || (16.0..25.0).contains(&radius) {
                            0
                        } else {
                            48
                        };
                }
            }
        }
        let wide = l.nx != l.ny;
        let color_frame = if wide { logical } else { logical / 2 };
        if color_frame != self.color_epoch {
            self.packets.clear();
            let (cx, cy) = crate::chroma::tile_dims(l);
            for t in 0..cx * cy {
                let (layer, _) = self.slot(color_frame, t, 0);
                let sequence = color_frame
                    .wrapping_mul((cx * cy) as u32)
                    .wrapping_add(((t + color_frame as usize * 37) % (cx * cy)) as u32);
                let ordinal = (1 << 22) | (sequence & ((1 << 22) - 1));
                self.packets.push(self.layers[layer].packet(ordinal, layer));
            }
            crate::chroma::grid(l, color_frame, &self.packets, &mut self.colors);
            self.color_epoch = color_frame;
        }
        self.base = grid;
        self.tick += 60;
        if self.tick >= self.hz {
            self.tick -= self.hz;
            self.frame = self.frame.wrapping_add(1);
        }
        let (dw, dh) = dims(wide);
        let (cw, ch) = crate::chroma::dims(l);
        let depth = dst.len() / (dw * dh);
        if !matches!(depth, 1 | 3 | 4) || dst.len() != dw * dh * depth {
            return;
        }
        let stride = dw * depth;
        let mut prev = (usize::MAX, usize::MAX);
        for y in 0..dh {
            let sy = (2 * y + 1) * l.h() / (2 * dh);
            let cy = (2 * y + 1) * ch / (2 * dh);
            if (sy, cy) == prev {
                dst.copy_within((y - 1) * stride..y * stride, y * stride);
                continue;
            }
            prev = (sy, cy);
            let line = &self.base[sy * w..][..w];
            let colors = &self.colors[cy * cw..][..cw];
            let out = &mut dst[y * stride..][..stride];
            let color = |&(x, c): &(usize, usize)| self.lut[(line[x] | colors[c]) as usize];
            match depth {
                3 | 4 => {
                    let lut = if depth == 3 { &self.rgb } else { &self.rgba };
                    for &(x, c, start) in &self.runs {
                        // Each start was projected into these exact row lengths
                        // by new/set_hz. The six-pixel tail reserves at least
                        // 18 bytes even on RGB. Later runs overwrite the excess.
                        debug_assert!((x as usize) < line.len() && (c as usize) < colors.len());
                        debug_assert!(start as usize * depth + 16 <= out.len());
                        unsafe {
                            let index =
                                *line.get_unchecked(x as usize) | *colors.get_unchecked(c as usize);
                            std::ptr::copy_nonoverlapping(
                                lut[index as usize].as_ptr(),
                                out.as_mut_ptr().add(start as usize * depth),
                                16,
                            );
                        }
                    }
                    for (p, idx) in out[stride - 6 * depth..]
                        .chunks_exact_mut(depth)
                        .zip(&self.columns[dw - 6..])
                    {
                        p.copy_from_slice(&color(idx)[..depth]);
                    }
                }
                _ => {
                    for (p, &(x, _)) in out.iter_mut().zip(&self.columns) {
                        *p = level(wide, line[x] as usize)
                    }
                }
            }
        }
        if depth >= 3 {
            // Increase finder contrast while preserving chroma in the four corner words.
            for (x, y) in l.corners() {
                let x = x as usize;
                let y = y as usize;
                for py in (y - 11) * dh / l.h()..(y + 11) * dh / l.h() {
                    let v = (2 * py + 1) * l.h() / (2 * dh);
                    for px in (x - 11) * dw / w..(x + 11) * dw / w {
                        let u = self.columns[px].0;
                        let value = if self.base[v * w + u] == 0 { 36 } else { 244 };
                        let pos = py * stride + px * depth;
                        {
                            for p in &mut dst[pos..pos + 3] {
                                *p = if value == 36 {
                                    p.saturating_sub(if wide { 48 } else { 41 })
                                } else {
                                    p.saturating_add(if wide { 28 } else { 24 })
                                };
                            }
                        }
                    }
                }
            }
            // Preserve white corner references outside the finder quiet zones.
            for y in [0, 1, 2, dh - 3, dh - 2, dh - 1] {
                let line = &mut dst[y * stride..][..stride];
                line[..3 * depth].fill(255);
                line[stride - 3 * depth..].fill(255);
            }
        }
    }
}

// Reserve headroom below the camera shoulder and solve the green primary in
// linear light. Red and blue share a common minimum drive on VA panels.
const LEVELS: [[u8; 4]; 2] = [[101, 122, 185, 198], [98, 122, 178, 192]];
fn level(wide: bool, i: usize) -> u8 {
    if !wide && i & 64 != 0 {
        if i & 16 == 0 {
            156
        } else {
            152
        }
    } else {
        LEVELS[wide as usize][i / 16 % 4]
    }
}
fn palette(wide: bool) -> [[u8; 4]; 256] {
    palette_with_spacing(wide, 1.46)
}
fn palette_with_spacing(wide: bool, spacing: f64) -> [[u8; 4]; 256] {
    let photon = |x: f64| (x / 255.).powf(2.2);
    std::array::from_fn(|i| {
        let y = level(wide, i) as f64;
        let step = if i & 64 != 0 { 3. } else { -3. };
        let primary = |k: usize| {
            (y + (k as f64 - 1.5)
                * (if wide && (k == 1 || k == 2) {
                    spacing
                } else {
                    1.
                })
                * 42.)
                .clamp(36., 255.)
        };
        let r =
            (primary(i / 4 % 4) + if wide && i & 128 == 0 { step } else { 0. }).clamp(36., 255.);
        let b = (primary(i % 4) + if wide && i & 128 != 0 { step } else { 0. }).clamp(36., 255.);
        let g = ((photon(y) - 0.2126 * photon(r) - 0.0722 * photon(b)) / 0.7152)
            .max(photon(36.))
            .powf(1. / 2.2)
            * 255.;
        [r as u8, g.round() as u8, b as u8, 255]
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn minority_average_and_refresh_schedule() {
        use crate::wire::*;
        let mut encoder = super::Encoder::new(&[], &[73; 4096], false, 17);
        let mut pixels = vec![0; 824 * 824];
        let mut last = [vec![], vec![]];
        for t in 0..5 {
            encoder.draw(&mut pixels);
            for group in 0..2 {
                let mut current = vec![];
                for j in 0..16 {
                    for i in 0..16 {
                        let w = encoder.layout.w();
                        let k =
                            (BORDER + group * 2 * TILE + 3 + j * 2) * w + BORDER + TILE + 3 + i * 2;
                        let chips = [k, k + 1, k + w, k + w + 1].map(|n| encoder.base[n]);
                        assert!(chips.iter().all(|&v| v == 0 || v == 48));
                        let sum = chips.iter().map(|&v| v as u32).sum::<u32>();
                        assert!(sum == 48 || sum == 144);
                        current.push(sum);
                    }
                }
                if t > 0 {
                    assert_eq!(last[group] == current, (t + group) % 2 == 1);
                }
                last[group] = current;
            }
        }
    }
    #[test]
    fn palette_is_isoluminant_in_linear_light() {
        for wide in [false, true] {
            let lut = super::palette(wide);
            assert_eq!(std::mem::size_of_val(&lut), 1024);
            let linear = |x: u8| (x as f64 / 255.).powf(2.2);
            for (i, [r, g, b, a]) in lut.into_iter().enumerate() {
                assert!(r.min(g).min(b) >= 36);
                assert_eq!(a, 255);
                let l = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
                let target = linear(super::level(wide, i));
                assert!((l - target).abs() < 0.003, "entry {i}: {l} vs {target}");
            }
        }
    }
}
