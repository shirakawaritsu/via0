import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'site', 'assets');
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = data.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + len)), 8 + len);
  return out;
}

function encodeRgbPng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderSiteLogoIcon(size, unit, offset) {
  const buf = new Uint8Array(size * size * 3);
  const fillRect = (x, y, rw, rh, [r, g, b]) => {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(size, Math.round(x + rw));
    const y1 = Math.min(size, Math.round(y + rh));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const idx = (py * size + px) * 3;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
      }
    }
  };

  // White canvas + 16x16 site logo geometry: outer 2u stroke (#121316) at [1..15), inner 4u blue core (#1F5FD1) at [6..10)
  fillRect(0, 0, size, size, [255, 255, 255]);
  fillRect(offset + unit, offset + unit, 14 * unit, 14 * unit, [18, 19, 22]);
  fillRect(offset + 3 * unit, offset + 3 * unit, 10 * unit, 10 * unit, [255, 255, 255]);
  fillRect(offset + 6 * unit, offset + 6 * unit, 4 * unit, 4 * unit, [31, 95, 209]);
  return encodeRgbPng(size, size, buf);
}

writeFileSync(resolve(outDir, 'icon-192.png'), renderSiteLogoIcon(192, 8, 32));
writeFileSync(resolve(outDir, 'icon-512.png'), renderSiteLogoIcon(512, 22, 80));
console.log('Generated site/assets/icon-192.png and site/assets/icon-512.png matching 16x16 site logo');
