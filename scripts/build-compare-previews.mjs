import { launchChromium } from './browser.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';

import { createSamplePdfBytes, packBundle } from '../site/sdk/bundle.js';
import { generateQrMatrix } from '../site/sdk/qr.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'site', 'assets');
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// Minimal Pure-JS RGB PNG Encoder (zero external dependencies)
// ---------------------------------------------------------------------------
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
    raw[rowStart] = 0; // filter: None
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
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

function makeCanvas(w, h, bg = [255, 255, 255]) {
  const buf = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = bg[0];
    buf[i * 3 + 1] = bg[1];
    buf[i * 3 + 2] = bg[2];
  }
  const fillRect = (x, y, rw, rh, [r, g, b]) => {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(w, Math.round(x + rw));
    const y1 = Math.min(h, Math.round(y + rh));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const idx = (py * w + px) * 3;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
      }
    }
  };
  return { w, h, buf, fillRect };
}

function xorshift32(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
}

const W = 240;
const H = 160;

// ---------------------------------------------------------------------------
// 1. Single Monochrome Animated QR (ISO/IEC 18004 real encoder via qr.js)
// ---------------------------------------------------------------------------
{
  const c = makeCanvas(W, H, [255, 255, 255]);
  // ~70 bytes -> ISO/IEC 18004 Version 5 (37x37 modules, includes alignment pattern)
  const payload = 'txqr://frame/0014/0080/sha256:8f3b2a9d41e07c551a88d0c4a2e1f93b12c4d5';
  const qr = generateQrMatrix(payload);
  const mod = 3;
  const side = qr.size * mod; // 111x111 integer modules (clean >= 8-module quiet zone)
  const ox = Math.floor((W - side) / 2);
  const oy = Math.floor((H - side) / 2);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[y][x]) {
        c.fillRect(ox + x * mod, oy + y * mod, mod, mod, [18, 20, 24]);
      }
    }
  }
  writeFileSync(resolve(outDir, 'compare-qr.png'), encodeRgbPng(W, H, c.buf));
}

// ---------------------------------------------------------------------------
// 2. Parallel High-Density QR Grid — Decimen (2x2 real ISO/IEC 18004 frames)
// ---------------------------------------------------------------------------
{
  const c = makeCanvas(W, H, [255, 255, 255]);
  const payloads = [
    'decimen://f01/04/a89c1e22b4d90377a5c1f098e3b2471d99aa',
    'decimen://f02/04/77c4e09a12b8d55f31e2c640b8a17d2233bb',
    'decimen://f03/04/51d9f320a7e4b6c819d0f2a384c5e16744cc',
    'decimen://f04/04/e204b8c179d3a5f608e1b4c927d6a03555dd',
  ];
  const matrices = payloads.map(p => generateQrMatrix(p));
  const size = matrices[0].size; // Version 4 (33x33) -> 2px/module = 66x66 each
  const mod = 2;
  const qSide = size * mod;
  const gap = 10;
  const totalW = qSide * 2 + gap;
  const totalH = qSide * 2 + gap;
  const ox = Math.floor((W - totalW) / 2);
  const oy = Math.floor((H - totalH) / 2);

  for (let idx = 0; idx < 4; idx++) {
    const gx = idx % 2;
    const gy = Math.floor(idx / 2);
    const bx = ox + gx * (qSide + gap);
    const by = oy + gy * (qSide + gap);
    const m = matrices[idx].modules;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (m[y][x]) c.fillRect(bx + x * mod, by + y * mod, mod, mod, [18, 20, 24]);
      }
    }
  }
  writeFileSync(resolve(outDir, 'compare-decimen.png'), encodeRgbPng(W, H, c.buf));
}

