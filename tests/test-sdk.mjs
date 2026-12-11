import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  bytesToHex,
  createSamplePdfBytes,
  createSamplePdfWithJpegBytes,
  createSampleWavBytes,
  estimateTransferTime,
  inspectImageHeader,
  measureBundle,
  packBundle,
  safeMimeType,
  sanitizeFilename,
  sha256Bytes,
  unpackBundle,
} from '../site/sdk/bundle.js';
import { generateQrMatrix, renderQrSvg } from '../site/sdk/qr.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 1. Verify SHA-256 against Node crypto (both WebCrypto and pure-JS fallback!)
{
  const msg = new TextEncoder().encode('via0-zero-server-optical-test-1234567890-日本語');
  const expected = createHash('sha256').update(msg).digest('hex');
  const actualWeb = bytesToHex(await sha256Bytes(msg));
  assert.equal(actualWeb, expected, 'WebCrypto SHA-256 mismatch');

  // Force pure-JS fallback by temporarily hiding subtle
  const origCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
  try {
    const actualFallback = bytesToHex(await sha256Bytes(msg));
    assert.equal(actualFallback, expected, 'Pure-JS fallback SHA-256 mismatch');
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: origCrypto, configurable: true });
  }
  console.log('PASS [1/6] SHA-256 WebCrypto & pure-JS HTTP fallback match Node crypto');
}

// 2. Verify security boundaries: sanitizeFilename (Bidi/trailing dots), deduplication, safeMimeType, 40MiB cap, image bomb & missing SHA-256 fail-closed
{
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('C:\\Users\\secret\\.env'), 'env');
  assert.equal(sanitizeFilename('...'), 'file-01.bin');
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFilename('CON.txt. '), '_CON.txt');
  assert.equal(sanitizeFilename('evil.html.'), 'evil.html');
  assert.equal(sanitizeFilename('payload.exe... '), 'payload.exe');
  assert.equal(sanitizeFilename('photo\u202Egnp.exe'), 'photognp.exe');
  assert.equal(sanitizeFilename('\u200Bscript.js\uFEFF'), 'script.js');

  assert.equal(safeMimeType('text/html', 'evil.html'), 'application/octet-stream');
  assert.equal(safeMimeType('text/html', 'evil.html.'), 'application/octet-stream');
  assert.equal(safeMimeType('image/svg+xml', 'xss.svg'), 'application/octet-stream');
  assert.equal(safeMimeType('image/png', 'script.js'), 'application/octet-stream');
  assert.equal(safeMimeType('image/png', 'payload.exe.'), 'application/octet-stream');
  assert.equal(safeMimeType('image/avif', 'bomb.avif'), 'application/octet-stream');
  assert.equal(safeMimeType('image/heic', 'photo.heic'), 'application/octet-stream');
  assert.equal(safeMimeType('image/jpeg', 'photo.jpg'), 'image/jpeg');

  // Construct minimal PNG header with bomb dimensions (30000 x 30000)
  const bombPng = new Uint8Array(32);
  bombPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(bombPng.buffer);
  dv.setUint32(16, 30000, false);
  dv.setUint32(20, 30000, false);
  const info = inspectImageHeader(bombPng);
  assert.equal(info.safe, false, 'Bomb PNG must be flagged unsafe');
  await assert.rejects(() => packBundle([{ name: 'bomb.png', type: 'image/png', bytes: bombPng }]), /安全上限/);

  // [H-3] Verify total packet length (header + body + magic + digest) cannot exceed 40 MiB
  const nearMax = new Uint8Array(40 * 1024 * 1024 - 100);
  await assert.rejects(() => packBundle([{ name: 'huge.bin', type: 'application/octet-stream', bytes: nearMax }]), /上限/);

  // [H-4] Verify forged VIA0B1 packet with omitted per-file sha256 fails closed
  const magic = new Uint8Array([0x56, 0x49, 0x41, 0x30, 0x42, 0x31, 0x00, 0x01]);
  const makeCraftedPacket = async (hdrObj, body) => {
    const hdr = new TextEncoder().encode(JSON.stringify(hdrObj));
    const withoutDigest = new Uint8Array(magic.length + 4 + hdr.length + body.length);
    withoutDigest.set(magic, 0);
    new DataView(withoutDigest.buffer).setUint32(magic.length, hdr.length, true);
    withoutDigest.set(hdr, magic.length + 4);
    withoutDigest.set(body, magic.length + 4 + hdr.length);
    const digest = await sha256Bytes(withoutDigest);
    const pkt = new Uint8Array(withoutDigest.length + 32);
    pkt.set(withoutDigest, 0);
    pkt.set(digest, withoutDigest.length);
    return pkt;
  };
  const body = new TextEncoder().encode('hello');
  const bodyHash = bytesToHex(await sha256Bytes(body));
  const missingShaPkt = await makeCraftedPacket({
    v: 1, kind: 'files', createdAt: Date.now(), totalBytes: body.length,
    files: [{ name: 'a.txt', type: 'text/plain', size: body.length }],
  }, body);
  await assert.rejects(() => unpackBundle(missingShaPkt), /SHA-256/);

  // [H-4] Verify forged image/png with non-PNG garbage bytes fails closed (previewSafe === false, downgraded MIME)
  const fakeImgPkt = await makeCraftedPacket({
    v: 1, kind: 'photos', createdAt: Date.now(), totalBytes: body.length,
    files: [{ name: 'corrupt.png', type: 'image/png', size: body.length, sha256: bodyHash }],
  }, body);
  const unpackedFake = await unpackBundle(fakeImgPkt);
  assert.equal(unpackedFake.files[0].previewSafe, false, 'Uninspectable image must set previewSafe=false');
  assert.equal(unpackedFake.files[0].type, 'application/octet-stream', 'Uninspectable image MIME must downgrade');

  // [L] Duplicate filename deduplication
  const dupPack = await packBundle([
    { name: 'note.txt', type: 'text/plain', bytes: body },
    { name: 'note.txt', type: 'text/plain', bytes: body },
  ]);
  const dupUnpack = await unpackBundle(dupPack.packet);
  assert.equal(dupUnpack.files[0].name, 'note.txt');
  assert.equal(dupUnpack.files[1].name, 'note (2).txt');

  console.log('PASS [2/6] Filename Bidi/trailing-dot/dedup, 40MiB cap, XSS/AVIF downgrade, missing SHA-256 & image bomb fail-closed checks');
}

