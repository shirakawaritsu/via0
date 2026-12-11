use crate::wire::{crc, mix, BODY, MAX_LEN};

type Block = [u64; BODY / 8];
type Mask = [u64; 4];
pub const ORD_MASK: u32 = (1 << 23) - 1;

fn geometry(len: usize, ord: u32) -> (usize, usize, usize) {
    let count = len.div_ceil(BODY).max(1);
    let stride = count.div_ceil(256);
    let gen = ord as usize % stride;
    (gen, stride, (count - gen).div_ceil(stride))
}
pub fn packet_tag(ord: u32, len: usize, layer: usize) -> u32 {
    let (_, _, width) = geometry(len, ord);
    ord | (((width - 1) as u32) << 23) | ((layer as u32) << 31)
}
fn start_of(count: usize, g: usize, stride: usize) -> usize {
    g * (count / stride) + g.min(count % stride)
}
fn combined_crc(left: u32, right: u32, mut bytes: usize) -> u32 {
    use std::sync::OnceLock;
    static OPS: OnceLock<[[u32; 32]; 32]> = OnceLock::new();
    fn apply(m: &[u32; 32], mut x: u32) -> u32 {
        let mut out = 0;
        while x != 0 {
            let i = x.trailing_zeros() as usize;
            out ^= m[i];
            x &= x - 1;
        }
        out
    }
    let ops = OPS.get_or_init(|| {
        let mut table = [[0u32; 32]; 32];
        for i in 0..32 {
            let mut x = 1u32 << i;
            for _ in 0..8 {
                x = (x >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(x & 1));
            }
            table[0][i] = x;
        }
        for j in 1..32 {
            for i in 0..32 {
                table[j][i] = apply(&table[j - 1], table[j - 1][i]);
            }
        }
        table
    });
    let mut x = left;
    while bytes != 0 {
        let i = bytes.trailing_zeros() as usize;
        x = apply(&ops[i], x);
        bytes &= bytes - 1;
    }
    x ^ right
}
fn coefficients(count: usize, ord: u32, stride: usize, width: usize) -> Mask {
    let mut mask = [0; 4];
    if (ord as usize) < count {
        let i = ord as usize / stride;
        mask[i / 64] = 1 << (i % 64);
    } else {
        let seed = mix(ord ^ (count as u32).rotate_left(11));
        for (i, x) in mask[..width.div_ceil(64)].iter_mut().enumerate() {
            let j = seed.wrapping_add(i as u32 * 2);
            *x = mix(j) as u64 | (mix(j.wrapping_add(1)) as u64) << 32;
        }
        if width % 64 != 0 {
            mask[width / 64] &= (1 << (width % 64)) - 1;
        }
        if mask == [0; 4] {
            mask[0] = 1;
        }
    }
    mask
}

#[inline(always)]
fn xor(a: &mut Block, b: &Block) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let pa = a.as_mut_ptr() as *mut v128;
        let pb = b.as_ptr() as *const v128;
        for k in 0..5 {
            v128_store(pa.add(k), v128_xor(v128_load(pa.add(k)), v128_load(pb.add(k))));
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for (x, y) in a.iter_mut().zip(b) {
            *x ^= *y;
        }
    }
}

fn indices(mask: Mask) -> impl Iterator<Item = usize> {
    mask.into_iter().enumerate().flat_map(|(i, mut x)| {
        std::iter::from_fn(move || {
            if x == 0 {
                return None;
            }
            let b = x.trailing_zeros() as usize;
            x &= x - 1;
            Some(i * 64 + b)
        })
    })
}

const BATCH: usize = 13;
const RESIDUAL: usize = 128;
fn bridge(ord: u32, count: usize, stride: usize) -> bool {
    stride > 1 && ord as usize >= count && mix(ord ^ 0x5097517b) & 31 == 0
}
fn bridge_terms(count: usize, stride: usize, ord: u32, mut visit: impl FnMut(usize, usize)) {
    let group = (ord as usize % stride / BATCH * BATCH).min(stride.saturating_sub(BATCH));
    for g in group..(group + BATCH).min(stride) {
        let width = (count - g).div_ceil(stride);
        let seed = mix(ord ^ (g as u32).wrapping_mul(0x89c95129));
        for k in 0..4 {
            let i = mix(seed.wrapping_add(k)) as usize % width;
            visit(g, i);
        }
    }
}

pub struct Source {
    words: Vec<Block>,
    pub len: usize,
    pub hash: u32,
}
impl Source {
    pub fn new(data: &[u8], session: u32) -> Self {
        let len = data.len() + 4;
        let mut wire = Vec::with_capacity(len);
        wire.extend_from_slice(&crc(data).to_le_bytes());
        wire.extend_from_slice(data);
        let words = wire
            .chunks(BODY)
            .map(|b| {
                let mut tmp = [0; BODY];
                tmp[..b.len()].copy_from_slice(b);
                std::array::from_fn(|i| {
                    u64::from_le_bytes(tmp[i * 8..i * 8 + 8].try_into().unwrap())
                })
            })
            .collect();
        Self {
            words,
            len,
            hash: session,
        }
    }
    pub fn packet(&self, ord: u32, layer: usize) -> [u8; BODY + 16] {
        let ord = ord & ORD_MASK;
        let (gen, stride, width) = geometry(self.len, ord);
        let mut value = [0; BODY / 8];
        let base = start_of(self.words.len(), gen, stride);
        if bridge(ord, self.words.len(), stride) {
            bridge_terms(self.words.len(), stride, ord, |g, i| {
                xor(
                    &mut value,
                    &self.words[start_of(self.words.len(), g, stride) + i],
                )
            });
        } else if (ord as usize) < self.words.len() {
            value = self.words[base + ord as usize / stride];
        } else if !self.words.is_empty() {
            for i in indices(coefficients(self.words.len(), ord, stride, width)) {
                xor(&mut value, &self.words[base + i]);
            }
        }
        let mut p = [0; BODY + 16];
        let tag = ord | (((width - 1) as u32) << 23) | ((layer as u32) << 31);
        p[..4].copy_from_slice(&tag.to_le_bytes());
        p[4..8].copy_from_slice(&(self.len as u32).to_le_bytes());
        p[8..12].copy_from_slice(&self.hash.to_le_bytes());
        for (i, x) in value.iter().enumerate() {
            p[12 + i * 8..20 + i * 8].copy_from_slice(&x.to_le_bytes());
        }
        let sum = crc(&p[..BODY + 12]);
        p[BODY + 12..].copy_from_slice(&sum.to_le_bytes());
        p
    }
}