// ---------------------------------------------------------------------------
// 3. Color + Shape Tile Matrix — libcimbar (Common.cpp Mode B 4-color + Dark anchors)
// ---------------------------------------------------------------------------
{
  const c = makeCanvas(W, H, [0, 0, 0]);
  // Official Mode B RGB colors from sz3/libcimbar Common.cpp (getColor4_enc)
  const PALETTE = [
    [0, 255, 0],     // green
    [0, 255, 255],   // cyan
    [255, 255, 0],   // yellow
    [255, 85, 255],  // magenta
  ];
  // 16 distinct 5x5 high-contrast shape masks (modeled on libcimbar's 4-bit symbol tileset)
  const SHAPES = [
    [0b11111, 0b10001, 0b10101, 0b10001, 0b11111], // hollow box + dot
    [0b11111, 0b11111, 0b11111, 0b11111, 0b11111], // solid block
    [0b11111, 0b10001, 0b10001, 0b10001, 0b11111], // ring
    [0b00100, 0b01110, 0b11111, 0b01110, 0b00100], // diamond
    [0b11000, 0b11100, 0b01110, 0b00111, 0b00011], // diag backslash
    [0b00011, 0b00111, 0b01110, 0b11100, 0b11000], // diag slash
    [0b11111, 0b00100, 0b00100, 0b00100, 0b11111], // I-beam
    [0b10001, 0b10001, 0b11111, 0b10001, 0b10001], // H-shape
    [0b11111, 0b00000, 0b11111, 0b00000, 0b11111], // 3 horiz bars
    [0b10101, 0b10101, 0b10101, 0b10101, 0b10101], // 3 vert bars
    [0b11111, 0b10000, 0b11110, 0b10000, 0b10000], // F-shape
    [0b00100, 0b00100, 0b11111, 0b00100, 0b00100], // plus cross
    [0b11111, 0b11000, 0b11000, 0b11111, 0b11111], // C-notch right
    [0b11111, 0b00011, 0b00011, 0b11111, 0b11111], // notch left
    [0b10001, 0b11011, 0b01110, 0b11011, 0b10001], // X-cross
    [0b11110, 0b10010, 0b11110, 0b10000, 0b10000], // P-shape
  ];

  const cols = 22;
  const rows = 22;
  const step = 6; // 5x5 glyph + 1px black inter-cell gap
  const matW = cols * step - 1; // 131
  const matH = rows * step - 1; // 131
  const ox = Math.floor((W - matW) / 2);
  const oy = Math.floor((H - matH) / 2);
  const rand = xorshift32(0x43494d42);

  // Corner zones reserved for 3 primary anchors + 1 secondary anchor (3x3 cell footprint)
  const inAnchor = (cx, cy) => {
    if (cx < 3 && cy < 3) return true;
    if (cx >= cols - 3 && cy < 3) return true;
    if (cx < 3 && cy >= rows - 3) return true;
    if (cx >= cols - 3 && cy >= rows - 3) return true;
    // Guide bar ticks near midpoints
    if ((cx === 0 || cx === cols - 1) && cy >= 9 && cy <= 12) return true;
    if ((cy === 0 || cy === rows - 1) && cx >= 9 && cx <= 12) return true;
    return false;
  };

  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      if (inAnchor(cx, cy)) continue;
      const color = PALETTE[rand() % PALETTE.length];
      const glyph = SHAPES[rand() % SHAPES.length];
      const gx = ox + cx * step;
      const gy = oy + cy * step;
      for (let py = 0; py < 5; py++) {
        const bits = glyph[py];
        for (let px = 0; px < 5; px++) {
          if ((bits >>> (4 - px)) & 1) {
            c.fillRect(gx + px, gy + py, 1, 1, color);
          }
        }
      }
    }
  }

  // Primary concentric 1:1:4:1:1 anchors on UL, UR, LL (white outer -> black -> white core)
  const drawPrimaryAnchor = (ax, ay) => {
    const s = 17;
    c.fillRect(ax, ay, s, s, [255, 255, 255]);
    c.fillRect(ax + 2, ay + 2, s - 4, s - 4, [0, 0, 0]);
    c.fillRect(ax + 5, ay + 5, s - 10, s - 10, [255, 255, 255]);
  };
  drawPrimaryAnchor(ox, oy);
  drawPrimaryAnchor(ox + matW - 17, oy);
  drawPrimaryAnchor(ox, oy + matH - 17);

  // Secondary smaller anchor on LR (per CimbWriter.cpp)
  const sx = ox + matW - 14;
  const sy = oy + matH - 14;
  c.fillRect(sx, sy, 14, 14, [255, 255, 255]);
  c.fillRect(sx + 2, sy + 2, 10, 10, [0, 0, 0]);
  c.fillRect(sx + 5, sy + 5, 4, 4, [255, 255, 255]);

  // Alignment guide bars along mid-edges
  c.fillRect(ox + 9 * step, oy + 1, 4 * step - 1, 2, [255, 255, 255]);
  c.fillRect(ox + 9 * step, oy + matH - 3, 4 * step - 1, 2, [255, 255, 255]);
  c.fillRect(ox + 1, oy + 9 * step, 2, 4 * step - 1, [255, 255, 255]);
  c.fillRect(ox + matW - 3, oy + 9 * step, 2, 4 * step - 1, [255, 255, 255]);

  writeFileSync(resolve(outDir, 'compare-cimbar.png'), encodeRgbPng(W, H, c.buf));
}