// 3. Multi-file VIA0B1 pack/unpack + tamper detection (fail-closed)
{
  const validPng = new Uint8Array(32);
  validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  new DataView(validPng.buffer).setUint32(16, 1280, false);
  new DataView(validPng.buffer).setUint32(20, 720, false);

  const pdf = createSamplePdfBytes();
  const pdfImg = createSamplePdfWithJpegBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), 1654, 2339);
  const wav = createSampleWavBytes();
  assert.ok(new TextDecoder().decode(pdf.subarray(0, 8)).startsWith('%PDF-1.4'));
  assert.ok(new TextDecoder().decode(pdfImg.subarray(0, 8)).startsWith('%PDF-1.4'));
  assert.ok(new TextDecoder().decode(pdfImg).includes('/DCTDecode'));
  assert.ok(new TextDecoder().decode(wav.subarray(0, 4)) === 'RIFF');
  assert.ok(wav.length > 1_500_000, `Expected ~1.7MB stereo sample WAV, got ${wav.length} B`);

  const { packet, header } = await packBundle([
    { name: 'screen_01.png', type: 'image/png', bytes: validPng },
    { name: 'ticket.pdf', type: 'application/pdf', bytes: pdf },
    { name: 'chime.wav', type: 'audio/wav', bytes: wav },
  ]);
  assert.equal(header.files.length, 3);

  const unpacked = await unpackBundle(packet);
  assert.equal(unpacked.files.length, 3);
  assert.deepEqual(unpacked.files[1].bytes, pdf);
  assert.deepEqual(unpacked.files[2].bytes, wav);
  assert.equal(unpacked.files[0].width, 1280);
  assert.equal(unpacked.files[0].height, 720);

  // Flip 1 bit in payload -> must fail closed!
  const tampered = packet.slice();
  tampered[Math.floor(tampered.length / 2)] ^= 0x01;
  await assert.rejects(() => unpackBundle(tampered), /SHA-256/);
  console.log('PASS [3/6] VIA0B1 multi-file pack/unpack + 1-bit tamper fail-closed check');
}

// Preflight must match the wire size, including Unicode, duplicate names and digests.
{
  const item = bytes => ({ name: '原稿.txt', type: 'text/plain', bytes });
  const entries = [item(new Uint8Array(12)), item(new Uint8Array(33))];
  assert.equal(measureBundle(entries), (await packBundle(entries)).packet.length);
  assert.throws(() => measureBundle(Array(65).fill(entries[0])), /64/);
  const limit = 40 * 1024 * 1024;
  const data = new Uint8Array(limit);
  const probe = data.subarray(0, limit - 4096);
  const overhead = measureBundle([item(probe)]) - probe.length;
  assert.equal(measureBundle([item(data.subarray(0, limit - overhead))]), limit);
  assert.throws(() => measureBundle([item(data.subarray(0, limit - overhead + 1))]), /40 MiB/);
  assert.throws(() => measureBundle([item(data)]), /40 MiB/);
  assert.equal(estimateTransferTime(limit).overLimit, true);
}

