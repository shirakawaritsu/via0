use crate::wire::{body_mask, crc, mix, whiten, PACKET};
pub const K: usize = crate::wire::PHY * 8;
pub const N: usize = 1024;
const Z: usize = 32;
const KG: usize = K / Z;
const M: usize = N / Z - KG;
const MAX_DEG: usize = 16;

#[derive(Clone, Copy, Default)]
struct Edge {
    group: usize,
    shift: usize,
}
struct Graph {
    checks: [[Edge; MAX_DEG]; M],
    degrees: [usize; M],
}
fn graph() -> &'static Graph {
    use std::sync::OnceLock;
    static G: OnceLock<Graph> = OnceLock::new();
    G.get_or_init(|| {
        let mut g = Graph {
            checks: [[Edge::default(); MAX_DEG]; M],
            degrees: [0; M],
        };
        let mut used = [[[false; Z]; M]; M];
        for r in 0..M - 1 {
            used[r][r + 1][(7 * (r + 1)) % Z] = true;
        }
        for group in 0..KG {
            let mut placed: Vec<(usize, usize)> = Vec::with_capacity(3);
            for pass in 0..3 {
                let mut best = (usize::MAX, 0, 0);
                for row in 0..M {
                    if placed.iter().any(|&(r, _)| r == row) {
                        continue;
                    }
                    for shift in 0..Z {
                        let cycles = placed
                            .iter()
                            .filter(|&&(r, h)| {
                                if r < row {
                                    used[r][row][(shift + Z - h) % Z]
                                } else {
                                    used[row][r][(h + Z - shift) % Z]
                                }
                            })
                            .count();
                        let weight = mix((group * 7883 + pass * 977 + row * Z + shift) as u32)
                            as usize
                            & 1023;
                        let score = cycles * 65536 + g.degrees[row] * 1024 + weight;
                        if score < best.0 {
                            best = (score, row, shift);
                        }
                    }
                }
                let (_, row, shift) = best;
                for &(r, h) in &placed {
                    if r < row {
                        used[r][row][(shift + Z - h) % Z] = true;
                    } else {
                        used[row][r][(h + Z - shift) % Z] = true;
                    }
                }
                placed.push((row, shift));
                let n = g.degrees[row];
                g.checks[row][n] = Edge { group, shift };
                g.degrees[row] += 1;
            }
        }
        let mut add = |row: usize, group: usize, shift: usize| {
            let j = g.degrees[row];
            g.checks[row][j] = Edge { group, shift };
            g.degrees[row] += 1;
        };

        for r in 0..M {
            if r > 0 {
                add(r, KG + r - 1, 7 * r % Z);
            }
            add(r, KG + r, 0);
        }
        g
    })
}

pub fn packed(packet: &[u8; PACKET]) -> [u32; N / Z] {
    let data = crate::wire::compact(packet);
    let mut words = [0; N / Z];
    for (i, chunk) in data.chunks_exact(4).enumerate() {
        words[i] = u32::from_le_bytes(chunk.try_into().unwrap());
    }
    let g = graph();
    for r in 0..M {
        words[KG + r] = g.checks[r][..g.degrees[r] - 1]
            .iter()
            .fold(0, |x, e| x ^ words[e.group].rotate_right(e.shift as u32));
    }
    words
}

#[allow(dead_code)]
pub fn encoded(packet: &[u8; PACKET]) -> [u8; N] {
    let words = packed(packet);
    std::array::from_fn(|i| ((words[i / Z] >> (i % Z)) & 1) as u8)
}

