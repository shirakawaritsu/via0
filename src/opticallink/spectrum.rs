//! Spatially resolved binary base and antipodal high-refresh detail.
//! Each 32×32 codeword occupies a tile, with one bit per projected cell.
use crate::{descriptor::Descriptor, wire::*};

pub fn code(mut p: [u8; PACKET], tile: usize) -> [u32; 32] {
    let tag = u32::from_le_bytes(p[..4].try_into().unwrap());
    body_mask(&mut p, tag, tile, 2);
    whiten(&mut p, tile, 2);
    crate::ldpc::packed(&p)
}

const SIDE: usize = TILE;
pub fn slice(
    field: &[f32],
    gain: f32,
    tile: usize,
    header: Descriptor,
    invalid: &mut usize,
) -> Option<[u8; PACKET]> {
    pinned(field, gain, tile, header, invalid, None)
}
pub fn pinned(
    field: &[f32],
    gain: f32,
    tile: usize,
    header: Descriptor,
    invalid: &mut usize,
    ord: Option<u32>,
) -> Option<[u8; PACKET]> {
    pinned_with_code(field, gain, tile, header, invalid, ord).map(|(p, _)| p)
}
pub fn pinned_with_code(
    field: &[f32],
    gain: f32,
    tile: usize,
    header: Descriptor,
    invalid: &mut usize,
    ord: Option<u32>,
) -> Option<([u8; PACKET], [u32; 32])> {
    let mut soft = [0.; 1024];
    for j in 0..32 {
        let src = &field[(j + 3) * SIDE + 3..(j + 3) * SIDE + 35];
        let dst = &mut soft[j * 32..(j + 1) * 32];
        for i in 0..32 {
            dst[i] = src[i] * gain;
        }
    }
    let mut raw_tag_signs = None;
    if let Some((layer, ord_val)) = ord.map(|o| ((o >> 31) as usize, o & crate::fountain::ORD_MASK))
    {
        let mut tag =
            crate::fountain::packet_tag(ord_val, header.lengths[layer], layer).to_le_bytes();
        whiten(&mut tag, tile, 2);
        let signs = u32::from_le_bytes(tag);
        let expected = |i: usize| if (signs >> i) & 1 == 0 { 1. } else { -1. };
        let correlation = (0..32).map(|i| soft[i] * expected(i)).sum::<f32>();
        if correlation > 0.5 * soft[..32].iter().map(|v| v.abs()).sum::<f32>() {
            let mut orig = 0u32;
            for i in 0..32 {
                orig |= u32::from(soft[i] < 0.) << i;
                soft[i] = 12. * expected(i);
            }
            raw_tag_signs = Some(orig);
        }
    }
    let (packet, code_words, diff) = crate::ldpc::decode_with_code(&soft, tile, header)?;
    if let Some(orig0) = raw_tag_signs {
        // Restore exact raw symbol error count on the 32 pinned tag bits as well
        let pinned_signs0 = (0..32).fold(0u32, |a, i| a | (u32::from(soft[i] < 0.) << i));
        let fixed_diff = diff - (pinned_signs0 ^ code_words[0]).count_ones() as usize
            + (orig0 ^ code_words[0]).count_ones() as usize;
        *invalid += fixed_diff;
    } else {
        *invalid += diff;
    }
    Some((packet, code_words))
}