#[derive(Default)]
struct Gen {
    pivot_mask: Mask,
    masks: Vec<Mask>,
    values: Vec<Block>,
    unit_pivots: Mask,
    rank: usize,
    done: bool,
}
pub fn valid_tag(tag: u32, len: usize) -> bool {
    if len < 4 || len > MAX_LEN + 4 {
        return false;
    }
    let (_, _, width) = geometry(len, tag & ORD_MASK);
    ((tag >> 23) & 255) as usize == width - 1
}
#[derive(Default)]
struct Pool {
    equations: Vec<(u32, Block)>,
    last_attempt: Option<(usize, usize)>,
    dirty: bool,
}

// Compact exact seen-ordinal bitset for low/chroma ordinals (256 KB max = covers 2M Y + 2M UV ordinals in O(1)!)
#[inline(always)]
fn seen_bit_index(ord: u32) -> Option<usize> {
    let seq = (ord & ((1 << 22) - 1)) as usize;
    if seq < (1 << 20) {
        Some((((ord >> 22) & 1) as usize) << 20 | seq)
    } else {
        None
    }
}

#[inline(always)]
fn read_out_block(out: &[u8], pos: usize, len: usize) -> Block {
    let mut b = [0u64; BODY / 8];
    if pos < len {
        let len_p = (pos + BODY).min(len) - pos;
        unsafe {
            core::ptr::copy_nonoverlapping(out.as_ptr().add(pos), b.as_mut_ptr() as *mut u8, len_p);
        }
    }
    b
}

#[inline(always)]
fn write_out_block(out: &mut [u8], pos: usize, len: usize, val: &Block) {
    if pos < len {
        let len_p = (pos + BODY).min(len) - pos;
        unsafe {
            core::ptr::copy_nonoverlapping(val.as_ptr() as *const u8, out.as_mut_ptr().add(pos), len_p);
        }
    }
}

#[inline(always)]
fn build_lut4(src: &[Block], lut: &mut [[Block; 16]]) {
    for (nib_idx, table) in lut.iter_mut().enumerate() {
        let base = nib_idx * 4;
        if base >= src.len() {
            break;
        }
        table[0] = [0; BODY / 8];
        table[1] = src[base];
        table[2] = if base + 1 < src.len() { src[base + 1] } else { [0; BODY / 8] };
        let mut t3 = table[1];
        xor(&mut t3, &table[2]);
        table[3] = t3;
        table[4] = if base + 2 < src.len() { src[base + 2] } else { [0; BODY / 8] };
        for k in 1..4 {
            let mut t = table[4];
            xor(&mut t, &table[k]);
            table[4 + k] = t;
        }
        table[8] = if base + 3 < src.len() { src[base + 3] } else { [0; BODY / 8] };
        for k in 1..8 {
            let mut t = table[8];
            xor(&mut t, &table[k]);
            table[8 + k] = t;
        }
    }
}