fn single_bit(syndrome: u32) -> Option<usize> {
    static LUT: std::sync::OnceLock<Vec<(u32, usize)>> = std::sync::OnceLock::new();
    let table = LUT.get_or_init(|| {
        let mut bytes = [0; PACKET - 4];
        let zero = crc(&bytes);
        let mut table = Vec::new();
        for i in 12 * 8..PACKET * 8 {
            let bit = if i / 8 < bytes.len() {
                bytes[i / 8] ^= 1 << (i % 8);
                let v = zero ^ crc(&bytes);
                bytes[i / 8] = 0;
                v
            } else {
                1 << (i % 32)
            };
            table.push((bit, i));
        }
        table.sort_unstable();
        table
    });
    table
        .binary_search_by_key(&syndrome, |&(s, _)| s)
        .ok()
        .map(|n| table[n].1)
}

fn checked_with_code(
    signs: &[u32; N / Z],
    tile: usize,
    header: crate::descriptor::Descriptor,
    repair: bool,
) -> Option<([u8; PACKET], [u32; N / Z])> {
    let mut bytes = [0u8; crate::wire::PHY];
    for (d, bits) in bytes.chunks_exact_mut(4).zip(signs) {
        d.copy_from_slice(&bits.to_le_bytes());
    }
    let mut p = crate::wire::expand(&bytes);
    whiten(&mut p, tile, 2);
    let tag = u32::from_le_bytes(p[..4].try_into().unwrap());
    body_mask(&mut p, tag, tile, 2);
    header.restore(&mut p);
    let syndrome = crc(&p[..PACKET - 4]) ^ u32::from_le_bytes(p[PACKET - 4..].try_into().unwrap());
    if syndrome == 0 {
        return Some((p, *signs));
    }
    if !repair {
        return None;
    }
    let i = single_bit(syndrome)?;
    p[i / 8] ^= 1 << (i % 8);
    let mut wire = p;
    body_mask(&mut wire, tag, tile, 2);
    whiten(&mut wire, tile, 2);
    let coded_words = packed(&wire);
    let mut diffs = 0;
    for g_idx in KG..N / Z {
        diffs += (coded_words[g_idx] ^ signs[g_idx]).count_ones() as usize;
        if diffs > 4 {
            return None;
        }
    }
    Some((p, coded_words))
}

#[inline(always)]
fn decision_bits(group: &[i8; 2 * Z]) -> u32 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let ptr = group.as_ptr();
        let lo = i8x16_bitmask(v128_load(ptr as *const v128)) as u32;
        let hi = i8x16_bitmask(v128_load(ptr.add(16) as *const v128)) as u32;
        lo | (hi << 16)
    }
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    unsafe {
        use std::arch::x86_64::*;
        _mm256_movemask_epi8(_mm256_loadu_si256(group.as_ptr().cast())) as u32
    }
    #[cfg(not(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(target_arch = "x86_64", target_feature = "avx2")
    )))]
    {
        group[..Z]
            .iter()
            .enumerate()
            .fold(0, |v, (bit, &x)| v | (u32::from(x < 0) << bit))
    }
}

#[cfg(any(
    test,
    not(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(target_arch = "x86_64", target_feature = "avx2")
    ))
))]
fn min_sum_iter_scalar(
    g: &Graph,
    belief: &mut [[i8; Z * 2]; N / Z],
    messages: &mut [[[i8; Z]; MAX_DEG]; M],
    extrinsic: &mut [[i8; Z]; MAX_DEG],
) {
    for r in 0..M {
        let degree = g.degrees[r];
        let mut parity = [0i8; Z];
        let mut first = [127i8; Z];
        let mut second = first;
        for j in 0..degree {
            let e = g.checks[r][j];
            let src = &belief[e.group][e.shift..e.shift + Z];
            for z in 0..Z {
                let v = src[z].saturating_sub(messages[r][j][z]).max(-127);
                extrinsic[j][z] = v;
                parity[z] ^= v;
                let a = v.abs();
                second[z] = second[z].min(first[z].max(a));
                first[z] = first[z].min(a);
            }
        }
        for j in 0..degree {
            let e = g.checks[r][j];
            let dst = &mut belief[e.group];
            let vals = &extrinsic[j];
            let out = &mut dst[e.shift..e.shift + Z];
            for z in 0..Z {
                let v = vals[z];
                let low = if v.abs() == first[z] {
                    second[z]
                } else {
                    first[z]
                };
                let magnitude = low - low / 8;
                let sign = (v ^ parity[z]) >> 7;
                let msg = (magnitude ^ sign) - sign;
                messages[r][j][z] = msg;
                out[z] = v.saturating_add(msg);
            }
            let (lo, hi) = dst.split_at_mut(Z);
            lo[..e.shift].copy_from_slice(&hi[..e.shift]);
            hi[e.shift..].copy_from_slice(&lo[e.shift..]);
        }
    }
}