// 4. Independent QR Matrix verification (unmask + extract Byte-mode payload and compare!)
{
  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (_x, y) => y % 2 === 0,
    (x, _y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) === 0,
    (x, y) => (((x * y) % 2 + (x * y) % 3) % 2) === 0,
    (x, y) => (((x + y) % 2 + (x * y) % 3) % 2) === 0,
  ];
  const ALIGN_POS = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const BLOCKS_M = [null, [1,16,0,0], [1,28,0,0], [1,44,0,0], [2,32,0,0], [2,43,0,0], [4,27,0,0], [4,31,0,0], [2,38,2,39], [3,36,2,37], [4,43,1,44]];

  for (const url of ['https://via0.lolipop.io/#receive', 'http://192.168.1.24:4173/#receive', 'https://example.com/very/long/path/for/testing/qr/version/selection/#receive']) {
    const { size, version, modules } = generateQrMatrix(url);
    const svg = renderQrSvg(url);
    assert.ok(svg.startsWith('<svg') && svg.includes('<path d="M'));

    // Read format bits from top-left around finder
    let fmtBits = 0;
    const readOrder = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    for (const [x, y] of readOrder) fmtBits = (fmtBits << 1) | modules[y][x];
    // Wait: drawFormatBits placed bit(0) at modules[0][8], bit(14) at modules[8][0], so reverse order:
    let rawFmt = 0;
    const coords = [[0,8],[1,8],[2,8],[3,8],[4,8],[5,8],[7,8],[8,8],[8,7],[8,5],[8,4],[8,3],[8,2],[8,1],[8,0]];
    for (let i = 0; i < 15; i++) rawFmt |= (modules[coords[i][0]][coords[i][1]] << i);
    const unmaskedFmt = rawFmt ^ 0x5412;
    const ecLevel = (unmaskedFmt >>> 13) & 0b11;
    const maskIdx = (unmaskedFmt >>> 10) & 0b111;
    assert.equal(ecLevel, 0b00, 'EC Level M must be 00');

    // Reconstruct function mask to extract raw data codewords and verify exact UTF-8 URL
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    const markBox = (x0, y0, w, h) => {
      for (let y = Math.max(0, y0); y < Math.min(size, y0 + h); y++)
        for (let x = Math.max(0, x0); x < Math.min(size, x0 + w); x++) isFunc[y][x] = 1;
    };
    markBox(-1, -1, 9, 9);
    markBox(size - 8, -1, 9, 9);
    markBox(-1, size - 8, 9, 9);
    for (let i = 0; i < size; i++) { isFunc[6][i] = 1; isFunc[i][6] = 1; }
    const ap = ALIGN_POS[version];
    for (let i = 0; i < ap.length; i++) for (let j = 0; j < ap.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
      markBox(ap[i] - 2, ap[j] - 2, 5, 5);
    }
    for (let i = 0; i <= 8; i++) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
    for (let i = 0; i < 8; i++) { isFunc[8][size - 1 - i] = 1; isFunc[size - 1 - i][8] = 1; }
    isFunc[size - 8][8] = 1;
    if (version >= 7) { markBox(size - 11, 0, 3, 6); markBox(0, size - 11, 6, 3); }

    const rawBits = [];
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          if (isFunc[y][x]) continue;
          const b = modules[y][x] ^ (MASKS[maskIdx](x, y) ? 1 : 0);
          rawBits.push(b);
        }
      }
    }
    const interleavedBytes = [];
    for (let i = 0; i + 7 < rawBits.length; i += 8) {
      let v = 0;
      for (let k = 0; k < 8; k++) v = (v << 1) | rawBits[i + k];
      interleavedBytes.push(v);
    }
    // De-interleave data blocks
    const [c1, l1, c2, l2] = BLOCKS_M[version];
    const blocks = [
      ...Array.from({ length: c1 }, () => new Uint8Array(l1)),
      ...Array.from({ length: c2 }, () => new Uint8Array(l2)),
    ];
    let idx = 0;
    const maxL = Math.max(l1, l2);
    for (let col = 0; col < maxL; col++) {
      for (const blk of blocks) {
        if (col < blk.length) blk[col] = interleavedBytes[idx++];
      }
    }
    const seqBytes = new Uint8Array(c1 * l1 + c2 * l2);
    let off = 0;
    for (const blk of blocks) { seqBytes.set(blk, off); off += blk.length; }

    // Parse Byte-mode stream
    const dBits = [];
    for (const b of seqBytes) for (let k = 7; k >= 0; k--) dBits.push((b >>> k) & 1);
    const readN = (pos, n) => { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | dBits[pos + i]; return v; };
    assert.equal(readN(0, 4), 0b0100, 'QR mode must be Byte (0100)');
    const countBits = version <= 9 ? 8 : 16;
    const len = readN(4, countBits);
    const outUtf8 = new Uint8Array(len);
    for (let i = 0; i < len; i++) outUtf8[i] = readN(4 + countBits + i * 8, 8);
    assert.equal(new TextDecoder().decode(outUtf8), url, 'Decoded QR payload must match input URL byte-for-byte');
  }
  console.log('PASS [4/6] Local ISO/IEC 18004 QR generator round-trip decoded across Versions 2..5');
}