// ---------------------------------------------------------------------------
// 4. ISO/IEC 23634 JAB Code — Official Fraunhofer SIT 8-color & 4-finder spec
// ---------------------------------------------------------------------------
{
  const c = makeCanvas(W, H, [255, 255, 255]);
  // Official jab_default_palette from jabcode/src/jabcode/encoder.h
  const JAB_PALETTE = [
    [0, 0, 0],       // 0: black
    [0, 0, 255],     // 1: blue
    [0, 255, 0],     // 2: green
    [0, 255, 255],   // 3: cyan
    [255, 0, 0],     // 4: red
    [255, 0, 255],   // 5: magenta
    [255, 255, 0],   // 6: yellow
    [255, 255, 255], // 7: white
  ];

  const N = 21; // Version 1 (21x21)
  const DISTANCE_TO_BORDER = 4;
  const FP0_CORE = 0, FP1_CORE = 0, FP2_CORE = 6, FP3_CORE = 3;
  const matrix = Array.from({ length: N }, () => new Int8Array(N).fill(-1));

  // Port exact finder pattern loop from Fraunhofer jabcode/src/jabcode/encoder.c
  for (let k = 2; k >= 0; k--) {
    const fp0Color = (k % 2) ? FP3_CORE : FP0_CORE; // black / cyan
    const fp1Color = (k % 2) ? FP2_CORE : FP1_CORE; // black / yellow
    const fp2Color = (k % 2) ? FP1_CORE : FP2_CORE; // yellow / black
    const fp3Color = (k % 2) ? FP0_CORE : FP3_CORE; // cyan / black
    for (let i = 0; i <= k; i++) {
      for (let j = 0; j <= k; j++) {
        if (i === k || j === k) {
          // Upper-Left (FP0)
          matrix[DISTANCE_TO_BORDER - (i + 1)][DISTANCE_TO_BORDER - j - 1] = fp0Color;
          matrix[DISTANCE_TO_BORDER + (i - 1)][DISTANCE_TO_BORDER + j - 1] = fp0Color;
          // Upper-Right (FP1)
          matrix[DISTANCE_TO_BORDER - (i + 1)][N - (DISTANCE_TO_BORDER - 1) - j - 1] = fp1Color;
          matrix[DISTANCE_TO_BORDER + (i - 1)][N - (DISTANCE_TO_BORDER - 1) + j - 1] = fp1Color;
          // Lower-Right (FP2)
          matrix[N - DISTANCE_TO_BORDER + i][N - (DISTANCE_TO_BORDER - 1) - j - 1] = fp2Color;
          matrix[N - DISTANCE_TO_BORDER - i][N - (DISTANCE_TO_BORDER - 1) + j - 1] = fp2Color;
          // Lower-Left (FP3)
          matrix[N - DISTANCE_TO_BORDER + i][DISTANCE_TO_BORDER - j - 1] = fp3Color;
          matrix[N - DISTANCE_TO_BORDER - i][DISTANCE_TO_BORDER + j - 1] = fp3Color;
        }
      }
    }
  }

  // Deterministic 8-color payload modules (leaving white finder/data contrast clean)
  const rand = xorshift32(0x4a414231);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (matrix[y][x] === -1) {
        matrix[y][x] = rand() % 8;
      }
    }
  }

  const mod = 6; // 21 * 6 = 126px
  const side = N * mod;
  const ox = Math.floor((W - side) / 2);
  const oy = Math.floor((H - side) / 2);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      c.fillRect(ox + x * mod, oy + y * mod, mod, mod, JAB_PALETTE[matrix[y][x]]);
    }
  }
  writeFileSync(resolve(outDir, 'compare-jab.png'), encodeRgbPng(W, H, c.buf));
}

// ---------------------------------------------------------------------------
// 5. via0 Gen-5 — Real OpticalLink BinaryEncoder (mode: 'turbo') output
// ---------------------------------------------------------------------------
{
  const wasmSrc = readFileSync(resolve(root, 'site', 'sdk', 'optical-wasm.js'), 'utf8');
  const sdkSrc = readFileSync(resolve(root, 'site', 'sdk', 'opticallink.js'), 'utf8');
  vm.runInThisContext(wasmSrc);
  vm.runInThisContext(sdkSrc);

  const pdf = createSamplePdfBytes();
  const { packet } = await packBundle([
    { name: 'via0-sample.pdf', type: 'application/pdf', bytes: pdf },
  ]);
  const enc = new globalThis.OpticalLink.BinaryEncoder(packet, { mode: 'turbo', displayFps: 60 });
  enc.nextPixels();
  const px = enc.nextPixels(); // real active optical frame
  const sw = enc.width;
  const sh = enc.height;

  // Tightly frame inside 240x160 dark bezel (#121418) via box-filter area averaging
  const c = makeCanvas(W, H, [18, 20, 24]);
  const dw = 232;
  const dh = Math.round(dw * sh / sw); // 154px (matches 1632:1080 aspect)
  const ox = Math.floor((W - dw) / 2);
  const oy = Math.floor((H - dh) / 2);

  for (let dy = 0; dy < dh; dy++) {
    const sy0 = Math.floor(dy * sh / dh);
    const sy1 = Math.max(sy0 + 1, Math.floor((dy + 1) * sh / dh));
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = Math.floor(dx * sw / dw);
      const sx1 = Math.max(sx0 + 1, Math.floor((dx + 1) * sw / dw));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const p = (sy * sw + sx) * 4;
          r += px[p];
          g += px[p + 1];
          b += px[p + 2];
          n++;
        }
      }
      c.fillRect(ox + dx, oy + dy, 1, 1, [Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
    }
  }
  enc.close();
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const webp = await page.evaluate(async png => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      return canvas.toDataURL('image/webp', 0.92);
    }, encodeRgbPng(W, H, c.buf).toString('base64'));
    if (!webp.startsWith('data:image/webp;base64,')) throw new Error('WebP encoder unavailable');
    writeFileSync(resolve(outDir, 'compare-via0.webp'), Buffer.from(webp.split(',')[1], 'base64'));
  } finally { await browser.close(); }
}

console.log('Generated 5 illustrative comparison previews (240x160) in site/assets/');