#[inline(always)]
fn min_sum_iter(
    g: &Graph,
    belief: &mut [[i8; Z * 2]; N / Z],
    messages: &mut [[[i8; Z]; MAX_DEG]; M],
    extrinsic: &mut [[i8; Z]; MAX_DEG],
) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let neg127 = i8x16_splat(-127);
        let pos127 = i8x16_splat(127);
        for r in 0..M {
            let degree = g.degrees[r];
            let mut par0 = i8x16_splat(0);
            let mut par1 = i8x16_splat(0);
            let mut fst0 = pos127;
            let mut fst1 = pos127;
            let mut snd0 = pos127;
            let mut snd1 = pos127;
            for j in 0..degree {
                let e = g.checks[r][j];
                let src_ptr = belief[e.group].as_ptr().add(e.shift);
                let msg_ptr = messages[r][j].as_ptr();
                let ext_ptr = extrinsic[j].as_mut_ptr();

                let v0 = i8x16_max(
                    i8x16_sub_sat(
                        v128_load(src_ptr as *const v128),
                        v128_load(msg_ptr as *const v128),
                    ),
                    neg127,
                );
                let v1 = i8x16_max(
                    i8x16_sub_sat(
                        v128_load(src_ptr.add(16) as *const v128),
                        v128_load(msg_ptr.add(16) as *const v128),
                    ),
                    neg127,
                );
                v128_store(ext_ptr as *mut v128, v0);
                v128_store(ext_ptr.add(16) as *mut v128, v1);

                par0 = v128_xor(par0, v0);
                par1 = v128_xor(par1, v1);

                let a0 = i8x16_abs(v0);
                let a1 = i8x16_abs(v1);
                snd0 = i8x16_min(snd0, i8x16_max(fst0, a0));
                fst0 = i8x16_min(fst0, a0);
                snd1 = i8x16_min(snd1, i8x16_max(fst1, a1));
                fst1 = i8x16_min(fst1, a1);
            }
            for j in 0..degree {
                let e = g.checks[r][j];
                let ext_ptr = extrinsic[j].as_ptr();
                let msg_ptr = messages[r][j].as_mut_ptr();
                let dst = &mut belief[e.group];
                let out_ptr = dst.as_mut_ptr().add(e.shift);

                let v0 = v128_load(ext_ptr as *const v128);
                let v1 = v128_load(ext_ptr.add(16) as *const v128);

                let low0 = v128_bitselect(snd0, fst0, i8x16_eq(i8x16_abs(v0), fst0));
                let low1 = v128_bitselect(snd1, fst1, i8x16_eq(i8x16_abs(v1), fst1));

                let mag0 = i8x16_sub(low0, u8x16_shr(low0, 3));
                let mag1 = i8x16_sub(low1, u8x16_shr(low1, 3));

                let sgn0 = i8x16_shr(v128_xor(v0, par0), 7);
                let sgn1 = i8x16_shr(v128_xor(v1, par1), 7);

                let m0 = i8x16_sub(v128_xor(mag0, sgn0), sgn0);
                let m1 = i8x16_sub(v128_xor(mag1, sgn1), sgn1);

                v128_store(msg_ptr as *mut v128, m0);
                v128_store(msg_ptr.add(16) as *mut v128, m1);

                let u0 = i8x16_add_sat(v0, m0);
                let u1 = i8x16_add_sat(v1, m1);
                v128_store(out_ptr as *mut v128, u0);
                v128_store(out_ptr.add(16) as *mut v128, u1);

                let (lo, hi) = dst.split_at_mut(Z);
                lo[..e.shift].copy_from_slice(&hi[..e.shift]);
                hi[e.shift..].copy_from_slice(&lo[e.shift..]);
            }
        }
    }
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    unsafe {
        use std::arch::x86_64::*;
        let neg127 = _mm256_set1_epi8(-127);
        let pos127 = _mm256_set1_epi8(127);
        let mask1f = _mm256_set1_epi8(0x1f);
        let zero = _mm256_setzero_si256();
        for r in 0..M {
            let degree = g.degrees[r];
            let mut par = zero;
            let mut fst = pos127;
            let mut snd = pos127;
            for j in 0..degree {
                let e = g.checks[r][j];
                let src_v = _mm256_loadu_si256(belief[e.group].as_ptr().add(e.shift).cast());
                let msg_v = _mm256_loadu_si256(messages[r][j].as_ptr().cast());
                let v = _mm256_max_epi8(_mm256_subs_epi8(src_v, msg_v), neg127);
                _mm256_storeu_si256(extrinsic[j].as_mut_ptr().cast(), v);
                par = _mm256_xor_si256(par, v);
                let a = _mm256_abs_epi8(v);
                snd = _mm256_min_epi8(snd, _mm256_max_epi8(fst, a));
                fst = _mm256_min_epi8(fst, a);
            }
            for j in 0..degree {
                let e = g.checks[r][j];
                let v = _mm256_loadu_si256(extrinsic[j].as_ptr().cast());
                let eq = _mm256_cmpeq_epi8(_mm256_abs_epi8(v), fst);
                let low = _mm256_blendv_epi8(fst, snd, eq);
                let shr3 = _mm256_and_si256(_mm256_srli_epi16(low, 3), mask1f);
                let mag = _mm256_sub_epi8(low, shr3);
                let sgn = _mm256_cmpgt_epi8(zero, _mm256_xor_si256(v, par));
                let m = _mm256_sub_epi8(_mm256_xor_si256(mag, sgn), sgn);
                _mm256_storeu_si256(messages[r][j].as_mut_ptr().cast(), m);
                let dst = &mut belief[e.group];
                let u = _mm256_adds_epi8(v, m);
                _mm256_storeu_si256(dst.as_mut_ptr().add(e.shift).cast(), u);
                let (lo, hi) = dst.split_at_mut(Z);
                lo[..e.shift].copy_from_slice(&hi[..e.shift]);
                hi[e.shift..].copy_from_slice(&lo[e.shift..]);
            }
        }
    }
    #[cfg(not(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(target_arch = "x86_64", target_feature = "avx2")
    )))]
    {
        min_sum_iter_scalar(g, belief, messages, extrinsic);
    }
}