// 5. Transfer time estimator sanity checks
{
  const small = estimateTransferTime(45 * 1024);
  assert.equal(small.overLimit, false);
  assert.ok(small.turboText.includes('秒'));
  const threeMib = estimateTransferTime(3 * 1024 * 1024);
  assert.equal(threeMib.overLimit, false);
  assert.ok(threeMib.turboSec >= 3 && threeMib.turboSec <= 7, `Gen-5 3MiB wide estimate expected 3-7s, got ${threeMib.turboSec}`);
  const huge = estimateTransferTime(45 * 1024 * 1024);
  assert.equal(huge.overLimit, true);
  assert.ok(huge.turboText.includes('40 MiB'), `Expected 40 MiB label, got ${huge.turboText}`);
  console.log('PASS [5/6] Transfer duration estimator bounds verified');
}

// 6. Real OpticalLink Wasm BinaryEncoder -> NV12 luma+chroma -> BinaryDecoder full bundle round-trip!
{
  const wasmSrc = readFileSync(resolve(root, 'site', 'sdk', 'optical-wasm.js'), 'utf8');
  const sdkSrc = readFileSync(resolve(root, 'site', 'sdk', 'opticallink.js'), 'utf8');
  vm.runInThisContext(wasmSrc);
  vm.runInThisContext(sdkSrc);

  const pdf = createSamplePdfBytes();
  const wav = createSampleWavBytes().subarray(0, 8192);
  const { packet } = await packBundle([
    { name: '入場パス.pdf', type: 'application/pdf', bytes: pdf },
    { name: '通知音.wav', type: 'audio/wav', bytes: wav },
  ]);

  const enc = new globalThis.OpticalLink.BinaryEncoder(packet, { mode: 'standard', displayFps: 60 });
  let recovered = null;
  const dec = new globalThis.OpticalLink.BinaryDecoder(ev => {
    if (ev.type === 'final') recovered = ev.bytes;
  });

  function rgbaToNv12(data, width, height) {
    const yPlane = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < width * height; i++, p += 4) {
      yPlane[i] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2] + 128) >> 8;
    }
    const cw = width >> 1, ch = height >> 1;
    const uv = new Uint8Array(cw * ch * 2);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const p = (2 * y * width + 2 * x) * 4;
        const i = (y * cw + x) * 2;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        uv[i]     = 128 + ((-43 * r - 85 * g + 128 * b) >> 8);
        uv[i + 1] = 128 + ((128 * r - 107 * g - 21 * b) >> 8);
      }
    }
    return { data: yPlane, width, height, stride: width, offset: 0, uv, uvStride: 2 * cw };
  }

  // Add quiet margin around the 824x824 optical frame to mimic a monitor surrounded by background
  const pad = 48;
  const camW = enc.width + pad * 2;
  const camH = enc.height + pad * 2;
  const canvasRgba = new Uint8Array(camW * camH * 4);
  canvasRgba.fill(248);

  let frames = 0;
  for (; frames < 90 && !recovered; frames++) {
    const px = enc.nextPixels();
    for (let row = 0; row < enc.height; row++) {
      const srcOff = row * enc.width * 4;
      const dstOff = ((row + pad) * camW + pad) * 4;
      canvasRgba.set(px.subarray(srcOff, srcOff + enc.width * 4), dstOff);
    }
    const plane = rgbaToNv12(canvasRgba, camW, camH);
    dec.pushLuma(plane, frames * 16667);
  }
  enc.close();
  dec.close();

  assert.ok(recovered, 'Wasm optical decoder must recover the VIA0B1 bundle');
  const unpacked = await unpackBundle(recovered);
  assert.equal(unpacked.files.length, 2);
  assert.equal(unpacked.files[0].name, '入場パス.pdf');
  assert.deepEqual(unpacked.files[0].bytes, pdf);
  assert.deepEqual(unpacked.files[1].bytes, wav);
  console.log(`PASS [6/6] Full Wasm OpticalLink encode -> NV12 camera frame -> decode -> VIA0B1 SHA-256 verified in ${frames} frames`);
}
