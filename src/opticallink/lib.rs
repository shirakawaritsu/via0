mod chroma;
mod descriptor;
mod encoder;
mod envelope;
mod filter_table;
mod fountain;
mod geometry;
mod ldpc;
mod receiver;
mod spectrum;
mod wire;
use encoder::Encoder;
use receiver::Receiver;
use std::slice;
use wire::MAX_LEN;

#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    if size > MAX_LEN {
        return std::ptr::null_mut();
    }
    Box::into_raw(vec![0u8; size].into_boxed_slice()) as *mut u8
}
#[no_mangle]
pub unsafe extern "C" fn release(ptr: *mut u8, size: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, size)))
    }
}
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        slice::from_raw_parts(ptr, len)
    }
}
#[no_mangle]
pub unsafe extern "C" fn encoder_new(
    p: *const u8,
    np: usize,
    f: *const u8,
    nf: usize,
    wide: u32,
    nonce: u32,
) -> *mut Encoder {
    if np > MAX_LEN || nf > MAX_LEN {
        return std::ptr::null_mut();
    }
    Box::into_raw(Box::new(Encoder::new(
        bytes(p, np),
        bytes(f, nf),
        wide != 0,
        nonce,
    )))
}
#[no_mangle]
pub extern "C" fn set_fast(enc: &mut Encoder, fast: u32) {
    enc.set_hz(match fast {
        0 => 60,
        1 => 120,
        hz => hz.clamp(60, 1000),
    })
}
#[no_mangle]
pub unsafe extern "C" fn set_final(enc: &mut Encoder, p: *const u8, n: usize) -> bool {
    if n > MAX_LEN || p.is_null() {
        return false;
    }
    enc.finish(bytes(p, n));
    true
}
#[no_mangle]
pub unsafe extern "C" fn draw(enc: &mut Encoder, p: *mut u8, n: usize) {
    enc.draw(slice::from_raw_parts_mut(p, n))
}
#[no_mangle]
pub unsafe extern "C" fn encoder_free(p: *mut Encoder) {
    drop(Box::from_raw(p));
}
#[no_mangle]
pub extern "C" fn decoder_new() -> *mut Receiver {
    Box::into_raw(Box::new(Receiver::new()))
}
#[no_mangle]
pub unsafe extern "C" fn decoder_free(p: *mut Receiver) {
    drop(Box::from_raw(p));
}
#[no_mangle]
pub unsafe extern "C" fn push(
    rx: &mut Receiver,
    p: *const u8,
    n: usize,
    w: usize,
    h: usize,
    stride: usize,
    ts: f64,
) {
    if !(16..=8192).contains(&w)
        || !(16..=8192).contains(&h)
        || stride < w
        || stride > 32768
        || n < (h - 1) * stride + w
    {
        return;
    }
    rx.push(
        geometry::Plane {
            data: bytes(p, n),
            w,
            h,
            stride,
        },
        ts,
    );
}
#[no_mangle]
pub extern "C" fn stat(rx: &Receiver, which: usize) -> usize {
    match which {
        0 => rx.hits,
        1 => rx.tiles,
        2 => rx.invalid,
        3 => rx.attempted,
        4 => rx.layers.iter().map(|l| l.rank).sum(),
        5 => rx
            .layers
            .iter()
            .filter_map(|l| l.key.map(|k| k.0.div_ceil(wire::BODY).max(1)))
            .sum(),
        6 => rx.attempted / 1024 + rx.color.attempted,
        7 | 8 => rx.layers[which - 7].key.map_or(0, |k| k.0 - 4),
        9 | 10 => rx.layers[which - 9]
            .out
            .get(..4)
            .map_or(0, |b| u32::from_le_bytes(b.try_into().unwrap()) as usize),
        11 | 12 => rx.layers[which - 11].done as usize,
        13 => wire::BODY,
        14 => rx.session.unwrap_or(0) as usize,
        15 => rx.session.is_some() as usize,
        16 => rx.descriptor.is_some() as usize,
        _ => 0,
    }
}
#[no_mangle]
pub extern "C" fn result(rx: &Receiver, layer: usize) -> *const u8 {
    rx.layers
        .get(layer)
        .filter(|l| l.done)
        .map_or(std::ptr::null(), |l| l.out[4..].as_ptr())
}
#[no_mangle]
pub extern "C" fn corner(rx: &Receiver, k: usize) -> f64 {
    rx.warp.as_ref().map_or(0., |w| {
        let (a, b) = w.layout.corners()[(k / 2) % 4];
        let p = w.get(a, b);
        if k % 2 == 0 {
            p.0
        } else {
            p.1
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn draw_rgba(enc: &mut Encoder, p: *mut u8, n: usize) {
    enc.draw(slice::from_raw_parts_mut(p, n))
}
#[no_mangle]
pub unsafe extern "C" fn draw_rgb(enc: &mut Encoder, p: *mut u8, n: usize) {
    enc.draw(slice::from_raw_parts_mut(p, n))
}
#[no_mangle]
pub unsafe extern "C" fn push_uv(
    rx: &mut Receiver,
    p: *const u8,
    n: usize,
    w: usize,
    h: usize,
    stride: usize,
    yp: *const u8,
    yn: usize,
    ys: usize,
) {
    if w < 2
        || h < 2
        || w > 4096
        || h > 4096
        || stride < w * 2
        || stride > 32768
        || n < (h - 1) * stride + w * 2
    {
        return;
    }
    let y = if !yp.is_null() && ys >= 2 * w && ys <= 32768 && yn >= (2 * h - 1) * ys + 2 * w {
        Some(geometry::Plane {
            data: bytes(yp, yn),
            w: 2 * w,
            h: 2 * h,
            stride: ys,
        })
    } else {
        None
    };
    rx.push_color(chroma::UV {
        y,
        data: bytes(p, n),
        w,
        h,
        stride,
        planar: None,
        scale: (0.5, 0.5),
    });
}

#[no_mangle]
pub unsafe extern "C" fn push_planar(
    rx: &mut Receiver,
    yp: *const u8,
    yn: usize,
    w: usize,
    h: usize,
    ys: usize,
    up: *const u8,
    un: usize,
    us: usize,
    vp: *const u8,
    vn: usize,
    vs: usize,
    sx: usize,
    sy: usize,
) {
    if !(16..=8192).contains(&w)
        || !(16..=8192).contains(&h)
        || !(1..=2).contains(&sx)
        || !(1..=2).contains(&sy)
    {
        return;
    }
    let cw = w.div_ceil(sx);
    let ch = h.div_ceil(sy);
    let valid = |p: *const u8, n: usize, stride: usize, width: usize, height: usize| {
        !p.is_null() && stride >= width && stride <= 32768 && n >= (height - 1) * stride + width
    };
    if !valid(yp, yn, ys, w, h) || !valid(up, un, us, cw, ch) || !valid(vp, vn, vs, cw, ch) {
        return;
    }
    let y = Some(geometry::Plane {
        data: bytes(yp, yn),
        w,
        h,
        stride: ys,
    });
    let uv = chroma::UV {
        y,
        data: bytes(up, un),
        planar: Some((bytes(vp, vn), vs)),
        stride: us,
        w: cw,
        h: ch,
        scale: (1. / sx as f64, 1. / sy as f64),
    };
    rx.push_color(uv);
}