#[inline(always)]
fn apply_lut64(val: &mut Block, mut w64: u64, lut: &[[Block; 16]; 16]) {
    if w64 == 0 {
        return;
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let vp = val.as_mut_ptr() as *mut v128;
        let mut v0 = v128_load(vp);
        let mut v1 = v128_load(vp.add(1));
        let mut v2 = v128_load(vp.add(2));
        let mut v3 = v128_load(vp.add(3));
        let mut v4 = v128_load(vp.add(4));
        while w64 != 0 {
            let nib_idx = (w64.trailing_zeros() as usize) >> 2;
            let shift = nib_idx * 4;
            let nib = ((w64 >> shift) & 15) as usize;
            let dp = lut.get_unchecked(nib_idx).get_unchecked(nib).as_ptr() as *const v128;
            v0 = v128_xor(v0, v128_load(dp));
            v1 = v128_xor(v1, v128_load(dp.add(1)));
            v2 = v128_xor(v2, v128_load(dp.add(2)));
            v3 = v128_xor(v3, v128_load(dp.add(3)));
            v4 = v128_xor(v4, v128_load(dp.add(4)));
            w64 &= !(15u64 << shift);
        }
        v128_store(vp, v0);
        v128_store(vp.add(1), v1);
        v128_store(vp.add(2), v2);
        v128_store(vp.add(3), v3);
        v128_store(vp.add(4), v4);
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    while w64 != 0 {
        let nib_idx = (w64.trailing_zeros() as usize) >> 2;
        let shift = nib_idx * 4;
        let nib = ((w64 >> shift) & 15) as usize;
        xor(val, &lut[nib_idx][nib]);
        w64 &= !(15u64 << shift);
    }
}

pub struct Sink {
    pools: Vec<Pool>,
    pub key: Option<(usize, u32)>,
    groups: Vec<Gen>,
    pub rank: usize,
    pub done: bool,
    pub out: Vec<u8>,
    crc_tree: Vec<Option<(u32, usize)>>,
    pub defer_bridges: bool,
    seen_ords: Vec<u64>,
    scratch_proj: Vec<[[u64; BODY / 8]; 256]>,
    lut_ans: Vec<[Block; 16]>,
}
impl Sink {
    pub fn new() -> Self {
        Self {
            pools: vec![],
            key: None,
            groups: Vec::new(),
            rank: 0,
            done: false,
            out: vec![],
            crc_tree: vec![],
            defer_bridges: false,
            seen_ords: Vec::new(),
            scratch_proj: Vec::new(),
            lut_ans: Vec::new(),
        }
    }
    pub fn set_defer_bridges(&mut self, v: bool) {
        self.defer_bridges = v;
    }
    #[inline(always)]
    fn has_seen_ord(&self, ord: u32) -> bool {
        if let Some(idx) = seen_bit_index(ord) {
            let w = idx / 64;
            if w < self.seen_ords.len() {
                return (self.seen_ords[w] >> (idx % 64)) & 1 != 0;
            }
        }
        false
    }
    #[inline(always)]
    fn mark_seen_ord(&mut self, ord: u32) {
        if let Some(idx) = seen_bit_index(ord) {
            let w = idx / 64;
            if w < self.seen_ords.len() {
                self.seen_ords[w] |= 1u64 << (idx % 64);
            }
        }
    }

    // O(1) zero-false-positive pre-decode filter:
    // - Instant true on `done`, `group.done`, or any previously received `ord` (carousel/VSync storm).
    // - Instant false (0 Gaussian steps!) when `width - group.rank > 4` (codimension >= 5 -> <3% chance of random dependence).
    // - Exact Gaussian elimination ONLY in the final 4 pivots of a generation!
    #[inline]
    pub fn should_skip(&self, ord: u32, len: usize, session: u32) -> bool {
        if self.key != Some((len, session)) {
            return false;
        }
        if self.done || self.has_seen_ord(ord) {
            return true;
        }
        let count = len.div_ceil(BODY);
        let (g, stride, width) = geometry(len, ord);
        let group = &self.groups[g];
        if group.done {
            return true;
        }
        if (ord as usize) < count {
            let col = ord as usize / stride;
            if (group.unit_pivots[col / 64] >> (col % 64)) & 1 != 0 {
                return true;
            }
        }
        if bridge(ord, count, stride) {
            let first = (g / BATCH * BATCH).min(stride.saturating_sub(BATCH));
            let end = (first + BATCH).min(stride);
            let missing: usize = (first..end)
                .map(|j| (count - j).div_ceil(stride) - self.groups[j].rank)
                .sum();
            if missing > 4 {
                return false;
            }
            return self.contains(ord, len, session);
        }
        if width - group.rank > 4 {
            return false;
        }
        self.contains(ord, len, session)
    }

    pub fn flush_bridges(&mut self) {
        let Some((len, _)) = self.key else { return };
        if self.done {
            return;
        }
        let count = len.div_ceil(BODY);
        let stride = count.div_ceil(256);
        if stride <= 1 {
            return;
        }
        let n_pools = self.pools.len();
        let batch_ready = |s: &Self, b: usize| -> (usize, bool) {
            let first = (b * BATCH).min(stride.saturating_sub(BATCH));
            let end = (first + BATCH).min(stride);
            let missing: usize = (first..end)
                .map(|g| (count - g).div_ceil(stride) - s.groups[g].rank)
                .sum();
            let avail = s.pools[b].equations.len();
            (missing, missing == 0 || (missing <= RESIDUAL && missing + 2 <= avail))
        };
        let mut any_unready = false;
        for g in 0..stride {
            let width = (count - g).div_ceil(stride);
            if self.groups[g].rank < width {
                let b1 = g / BATCH;
                let (_, r1) = batch_ready(self, b1);
                let r2 = if g >= stride.saturating_sub(BATCH) && n_pools - 1 != b1 {
                    batch_ready(self, n_pools - 1).1
                } else {
                    false
                };
                if !r1 && !r2 {
                    any_unready = true;
                    break;
                }
            }
        }
        let max_solves = if any_unready { 1usize } else { usize::MAX };
        let mut solved = 0usize;
        for b in 0..n_pools {
            if self.pools[b].dirty {
                let (missing, ready) = batch_ready(self, b);
                if missing == 0 {
                    self.pools[b].dirty = false;
                    self.pools[b].equations.clear();
                    continue;
                }
                if !ready {
                    self.pools[b].dirty = false;
                    continue;
                }
                if solved >= max_solves {
                    continue; // Leave `dirty = true` so next frame flushes it smoothly!
                }
                self.pools[b].dirty = false;
                if self.bridge_finish(b, count, stride, len) {
                    solved += 1;
                }
            }
        }
        if self.rank == count && !self.done {
            let expected = u32::from_le_bytes(self.out[..4].try_into().unwrap());
            self.done = self.crc_tree[1] == Some((expected, len - 4));
            if !self.done {
                let defer = self.defer_bridges;
                *self = Self::new();
                self.defer_bridges = defer;
            }
        }
    }

    pub fn contains(&self, ord: u32, len: usize, session: u32) -> bool {
        if self.key != Some((len, session)) {
            return false;
        }
        if self.done || self.has_seen_ord(ord) {
            return true;
        }
        let count = len.div_ceil(BODY);
        let (g, stride, width) = geometry(len, ord);
        let known = |g: usize, mut mask: Mask| {
            let group = &self.groups[g];
            if group.done {
                return true;
            }
            mask[0] &= !group.unit_pivots[0];
            mask[1] &= !group.unit_pivots[1];
            mask[2] &= !group.unit_pivots[2];
            mask[3] &= !group.unit_pivots[3];
            if mask == [0; 4] {
                return true;
            }
            if group.masks.is_empty() {
                return false;
            }
            while let Some(p) = mask.iter().position(|&v| v != 0) {
                let b = mask[p].trailing_zeros() as usize;
                if (group.pivot_mask[p] >> b) & 1 == 0 {
                    return false;
                }
                let rm = unsafe { *group.masks.get_unchecked(p * 64 + b) };
                for j in p..4 {
                    mask[j] ^= rm[j] & !group.unit_pivots[j];
                }
            }
            true
        };
        if bridge(ord, count, stride) {
            if self.pools[g / BATCH].equations.iter().any(|p| p.0 == ord) {
                return true;
            }
            let first = (g / BATCH * BATCH).min(stride.saturating_sub(BATCH));
            let mut parts = [[0; 4]; BATCH];
            bridge_terms(count, stride, ord, |j, i| {
                parts[j - first][i / 64] ^= 1u64 << (i % 64)
            });
            return (first..(first + BATCH).min(stride)).all(|j| known(j, parts[j - first]));
        }
        known(g, coefficients(count, ord, stride, width))
    }

    pub fn insert(&mut self, tag: u32, len: usize, hash: u32, bytes: &[u8]) -> bool {
        if !valid_tag(tag, len) {
            return false;
        }
        let ord = tag & ORD_MASK;
        let (gen, stride, width) = geometry(len, ord);
        if ((tag >> 23) & 255) as usize != width - 1 {
            return false;
        }
        if self.key != Some((len, hash)) {
            let defer = self.defer_bridges;
            *self = Self::new();
            self.defer_bridges = defer;
            self.key = Some((len, hash));
            self.groups.resize_with(stride, Gen::default);
            self.pools
                .resize_with(stride.div_ceil(BATCH), Pool::default);
            let nodes = stride.next_power_of_two();
            self.crc_tree.resize(nodes * 2, None);
            for i in stride..nodes {
                self.crc_tree[nodes + i] = Some((0, 0));
            }
            for i in (1..nodes).rev() {
                if self.crc_tree[2 * i] == Some((0, 0)) && self.crc_tree[2 * i + 1] == Some((0, 0))
                {
                    self.crc_tree[i] = Some((0, 0));
                }
            }
            self.out.resize(len, 0);
            self.seen_ords.resize(1 << 15, 0); // 256 KB exact seen-ord bitset
            if stride > 1 {
                self.scratch_proj.resize(BATCH.min(stride), [[0u64; BODY / 8]; 256]);
                self.lut_ans.resize(32, [[0u64; BODY / 8]; 16]);
            }
        }
        if self.done || self.has_seen_ord(ord) {
            return true;
        }
        self.mark_seen_ord(ord);
        let count = len.div_ceil(BODY);
        let mut progressed = false;
        if bridge(ord, count, stride) {
            let pool = &mut self.pools[gen / BATCH];
            if pool.equations.len() < RESIDUAL + 24 && !pool.equations.iter().any(|p| p.0 == ord) {
                let value = std::array::from_fn(|i| {
                    u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap())
                });
                pool.equations.push((ord, value));
                pool.dirty = true;
                progressed = true;
            }
        } else {
            if self.groups[gen].done {
                return true;
            }
            // Helper closure to reduce and insert a candidate (mask, value) over non-unit columns only!
            let start_sym = start_of(count, gen, stride);
            let mut to_insert: Option<(Mask, Block)> = if (ord as usize) < count {
                let col = ord as usize / stride;
                if (self.groups[gen].unit_pivots[col / 64] >> (col % 64)) & 1 != 0 {
                    return true;
                }
                let val: Block = std::array::from_fn(|i| {
                    u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap())
                });
                write_out_block(&mut self.out, (start_sym + col) * BODY, len, &val);
                let g = &mut self.groups[gen];
                g.unit_pivots[col / 64] |= 1u64 << (col % 64);
                if (g.pivot_mask[col / 64] >> (col % 64)) & 1 != 0 {
                    g.pivot_mask[col / 64] &= !(1u64 << (col % 64));
                    Some((g.masks[col], g.values[col]))
                } else {
                    self.rank += 1;
                    g.rank += 1;
                    if stride > 1 {
                        self.pools[gen / BATCH].dirty = true;
                        let last = (stride - 1) / BATCH;
                        if gen / BATCH != last && gen >= stride.saturating_sub(BATCH) {
                            self.pools[last].dirty = true;
                        }
                    }
                    progressed = true;
                    None
                }
            } else {
                let init_mask = coefficients(count, ord, stride, width);
                let val: Block = std::array::from_fn(|i| {
                    u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap())
                });
                Some((init_mask, val))
            };

            if let Some((mut mask, mut value)) = to_insert.take() {
                let g = &mut self.groups[gen];
                if g.masks.is_empty() {
                    g.masks.resize(width, [0; 4]);
                    g.values.resize(width, [0; BODY / 8]);
                }
                // L1-resident SoA pass: reduce `mask` over compact `g.masks` (`8 KB`), recording pivot hits,
                // then stream `g.values` XORs ONLY when independent!
                let mut active = [
                    mask[0] & !g.unit_pivots[0],
                    mask[1] & !g.unit_pivots[1],
                    mask[2] & !g.unit_pivots[2],
                    mask[3] & !g.unit_pivots[3],
                ];
                let mut hits = [0u8; 256];
                let mut n_hits = 0usize;
                let mut pivot_found: Option<usize> = None;
                'scan: for p in 0..4 {
                    while active[p] != 0 {
                        let b = active[p].trailing_zeros() as usize;
                        let i = p * 64 + b;
                        if (g.pivot_mask[p] >> b) & 1 != 0 {
                            let rm = unsafe { *g.masks.get_unchecked(i) };
                            for j in 0..4 {
                                mask[j] ^= rm[j];
                            }
                            for j in p..4 {
                                active[j] = mask[j] & !g.unit_pivots[j];
                            }
                            unsafe { *hits.get_unchecked_mut(n_hits) = i as u8 };
                            n_hits += 1;
                        } else {
                            pivot_found = Some(i);
                            break 'scan;
                        }
                    }
                }
                if let Some(i) = pivot_found {
                    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
                    unsafe {
                        use core::arch::wasm32::*;
                        let vp = value.as_mut_ptr() as *mut v128;
                        let mut v0 = v128_load(vp);
                        let mut v1 = v128_load(vp.add(1));
                        let mut v2 = v128_load(vp.add(2));
                        let mut v3 = v128_load(vp.add(3));
                        let mut v4 = v128_load(vp.add(4));
                        let vals_ptr = g.values.as_ptr();
                        for k in 0..n_hits {
                            let idx = *hits.get_unchecked(k) as usize;
                            let dp = vals_ptr.add(idx) as *const v128;
                            v0 = v128_xor(v0, v128_load(dp));
                            v1 = v128_xor(v1, v128_load(dp.add(1)));
                            v2 = v128_xor(v2, v128_load(dp.add(2)));
                            v3 = v128_xor(v3, v128_load(dp.add(3)));
                            v4 = v128_xor(v4, v128_load(dp.add(4)));
                        }
                        v128_store(vp, v0);
                        v128_store(vp.add(1), v1);
                        v128_store(vp.add(2), v2);
                        v128_store(vp.add(3), v3);
                        v128_store(vp.add(4), v4);
                    }
                    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
                    for &idx in &hits[..n_hits] {
                        xor(&mut value, &g.values[idx as usize]);
                    }
                    if mask[0].count_ones() + mask[1].count_ones() + mask[2].count_ones() + mask[3].count_ones() == 1 {
                        write_out_block(&mut self.out, (start_sym + i) * BODY, len, &value);
                        g.unit_pivots[i / 64] |= 1u64 << (i % 64);
                    } else {
                        g.pivot_mask[i / 64] |= 1u64 << (i % 64);
                        g.masks[i] = mask;
                        g.values[i] = value;
                    }
                    self.rank += 1;
                    g.rank += 1;
                    if stride > 1 {
                        self.pools[gen / BATCH].dirty = true;
                        let last = (stride - 1) / BATCH;
                        if gen / BATCH != last && gen >= stride.saturating_sub(BATCH) {
                            self.pools[last].dirty = true;
                        }
                    }
                    progressed = true;
                }
            }
            if self.groups[gen].rank == width {
                self.finish_group(gen, count, stride, len);
            }
        }
        if progressed && stride > 1 && !self.defer_bridges {
            self.flush_bridges();
        }
        if self.rank == count {
            let expected = u32::from_le_bytes(self.out[..4].try_into().unwrap());
            self.done = self.crc_tree[1] == Some((expected, len - 4));
            if !self.done {
                let defer = self.defer_bridges;
                *self = Self::new();
                self.defer_bridges = defer;
                return false;
            }
        }
        true
    }

    fn finish_group(&mut self, gen: usize, count: usize, stride: usize, len: usize) {
        let g = &mut self.groups[gen];
        let width = (count - gen).div_ceil(stride);
        let start_sym = start_of(count, gen, stride);
        let mut resolved = [[0u64; BODY / 8]; 256];
        for u in indices(g.unit_pivots) {
            if u < width {
                resolved[u] = read_out_block(&self.out, (start_sym + u) * BODY, len);
            }
        }
        for i in (0..width).rev() {
            if (g.unit_pivots[i / 64] >> (i % 64)) & 1 != 0 {
                continue;
            }
            let mut mask = g.masks[i];
            mask[i / 64] ^= 1 << (i % 64);
            let mut val = g.values[i];
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            unsafe {
                use core::arch::wasm32::*;
                let vp = val.as_mut_ptr() as *mut v128;
                let mut v0 = v128_load(vp);
                let mut v1 = v128_load(vp.add(1));
                let mut v2 = v128_load(vp.add(2));
                let mut v3 = v128_load(vp.add(3));
                let mut v4 = v128_load(vp.add(4));
                for j in indices(mask) {
                    let dp = resolved[j].as_ptr() as *const v128;
                    v0 = v128_xor(v0, v128_load(dp));
                    v1 = v128_xor(v1, v128_load(dp.add(1)));
                    v2 = v128_xor(v2, v128_load(dp.add(2)));
                    v3 = v128_xor(v3, v128_load(dp.add(3)));
                    v4 = v128_xor(v4, v128_load(dp.add(4)));
                }
                v128_store(vp, v0);
                v128_store(vp.add(1), v1);
                v128_store(vp.add(2), v2);
                v128_store(vp.add(3), v3);
                v128_store(vp.add(4), v4);
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            for j in indices(mask) {
                xor(&mut val, &resolved[j]);
            }
            resolved[i] = val;
            write_out_block(&mut self.out, (start_sym + i) * BODY, len, &val);
        }
        g.masks.clear();
        g.values.clear();
        g.done = true;
        let start = start_of(count, gen, stride) * BODY;
        let end = (start + width * BODY).min(len);
        let begin = start.max(4);
        let mut node = self.crc_tree.len() / 2 + gen;
        self.crc_tree[node] = Some((crc(&self.out[begin..end]), end - begin));
        while node > 1 {
            node /= 2;
            let (Some((a, _na)), Some((b, nb))) =
                (self.crc_tree[node * 2], self.crc_tree[node * 2 + 1])
            else {
                break;
            };
            self.crc_tree[node] = Some((combined_crc(a, b, nb), _na + nb));
        }
    }

    fn bridge_finish(&mut self, batch: usize, count: usize, stride: usize, len: usize) -> bool {
        let first = (batch * BATCH).min(stride.saturating_sub(BATCH));
        let end = (first + BATCH).min(stride);
        let missing = (first..end)
            .map(|g| (count - g).div_ceil(stride) - self.groups[g].rank)
            .sum::<usize>();
        if missing == 0 {
            self.pools[batch].equations.clear();
            return false;
        }
        let available = self.pools[batch].equations.len();
        if missing > RESIDUAL || missing + 2 > available {
            return false;
        }
        if self.pools[batch]
            .last_attempt
            .is_some_and(|(m, e)| m == missing && e == available)
        {
            return false;
        }
        self.pools[batch].last_attempt = Some((missing, available));

        let mut n_free = 0usize;
        let mut mask_proj = [[0u128; 256]; BATCH];
        for (g_rel, g) in (first..end).enumerate() {
            let local = &self.groups[g];
            if local.done {
                continue;
            }
            let width = (count - g).div_ceil(stride);
            let sym_masks = &mut mask_proj[g_rel];
            for i in (0..width).rev() {
                if (local.unit_pivots[i / 64] >> (i % 64)) & 1 != 0 {
                    // Unit pivots are known constants -> zero free-variable mask!
                    continue;
                }
                sym_masks[i] = if (local.pivot_mask[i / 64] >> (i % 64)) & 1 != 0 {
                    let rm = local.masks[i];
                    let m = [
                        (rm[0] ^ if i < 64 { 1u64 << i } else { 0 }) & !local.unit_pivots[0],
                        (rm[1] ^ if (64..128).contains(&i) { 1u64 << (i - 64) } else { 0 }) & !local.unit_pivots[1],
                        (rm[2] ^ if (128..192).contains(&i) { 1u64 << (i - 128) } else { 0 }) & !local.unit_pivots[2],
                        (rm[3] ^ if i >= 192 { 1u64 << (i - 192) } else { 0 }) & !local.unit_pivots[3],
                    ];
                    let mut acc = 0u128;
                    for j in indices(m) {
                        acc ^= sym_masks[j];
                    }
                    acc
                } else {
                    let bit = 1u128 << n_free;
                    n_free += 1;
                    bit
                };
            }
        }

        let mut test_basis = [0u128; RESIDUAL];
        let mut selected_eqs = [0usize; RESIDUAL];
        let mut n_sel = 0usize;
        for (eq_idx, &(ord, _)) in self.pools[batch].equations.iter().enumerate() {
            let mut a = 0u128;
            bridge_terms(count, stride, ord, |g, i| {
                a ^= mask_proj[g - first][i];
            });
            while a != 0 {
                let i = 127 - a.leading_zeros() as usize;
                if test_basis[i] != 0 {
                    a ^= test_basis[i];
                } else {
                    test_basis[i] = a;
                    selected_eqs[n_sel] = eq_idx;
                    n_sel += 1;
                    break;
                }
            }
            if n_sel == missing {
                break;
            }
        }
        if n_sel != missing {
            return false;
        }

        let n_groups = end - first;
        if self.scratch_proj.len() < n_groups {
            self.scratch_proj.resize(n_groups, [[0u64; BODY / 8]; 256]);
        }
        let val_proj = &mut self.scratch_proj[..n_groups];
        for (g_rel, g) in (first..end).enumerate() {
            let local = &self.groups[g];
            let width = (count - g).div_ceil(stride);
            let start = start_of(count, g, stride) * BODY;
            let vals = &mut val_proj[g_rel];
            if local.done {
                for i in 0..width {
                    vals[i] = read_out_block(&self.out, start + i * BODY, len);
                }
            } else {
                for u in indices(local.unit_pivots) {
                    if u < width {
                        vals[u] = read_out_block(&self.out, start + u * BODY, len);
                    }
                }
                for i in (0..width).rev() {
                    if (local.unit_pivots[i / 64] >> (i % 64)) & 1 != 0 {
                        continue;
                    }
                    if (local.pivot_mask[i / 64] >> (i % 64)) & 1 != 0 {
                        let mut m = local.masks[i];
                        let rv = &local.values[i];
                        m[i / 64] ^= 1 << (i % 64);
                        if m == [0; 4] {
                            vals[i] = *rv;
                            continue;
                        }
                        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
                        unsafe {
                            use core::arch::wasm32::*;
                            let vp = rv.as_ptr() as *const v128;
                            let mut v0 = v128_load(vp);
                            let mut v1 = v128_load(vp.add(1));
                            let mut v2 = v128_load(vp.add(2));
                            let mut v3 = v128_load(vp.add(3));
                            let mut v4 = v128_load(vp.add(4));
                            for j in indices(m) {
                                let dp = vals[j].as_ptr() as *const v128;
                                v0 = v128_xor(v0, v128_load(dp));
                                v1 = v128_xor(v1, v128_load(dp.add(1)));
                                v2 = v128_xor(v2, v128_load(dp.add(2)));
                                v3 = v128_xor(v3, v128_load(dp.add(3)));
                                v4 = v128_xor(v4, v128_load(dp.add(4)));
                            }
                            let rp = vals[i].as_mut_ptr() as *mut v128;
                            v128_store(rp, v0);
                            v128_store(rp.add(1), v1);
                            v128_store(rp.add(2), v2);
                            v128_store(rp.add(3), v3);
                            v128_store(rp.add(4), v4);
                        }
                        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
                        {
                            let mut v = *rv;
                            for j in indices(m) {
                                xor(&mut v, &vals[j]);
                            }
                            vals[i] = v;
                        }
                    } else {
                        vals[i] = [0; BODY / 8];
                    }
                }
            }
        }

        let mut reduced = [(0u128, [0u64; BODY / 8]); RESIDUAL];
        for &eq_idx in &selected_eqs[..missing] {
            let (ord, mut v) = self.pools[batch].equations[eq_idx];
            let mut a = 0u128;
            bridge_terms(count, stride, ord, |g, i| {
                a ^= mask_proj[g - first][i];
                xor(&mut v, &self.scratch_proj[g - first][i]);
            });
            while a != 0 {
                let i = 127 - a.leading_zeros() as usize;
                if reduced[i].0 != 0 {
                    a ^= reduced[i].0;
                    xor(&mut v, &reduced[i].1);
                } else {
                    reduced[i] = (a, v);
                    break;
                }
            }
        }

        let mut answers = [[0u64; BODY / 8]; RESIDUAL];
        for i in 0..missing {
            let (mut a, mut v) = reduced[i];
            a ^= 1u128 << i;
            while a != 0 {
                let j = a.trailing_zeros() as usize;
                xor(&mut v, &answers[j]);
                a &= a - 1;
            }
            answers[i] = v;
        }
        self.pools[batch].equations.clear();
        let ans_nibs = missing.div_ceil(4);
        if self.lut_ans.len() < 32 {
            self.lut_ans.resize(32, [[0u64; BODY / 8]; 16]);
        }
        build_lut4(&answers[..missing], &mut self.lut_ans[..ans_nibs]);
        let ans_lo_lut: &[[Block; 16]; 16] = self.lut_ans[..16].try_into().unwrap();
        let ans_hi_lut: &[[Block; 16]; 16] = self.lut_ans[16..32].try_into().unwrap();

        for (g_rel, g) in (first..end).enumerate() {
            if self.groups[g].done {
                continue;
            }
            let unit_saved = self.groups[g].unit_pivots;
            let width = (count - g).div_ceil(stride);
            let missing_g = width - self.groups[g].rank;
            self.groups[g].rank = width;
            self.groups[g].masks.clear();
            self.groups[g].values.clear();
            self.groups[g].done = true;
            self.rank += missing_g;

            let start_sym = start_of(count, g, stride);
            let smasks = &mask_proj[g_rel];
            for i in 0..width {
                if (unit_saved[i / 64] >> (i % 64)) & 1 != 0 {
                    continue; // Already written directly in `self.out`!
                }
                let fm = smasks[i];
                let mut val = self.scratch_proj[g_rel][i];
                if fm != 0 {
                    apply_lut64(&mut val, fm as u64, ans_lo_lut);
                    apply_lut64(&mut val, (fm >> 64) as u64, ans_hi_lut);
                }
                write_out_block(&mut self.out, (start_sym + i) * BODY, len, &val);
            }
            let start_b = start_sym * BODY;
            let end_b = (start_b + width * BODY).min(len);
            let begin = start_b.max(4);
            let mut node = self.crc_tree.len() / 2 + g;
            self.crc_tree[node] = Some((crc(&self.out[begin..end_b]), end_b - begin));
            while node > 1 {
                node /= 2;
                let (Some((a, _na)), Some((b, nb))) =
                    (self.crc_tree[node * 2], self.crc_tree[node * 2 + 1])
                else {
                    break;
                };
                self.crc_tree[node] = Some((combined_crc(a, b, nb), _na + nb));
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deliver(sink: &mut Sink, packet: &[u8; BODY + 16]) -> bool {
        let word = |i| u32::from_le_bytes(packet[i..i + 4].try_into().unwrap());
        crc(&packet[..BODY + 12]) == word(BODY + 12)
            && sink.insert(word(0), word(4) as usize, word(8), &packet[12..12 + BODY])
    }

    #[test]
    fn bounded_generations_reconstruct_large_transfer_with_losses() {
        let original: Vec<_> = (0..32 * 1024 * 1024 + 13)
            .map(|i| mix(i as u32) as u8)
            .collect();
        let source = Source::new(&original, 213);
        let mut sink = Sink::new();
        let count = source.len.div_ceil(BODY);
        for ord in 0..count + count / 2 {
            if ord % 17 == 4 {
                continue;
            }
            let packet = source.packet(ord as u32, 1);
            assert!(deliver(&mut sink, &packet));
            if ord % 257 == 0 {
                assert!(deliver(&mut sink, &packet));
            }
            if sink.done {
                break;
            }
        }
        assert!(sink.done);
        assert_eq!(original, sink.out[4..]);
        assert!(sink
            .groups
            .iter()
            .all(|g| g.rank <= 256 && g.masks.is_empty() && g.values.is_empty()));
    }

    #[test]
    fn shared_repairs_recover_missing_symbols_in_two_generations() {
        let original: Vec<_> = (0..40_000).map(|i| mix(i) as u8).collect();
        let source = Source::new(&original, 600);
        let count = source.len.div_ceil(BODY);
        let stride = count.div_ceil(256);
        assert_eq!(stride, 2);
        let mut sink = Sink::new();
        for ordinal in 2..count {
            assert!(deliver(&mut sink, &source.packet(ordinal as u32, 1)));
        }
        assert_eq!(sink.rank, count - 2);
        for ordinal in count as u32..count as u32 + 50_000 {
            if !bridge(ordinal, count, stride) {
                continue;
            }
            let mut selects = [false; 2];
            bridge_terms(count, stride, ordinal, |g, i| {
                if i == 0 {
                    selects[g] = !selects[g];
                }
            });
            if !selects.iter().any(|&x| x) {
                continue;
            }
            assert!(deliver(&mut sink, &source.packet(ordinal, 1)));
            if sink.done {
                break;
            }
        }
        assert!(sink.done);
        assert_eq!(sink.out[4..], original);
    }

    #[test]
    fn projected_row_space_and_overlapping_tail() {
        let source = Source::new(&[4; BODY * 8 - 4], 27);
        let mut sink = Sink::new();
        for ord in 0..5 {
            assert!(!sink.contains(ord, source.len, 27));
            assert!(deliver(&mut sink, &source.packet(ord, 1)));
            assert!(sink.contains(ord, source.len, 27));
            assert!(!sink.contains(ord, source.len, 28));
        }
        for ord in 8..1000 {
            assert_eq!(
                sink.contains(ord, source.len, 27),
                coefficients(8, ord, 1, 8)[0] < 32
            );
        }
        let mut selected = Vec::new();
        bridge_terms(49 * 250, 49, 49 * 300 + 48, |g, _| selected.push(g));
        assert!(
            selected.contains(&48) && selected.contains(&47) && selected.contains(&(49 - BATCH))
        );
    }

    #[test]
    fn length_and_generation_fields_are_checked_before_allocation() {
        let mut sink = Sink::new();
        assert!(!sink.insert(0, MAX_LEN + 5, 0, &[0; BODY]));
        assert!(!sink.insert(255 << 23, 37, 0, &[0; BODY]));
        assert!(sink.out.is_empty() && sink.groups.is_empty());
        let mut packet = Source::new(b"", 413).packet(0, 1);
        assert!(deliver(&mut sink, &packet) && sink.done);
        packet[12] ^= 1;
        assert!(!deliver(&mut sink, &packet));
    }

    #[test]
    fn soa_dense_before_systematic_eviction_and_deferred_bridges() {
        // Non-multiple of BODY (partial final block), multiple bridge batches, dense-first + systematic eviction.
        let original: Vec<u8> = (0..1_000_003).map(|i| mix(i as u32 ^ 0x9988) as u8).collect();
        let session = 0x2026_1206;
        let source = Source::new(&original, session);
        let count = source.len.div_ceil(BODY);
        let mut sink = Sink::new();
        sink.set_defer_bridges(true);

        // Interleave UV dense packets (ord >= 1<<22) BEFORE systematic Y packets so unit pivots evict dense rows.
        let mut uv_ord = (1u32 << 22) + 1;
        let mut y_ord = 0usize;
        let mut frame = 0usize;
        while !sink.done && frame < 5000 {
            // 48 dense UV packets per frame
            for _ in 0..48 {
                let p = source.packet(uv_ord, 1);
                if sink.should_skip(uv_ord, source.len, session) {
                    assert!(
                        sink.contains(uv_ord, source.len, session),
                        "should_skip must never false-positive"
                    );
                }
                assert!(deliver(&mut sink, &p));
                assert!(sink.should_skip(uv_ord, source.len, session));
                uv_ord += 1;
            }
            // 32 Y packets per frame (dropping every 4th to exercise bridge recovery)
            for _ in 0..32 {
                if y_ord % 4 != 1 {
                    let ord = y_ord as u32;
                    let p = source.packet(ord, 1);
                    if sink.should_skip(ord, source.len, session) {
                        assert!(
                            sink.contains(ord, source.len, session),
                            "should_skip must never false-positive"
                        );
                    }
                    assert!(deliver(&mut sink, &p));
                    assert!(sink.should_skip(ord, source.len, session));
                }
                y_ord += 1;
                if y_ord >= count * 2 {
                    y_ord = count;
                }
            }
            sink.flush_bridges();
            frame += 1;
        }
        assert!(sink.done);
        assert_eq!(sink.out[4..], original);
        assert!(sink
            .groups
            .iter()
            .all(|g| g.done && g.masks.is_empty() && g.values.is_empty()));
    }
}
