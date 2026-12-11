use std::sync::OnceLock;

pub const BODY: usize = 80;
pub const PACKET: usize = BODY + 16;
pub const PHY: usize = BODY + 8;
pub fn compact(p: &[u8]) -> [u8; PHY] {
    let mut out = [0; PHY];
    out[..4].copy_from_slice(&p[..4]);
    out[4..].copy_from_slice(&p[12..]);
    out
}
pub fn expand(p: &[u8; PHY]) -> [u8; PACKET] {
    let mut out = [0; PACKET];
    out[..4].copy_from_slice(&p[..4]);
    out[12..].copy_from_slice(&p[4..]);
    out
}
pub const MAX_LEN: usize = 40 * 1024 * 1024;
pub const TILE: usize = 38;
pub const BORDER: usize = 16;

pub fn mix(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x21f0aaad);
    x ^= x >> 15;
    x = x.wrapping_mul(0x735a2d97);
    x ^ (x >> 15)
}

// Slicing-by-8 bit-exact reflected CRC-32 (IEEE 802.3, 0xedb88320).
pub fn crc(bytes: &[u8]) -> u32 {
    static LUT8: OnceLock<[[u32; 256]; 8]> = OnceLock::new();
    let t = LUT8.get_or_init(|| {
        let mut tables = [[0u32; 256]; 8];
        for i in 0..256 {
            let mut x = i as u32;
            for _ in 0..8 {
                x = (x >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(x & 1));
            }
            tables[0][i] = x;
        }
        for k in 1..8 {
            for i in 0..256 {
                let prev = tables[k - 1][i];
                tables[k][i] = tables[0][(prev & 0xff) as usize] ^ (prev >> 8);
            }
        }
        tables
    });
    let mut c = !0u32;
    let mut chunks = bytes.chunks_exact(8);
    for ch in &mut chunks {
        let lo = u32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]) ^ c;
        let hi = u32::from_le_bytes([ch[4], ch[5], ch[6], ch[7]]);
        c = t[7][(lo & 0xff) as usize]
            ^ t[6][((lo >> 8) & 0xff) as usize]
            ^ t[5][((lo >> 16) & 0xff) as usize]
            ^ t[4][(lo >> 24) as usize]
            ^ t[3][(hi & 0xff) as usize]
            ^ t[2][((hi >> 8) & 0xff) as usize]
            ^ t[1][((hi >> 16) & 0xff) as usize]
            ^ t[0][(hi >> 24) as usize];
    }
    for &b in chunks.remainder() {
        c = t[0][((c as u8) ^ b) as usize] ^ (c >> 8);
    }
    !c
}

pub fn whiten(packet: &mut [u8], tile: usize, lane: usize) {
    let salt = ((tile * 2 + lane + 1) as u32).wrapping_mul(0x9e3779b9);
    let header_mask = mix(salt).to_le_bytes();
    for i in 0..4 {
        packet[i] ^= header_mask[i];
    }
}
pub fn body_mask(packet: &mut [u8], ordinal: u32, tile: usize, lane: usize) {
    let salt = mix(ordinal ^ ((tile * 2 + lane + 1) as u32).wrapping_mul(0x85ebca6b));
    for (i, word) in packet[4..].chunks_mut(4).enumerate() {
        let mask = mix(salt.wrapping_add(i as u32)).to_le_bytes();
        for (a, b) in word.iter_mut().zip(mask) {
            *a ^= b;
        }
    }
}
#[derive(Clone, Copy)]
pub struct Layout {
    pub dense: bool,
    pub nx: usize,
    pub ny: usize,
}
impl Layout {
    pub fn new(wide: bool) -> Self {
        if wide {
            Self {
                dense: false,
                nx: 16,
                ny: 9,
            }
        } else {
            Self {
                dense: false,
                nx: 10,
                ny: 10,
            }
        }
    }
    pub fn coarse(self) -> bool {
        self.nx == self.ny
    }
    pub fn w(self) -> usize {
        2 * BORDER + self.nx * TILE
    }
    pub fn h(self) -> usize {
        2 * BORDER + self.ny * TILE
    }
    pub fn corners(self) -> [(f64, f64); 4] {
        let (w, h) = (self.w() as f64, self.h() as f64);
        [
            (16., 16.),
            (w - 16., 16.),
            (w - 16., h - 16.),
            (16., h - 16.),
        ]
    }
    pub fn nodes(self) -> impl Iterator<Item = (f64, f64)> {
        (0..=self.ny).flat_map(move |y| {
            (0..=self.nx).map(move |x| ((BORDER + x * TILE) as f64, (BORDER + y * TILE) as f64))
        })
    }
}

pub fn strip_origin(index: usize, k: usize) -> (usize, usize) {
    let q = index * 32 + k;
    let col = q % 48;
    (
        if col == 0 {
            BORDER + 16 * TILE - 3
        } else {
            BORDER + col / 3 * TILE + (col % 3) * 2 - 3
        },
        BORDER + q / 48 * TILE + 3,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn crc_bitwise(bytes: &[u8]) -> u32 {
        let mut c = !0u32;
        for &b in bytes {
            c ^= b as u32;
            for _ in 0..8 {
                c = (c >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(c & 1));
            }
        }
        !c
    }

    #[test]
    fn slicing_by_8_matches_bitwise_crc32() {
        assert_eq!(crc(b""), crc_bitwise(b""));
        assert_eq!(crc(b"123456789"), 0xcbf43926);
        for &len in &[1usize, 3, 7, 8, 9, 15, 16, 17, 63, 64, 65, 92, 1024, 4097] {
            let buf: Vec<u8> = (0..len).map(|i| mix(i as u32 ^ len as u32) as u8).collect();
            assert_eq!(crc(&buf), crc_bitwise(&buf), "CRC mismatch for len={len}");
        }
    }
}
