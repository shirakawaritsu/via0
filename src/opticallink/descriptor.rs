use crate::{
    geometry::{Plane, Warp},
    wire::{crc, Layout, MAX_LEN},
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Descriptor {
    pub dense: bool,
    pub session: u32,
    pub lengths: [usize; 2],
}
impl Descriptor {
    fn to_bytes(self) -> [u8; 16] {
        let mut b = [0; 16];
        b[..4].copy_from_slice(&self.session.to_le_bytes());
        for i in 0..2 {
            b[4 + i * 4..8 + i * 4].copy_from_slice(&(self.lengths[i] as u32).to_le_bytes());
        }
        if self.dense {
            b[11] |= 128;
        }
        let sum = crc(&b[..12]);
        b[12..].copy_from_slice(&sum.to_le_bytes());
        b
    }
    fn parse(bits: &[u8; 16]) -> Option<Self> {
        let word = |i| u32::from_le_bytes(bits[i..i + 4].try_into().unwrap());
        let lengths = [word(4) as usize, (word(8) & 0x7fff_ffff) as usize];
        if word(12) != crc(&bits[..12]) || lengths.iter().any(|&v| !(4..=MAX_LEN + 4).contains(&v))
        {
            return None;
        }
        Some(Self {
            dense: bits[11] & 128 != 0,
            session: word(0),
            lengths,
        })
    }
    pub fn restore(self, packet: &mut [u8]) {
        let tag = u32::from_le_bytes(packet[..4].try_into().unwrap());
        packet[4..8].copy_from_slice(&(self.lengths[(tag >> 31) as usize] as u32).to_le_bytes());
        packet[8..12].copy_from_slice(&self.session.to_le_bytes());
    }
}
// Antipodal rails have constant local mean. The complete session descriptor is
// repeated around the perimeter so one occluded corner cannot suppress a field.
fn scan(l: Layout, mut visit: impl FnMut(usize, usize, usize, usize)) {
    let mut sequence = 0;
    for side in 0..4 {
        let length = if side % 2 == 0 { l.w() } else { l.h() };
        for along in (33..length - 33).step_by(4) {
            let bit = (sequence * 83 + 17) % 128;
            sequence += 1;
            visit(side, along, bit, length);
        }
    }
}
fn point(l: Layout, side: usize, along: usize, depth: usize) -> (usize, usize) {
    match side {
        0 => (along, depth),
        1 => (l.w() - 1 - depth, along),
        2 => (along, l.h() - 1 - depth),
        _ => (depth, along),
    }
}
pub fn paint(grid: &mut [u8], l: Layout, header: Descriptor) {
    let bits = header.to_bytes();
    scan(l, |side, a, bit, _| {
        let one = (bits[bit / 8] >> (bit % 8)) & 1 != 0;
        for along in a..a + 4 {
            for (index, span) in [(0, 2..6), (1, 11..15)] {
                for depth in span {
                    let (x, y) = point(l, side, along, depth);
                    grid[y * l.w() + x] = if one == (index == 0) { 48 } else { 0 };
                }
            }
        }
    })
}
#[derive(Default)]
pub struct Reader {
    evidence: Vec<f32>,
}
impl Reader {
    pub fn read(&mut self, im: &Plane, warp: &Warp) -> Option<Descriptor> {
        let l = warp.layout;
        let mut raw = [0.; 128];
        scan(l, |side, a, bit, _| {
            let measure = |d| {
                let (x, y) = point(l, side, a + 1, d);
                let du = if side % 2 == 0 { 1. } else { 0.5 };
                let dv = if side % 2 == 0 { 0.5 } else { 1. };
                let (u, v) = warp.get(x as f64 + du, y as f64 + dv);
                im.at(u, v)
            };
            raw[bit] += (measure(3) - measure(12)).clamp(-100., 100.);
        });
        let decode = |v: &[f32]| {
            let mut bytes = [0; 16];
            for (i, &x) in v.iter().enumerate() {
                bytes[i / 8] |= ((x > 0.) as u8) << (i % 8);
            }
            if let Some(h) = Descriptor::parse(&bytes) {
                return Some(h);
            }
            let mut order = std::array::from_fn::<_, 128, _>(|i| i);
            order.select_nth_unstable_by(9, |a, b| v[*a].abs().total_cmp(&v[*b].abs()));
            for (j, &i) in order[..9].iter().enumerate() {
                bytes[i / 8] ^= 1 << (i % 8);
                if let Some(h) = Descriptor::parse(&bytes) {
                    return Some(h);
                }
                for &k in &order[..j] {
                    bytes[k / 8] ^= 1 << (k % 8);
                    if let Some(h) = Descriptor::parse(&bytes) {
                        return Some(h);
                    }
                    bytes[k / 8] ^= 1 << (k % 8);
                }
                bytes[i / 8] ^= 1 << (i % 8);
            }
            None
        };
        if let Some(h) = decode(&raw) {
            self.evidence.clear();
            self.evidence.extend_from_slice(&raw);
            return Some(h);
        }
        if self.evidence.is_empty() {
            self.evidence = raw.to_vec();
        } else {
            for (v, new) in self.evidence.iter_mut().zip(raw) {
                *v = 0.66 * *v + new;
            }
        }
        decode(&self.evidence)
    }
}