pub fn decode(
    soft: &[f32; N],
    tile: usize,
    header: crate::descriptor::Descriptor,
) -> Option<[u8; PACKET]> {
    decode_with_code(soft, tile, header).map(|(p, _, _)| p)
}

pub fn decode_with_code(
    soft: &[f32; N],
    tile: usize,
    header: crate::descriptor::Descriptor,
) -> Option<([u8; PACKET], [u32; N / Z], usize)> {
    let g = graph();
    let mut initial_signs = [0u32; N / Z];
    for (i, chunk) in soft.chunks_exact(Z).enumerate() {
        let mut w = 0u32;
        for (bit, &v) in chunk.iter().enumerate() {
            w |= u32::from(v < 0.) << bit;
        }
        initial_signs[i] = w;
    }
    let mut signs = initial_signs;
    if let Some((p, code_words)) = checked_with_code(&signs, tile, header, false) {
        return Some((p, code_words, 0));
    }
    let parity_errors = |s: &[u32; N / Z]| -> u32 {
        let mut total = 0u32;
        for r in 0..M {
            let deg = g.degrees[r];
            let row = &g.checks[r];
            let mut v = 0u32;
            for j in 0..deg {
                let e = row[j];
                v ^= s[e.group].rotate_right(e.shift as u32);
            }
            total += v.count_ones();
        }
        total
    };
    let raw_err = parity_errors(&signs);
    if raw_err == 0 {
        // Valid codeword that failed 0-bit CRC: try 1-bit repair directly without BP iterations!
        if let Some((p, code_words)) = checked_with_code(&signs, tile, header, true) {
            let diff = initial_signs
                .iter()
                .zip(&code_words)
                .map(|(a, b)| (a ^ b).count_ones() as usize)
                .sum();
            return Some((p, code_words, diff));
        }
    }
    let errors = raw_err * 100;
    let erased = if errors > 45 * (M * Z) as u32 {
        soft.iter().filter(|v| **v == 0.).count()
    } else {
        0
    };
    let limit = if erased > N / 40 { 49 } else { 45 };
    if errors > limit * (M * Z) as u32 {
        return None;
    }

    let mut previous = N as u32;
    let mut belief = [[0i8; Z * 2]; N / Z];
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let scale = f32x4_splat(8.0);
        let lo_b = f32x4_splat(-40.0);
        let hi_b = f32x4_splat(40.0);
        for grp in 0..N / Z {
            let base = grp * Z;
            let dst = belief[grp].as_mut_ptr();
            for half in 0..2 {
                let off = base + half * 16;
                let p0 = f32x4_min(f32x4_max(f32x4_mul(v128_load(soft.as_ptr().add(off) as *const v128), scale), lo_b), hi_b);
                let p1 = f32x4_min(f32x4_max(f32x4_mul(v128_load(soft.as_ptr().add(off + 4) as *const v128), scale), lo_b), hi_b);
                let p2 = f32x4_min(f32x4_max(f32x4_mul(v128_load(soft.as_ptr().add(off + 8) as *const v128), scale), lo_b), hi_b);
                let p3 = f32x4_min(f32x4_max(f32x4_mul(v128_load(soft.as_ptr().add(off + 12) as *const v128), scale), lo_b), hi_b);
                let i0 = i32x4_trunc_sat_f32x4(p0);
                let i1 = i32x4_trunc_sat_f32x4(p1);
                let i2 = i32x4_trunc_sat_f32x4(p2);
                let i3 = i32x4_trunc_sat_f32x4(p3);
                let s0 = i16x8_narrow_i32x4(i0, i1);
                let s1 = i16x8_narrow_i32x4(i2, i3);
                let b16 = i8x16_narrow_i16x8(s0, s1);
                v128_store(dst.add(half * 16) as *mut v128, b16);
                v128_store(dst.add(Z + half * 16) as *mut v128, b16);
            }
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for i in 0..N {
            let v = (soft[i] * 8.).clamp(-40., 40.) as i8;
            belief[i / Z][i % Z] = v;
            belief[i / Z][i % Z + Z] = v;
        }
    }

    let mut messages = [[[0i8; Z]; MAX_DEG]; M];
    let mut extrinsic = [[0i8; Z]; MAX_DEG];

    const MAX_ITER: usize = 20;
    for iter in 0..MAX_ITER {
        min_sum_iter(g, &mut belief, &mut messages, &mut extrinsic);

        if iter % 2 == 0 || iter + 1 == MAX_ITER {
            for (i, group) in belief.iter().enumerate() {
                signs[i] = decision_bits(group);
            }
            let failed = parity_errors(&signs);
            if failed <= 5 || iter + 1 == MAX_ITER {
                if let Some((p, code_words)) =
                    checked_with_code(&signs, tile, header, failed <= 5)
                {
                    let diff = initial_signs
                        .iter()
                        .zip(&code_words)
                        .map(|(a, b)| (a ^ b).count_ones() as usize)
                        .sum();
                    return Some((p, code_words, diff));
                }
            }
            if (iter == 0 && failed > 60)
                || (iter == 2 && failed > 41)
                || (iter == 4 && failed > 41)
                || (iter >= 6 && failed > 18 && failed >= previous)
            {
                return None;
            }
            previous = failed;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn min_sum_simd_matches_scalar_bit_exact() {
        let g = graph();
        let mut b_simd = [[0i8; Z * 2]; N / Z];
        let edge_vals: [i8; 8] = [-127, -40, -1, 0, 1, 7, 40, 127];
        for grp in 0..N / Z {
            for z in 0..Z {
                let idx = grp * Z + z;
                let v = if idx < 128 {
                    edge_vals[idx % edge_vals.len()]
                } else {
                    ((mix(idx as u32 ^ 0x51a7_3319) as i32) % 81 - 40) as i8
                };
                b_simd[grp][z] = v;
                b_simd[grp][z + Z] = v;
            }
        }
        let mut b_scalar = b_simd;
        let mut m_simd = [[[0i8; Z]; MAX_DEG]; M];
        let mut m_scalar = m_simd;
        let mut e_simd = [[0i8; Z]; MAX_DEG];
        let mut e_scalar = e_simd;

        for iter in 0..6 {
            min_sum_iter(g, &mut b_simd, &mut m_simd, &mut e_simd);
            min_sum_iter_scalar(g, &mut b_scalar, &mut m_scalar, &mut e_scalar);
            assert_eq!(b_simd, b_scalar, "belief mismatch at iter {iter}");
            assert_eq!(m_simd, m_scalar, "message mismatch at iter {iter}");
            for grp in 0..N / Z {
                let expected = b_scalar[grp][..Z]
                    .iter()
                    .enumerate()
                    .fold(0u32, |v, (bit, &x)| v | (u32::from(x < 0) << bit));
                assert_eq!(decision_bits(&b_simd[grp]), expected);
            }
        }
    }

    #[test]
    fn decode_with_code_handles_clean_noisy_and_corrupt_inputs() {
        let payload: Vec<u8> = (0..4096).map(|i| mix(i as u32) as u8).collect();
        let session = 0x1234_5678;
        let source = crate::fountain::Source::new(&payload, session);
        let desc = crate::descriptor::Descriptor {
            dense: false,
            session,
            lengths: [4, source.len],
        };
        let pkt = source.packet(17, 1);
        let tile = 5usize;
        let mut wire = pkt;
        let tag = u32::from_le_bytes(wire[..4].try_into().unwrap());
        body_mask(&mut wire, tag, tile, 2);
        whiten(&mut wire, tile, 2);
        let words = packed(&wire);
        let bits = encoded(&wire);

        // 1. Clean input: 0-iteration fast path
        let clean: [f32; N] = std::array::from_fn(|i| if bits[i] == 0 { 4.0 } else { -4.0 });
        let (out_pkt, out_words, diff) = decode_with_code(&clean, tile, desc).unwrap();
        assert_eq!(out_pkt, pkt);
        assert_eq!(out_words, words);
        assert_eq!(diff, 0);

        // 2. Noisy input requiring iterative Min-Sum BP recovery
        let mut noisy = clean;
        for k in 0..32 {
            let pos = (k * 31 + 7) % N;
            noisy[pos] = -noisy[pos] * 0.25;
        }
        let (out_pkt2, out_words2, diff2) = decode_with_code(&noisy, tile, desc).unwrap();
        assert_eq!(out_pkt2, pkt);
        assert_eq!(out_words2, words);
        assert_eq!(diff2, 32);

        // 3. Pure noise / corrupted input must fail closed
        let garbage: [f32; N] =
            std::array::from_fn(|i| if mix(i as u32 ^ 0xdeadbeef) & 1 == 0 { 2.0 } else { -2.0 });
        assert!(decode_with_code(&garbage, tile, desc).is_none());
    }
}
