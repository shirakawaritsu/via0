// via0 multi-file optical envelope (VIA0B1), transfer-time estimator, image optimizer, and fail-closed security guards.

const MAGIC = new Uint8Array([0x56, 0x49, 0x41, 0x30, 0x42, 0x31, 0x00, 0x01]); // "VIA0B1\0\x01"
const MAX_PAYLOAD_BYTES = 40 * 1024 * 1024; // 40 MiB engine limit
const MAX_HEADER_BYTES = 256 * 1024;        // 256 KiB metadata cap
const MAX_FILES = 64;
const MAX_IMAGE_DIMENSION = 16384;
const MAX_IMAGE_PIXELS = 67_108_864;        // 67 MP decompression-bomb ceiling

const DANGEROUS_EXT_RE = /\.(?:html?|xhtml|svgz?|xml|m?js|cjs|ts|vbs|bat|cmd|ps1|sh|exe|dll|msi|scr|com|hta|jar|lnk)$/i;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const BIDI_AND_ZW_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

// Pure-JS SHA-256 fallback so LAN HTTP testing (non-secure context where crypto.subtle is unavailable) still verifies 100% fail-closed.
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(bytes) {
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const len = bytes.length;
  const bitHi = Math.floor((len * 8) / 0x100000000);
  const bitLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) & ~63);
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitHi, false);
  dv.setUint32(paddedLen - 4, bitLo, false);
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => odv.setUint32(i * 4, v, false));
  return out;
}

export async function sha256Bytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  if (globalThis.crypto?.subtle?.digest) {
    try {
      const buf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
      return new Uint8Array(buf);
    } catch {
      // Fallback below
    }
  }
  return sha256Fallback(bytes);
}

export function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function sanitizeFilename(raw, fallbackIndex = 1) {
  const baseFallback = `file-${String(fallbackIndex).padStart(2, '0')}.bin`;
  if (typeof raw !== 'string') return baseFallback;
  // Strip any directory prefix first, then scrub Bidi/zero-width, control/illegal chars, and leading/trailing dots
  const leaf = raw.normalize('NFC').split(/[\\/]+/).pop() || '';
  let cleaned = leaf
    .replace(BIDI_AND_ZW_RE, '')
    .replace(/[\x00-\x1f\x7f:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (!cleaned) return baseFallback;
  if (cleaned.length > 110) {
    const dot = cleaned.lastIndexOf('.');
    const ext = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : '';
    cleaned = (cleaned.slice(0, 110 - ext.length) + ext).replace(/^[\s.]+|[\s.]+$/g, '');
  }
  if (!cleaned) return baseFallback;
  if (WIN_RESERVED_RE.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned || baseFallback;
}

function deduplicateFilename(name, usedLower) {
  const key = name.toLowerCase();
  if (!usedLower.has(key)) {
    usedLower.add(key);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && name.length - dot <= 12;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  for (let n = 2; n < 1000; n++) {
    const suffix = ` (${n})`;
    const maxStem = Math.max(1, 110 - ext.length - suffix.length);
    const candidate = `${stem.slice(0, maxStem).replace(/[\s.]+$/g, '') || 'file'}${suffix}${ext}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  usedLower.add(key);
  return name;
}

export function safeMimeType(mime, filename) {
  const cleanName = String(filename || '')
    .replace(BIDI_AND_ZW_RE, '')
    .replace(/[\s.]+$/g, '');
  if (DANGEROUS_EXT_RE.test(cleanName)) return 'application/octet-stream';
  const m = String(mime || '').trim().toLowerCase().split(';')[0];
  if (!m || /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/javascript|application\/javascript|text\/xml|application\/xml)$/.test(m)) {
    return 'application/octet-stream';
  }
  // Only permit inline image MIME types backed by header dimension inspection (fail-closed against AVIF/HEIC bombs)
  if (/^(?:image\/(?:png|jpeg|webp|gif)|application\/pdf|audio\/(?:mpeg|wav|x-wav|mp4|x-m4a|aac|ogg|webm)|text\/plain)$/.test(m)) {
    return m;
  }
  return 'application/octet-stream';
}

// Reads image dimensions from compressed header BEFORE decoding to prevent decompression bombs.
export function inspectImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR at offset 16..24
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(16, false);
    const height = dv.getUint32(20, false);
    return validateDims('image/png', width, height);
  }

  // GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    return validateDims('image/gif', width, height);
  }

  // WebP: RIFF....WEBP
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = dv.getUint16(26, true) & 0x3fff;
      const height = dv.getUint16(28, true) & 0x3fff;
      return validateDims('image/webp', width, height);
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return validateDims('image/webp', width, height);
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return validateDims('image/webp', width, height);
    }
  }

  // JPEG: FF D8 ... SOF markers
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) break;
      const marker = bytes[i++];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (i + 1 >= bytes.length) break;
      const segLen = (bytes[i] << 8) | bytes[i + 1];
      if (segLen < 2 || i + segLen > bytes.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
                    (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && i + 7 <= bytes.length) {
        const height = (bytes[i + 3] << 8) | bytes[i + 4];
        const width = (bytes[i + 5] << 8) | bytes[i + 6];
        return validateDims('image/jpeg', width, height);
      }
      i += segLen;
    }
  }

  return null;
}

function validateDims(format, width, height) {
  const safe = width > 0 && height > 0 &&
               width <= MAX_IMAGE_DIMENSION &&
               height <= MAX_IMAGE_DIMENSION &&
               width * height <= MAX_IMAGE_PIXELS;
  return { format, width, height, safe };
}

export function classifyBundleKind(files) {
  if (!files.length) return 'files';
  if (files.length === 1 && files[0].isNote) return 'note';
  if (files.every(f => f.type.startsWith('image/'))) return 'photos';
  if (files.every(f => f.type === 'application/pdf')) return 'pdf';
  if (files.every(f => f.type.startsWith('audio/'))) return 'audio';
  return 'files';
}

function prepareBundle(rawEntries) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new Error('送るファイルを選択してください。');
  }
  if (rawEntries.length > MAX_FILES) {
    throw new Error(`一度にまとめて送れるのは ${MAX_FILES} 個までです。`);
  }

  const prepared = [];
  const usedNames = new Set();
  let bodyBytes = 0;

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const item = rawEntries[idx];
    const bytes = item.bytes instanceof Uint8Array ? item.bytes : new Uint8Array(item.bytes);
    const name = deduplicateFilename(sanitizeFilename(item.name, idx + 1), usedNames);
    let type = safeMimeType(item.type, name);
    const imgInfo = inspectImageHeader(bytes);
    if (imgInfo && !imgInfo.safe) {
      throw new Error(`画像「${name}」の解像度（${imgInfo.width}×${imgInfo.height}）が安全上限を超えています。`);
    }
    if (type.startsWith('image/') && !imgInfo) {
      type = 'application/octet-stream';
    } else if (imgInfo && type === 'application/octet-stream' && !DANGEROUS_EXT_RE.test(name)) {
      type = imgInfo.format;
    }
    // Hex SHA-256 always occupies 64 ASCII bytes, even before hashing.
    bodyBytes += bytes.length;
    if (bodyBytes > MAX_PAYLOAD_BYTES - MAGIC.length - 4 - 32) {
      throw new Error('合計サイズが上限（40 MiB）を超えています。分割するか、画像の軽量化をお試しください。');
    }
    prepared.push({
      meta: {
        name,
        type,
        size: bytes.length,
        sha256: '0'.repeat(64),
        isNote: Boolean(item.isNote),
        ...(imgInfo ? { width: imgInfo.width, height: imgInfo.height } : {}),
      },
      bytes,
    });
  }

  const headerObj = {
    v: 1,
    kind: classifyBundleKind(prepared.map(p => p.meta)),
    createdAt: Date.now(),
    totalBytes: bodyBytes,
    files: prepared.map(p => p.meta),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new Error('ファイル一覧のメタデータが大きすぎます。');
  }

  const withoutDigestLen = MAGIC.length + 4 + headerBytes.length + bodyBytes;
  if (withoutDigestLen + 32 > MAX_PAYLOAD_BYTES) {
    throw new Error('合計サイズが上限（40 MiB）を超えています。分割するか、画像の軽量化をお試しください。');
  }
  return { headerObj, prepared, withoutDigestLen };
}

// Exact preflight includes normalized names, image dimensions and both digest layers.
export function measureBundle(rawEntries) {
  return prepareBundle(rawEntries).withoutDigestLen + 32;
}

export async function packBundle(rawEntries) {
  const { headerObj, prepared, withoutDigestLen } = prepareBundle(rawEntries);
  for (const p of prepared) p.meta.sha256 = bytesToHex(await sha256Bytes(p.bytes));
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const packet = new Uint8Array(withoutDigestLen + 32);
  packet.set(MAGIC, 0);
  new DataView(packet.buffer).setUint32(MAGIC.length, headerBytes.length, true);
  let cursor = MAGIC.length + 4;
  packet.set(headerBytes, cursor);
  cursor += headerBytes.length;
  for (const p of prepared) {
    packet.set(p.bytes, cursor);
    cursor += p.bytes.length;
  }

  const overallDigest = await sha256Bytes(packet.subarray(0, withoutDigestLen));
  packet.set(overallDigest, withoutDigestLen);
  return { packet, header: headerObj, digestHex: bytesToHex(overallDigest) };
}

export async function unpackBundle(packet) {
  if (!(packet instanceof Uint8Array)) throw new Error('受信データの形式が不正です。');
  if (packet.length < MAGIC.length + 4 + 2 + 32) {
    throw new Error('受信データが短すぎます。');
  }
  if (packet.length > MAX_PAYLOAD_BYTES) {
    throw new Error('受信データがサイズ上限（40 MiB）を超えています。');
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (packet[i] !== MAGIC[i]) {
      throw new Error('未対応のデータ形式です（VIA0B1ヘッダ不一致）。');
    }
  }

  const bodyEnd = packet.length - 32;
  const expectedDigest = packet.subarray(bodyEnd);
  const actualDigest = await sha256Bytes(packet.subarray(0, bodyEnd));
  for (let i = 0; i < 32; i++) {
    if (expectedDigest[i] !== actualDigest[i]) {
      throw new Error('データの整合性検証（SHA-256）に失敗しました。もう一度読み取ってください。');
    }
  }

  const headerLen = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(MAGIC.length, true);
  if (headerLen < 2 || headerLen > MAX_HEADER_BYTES || MAGIC.length + 4 + headerLen > bodyEnd) {
    throw new Error('メタデータ長が不正です。');
  }

  let header;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packet.subarray(MAGIC.length + 4, MAGIC.length + 4 + headerLen)));
  } catch {
    throw new Error('メタデータのJSON解析に失敗しました。');
  }

  if (!header || header.v !== 1 || !Array.isArray(header.files) || header.files.length === 0 || header.files.length > MAX_FILES) {
    throw new Error('バンドル構造が不正です。');
  }

  let cursor = MAGIC.length + 4 + headerLen;
  const files = [];
  const usedNames = new Set();
  for (let idx = 0; idx < header.files.length; idx++) {
    const f = header.files[idx];
    if (!f || !Number.isSafeInteger(f.size) || f.size < 0 || cursor + f.size > bodyEnd) {
      throw new Error('ファイル境界が破損しています。');
    }
    const slice = packet.slice(cursor, cursor + f.size);
    cursor += f.size;

    const name = deduplicateFilename(sanitizeFilename(f.name, idx + 1), usedNames);
    const fileHash = bytesToHex(await sha256Bytes(slice));
    if (typeof f.sha256 !== 'string' || !SHA256_HEX_RE.test(f.sha256)) {
      throw new Error(`ファイル「${name}」のSHA-256メタデータが欠落または不正です。`);
    }
    if (f.sha256.toLowerCase() !== fileHash) {
      throw new Error(`ファイル「${name}」のSHA-256が一致しません。`);
    }

    let type = safeMimeType(f.type, name);
    const imgInfo = inspectImageHeader(slice);
    const isImageMime = type.startsWith('image/');
    const previewSafe = isImageMime ? Boolean(imgInfo && imgInfo.safe) : false;
    if (isImageMime && !previewSafe) {
      type = 'application/octet-stream';
    }

    files.push({
      name,
      type,
      size: slice.length,
      sha256: fileHash,
      isNote: Boolean(f.isNote),
      previewSafe,
      width: imgInfo?.width ?? null,
      height: imgInfo?.height ?? null,
      bytes: slice,
    });
  }

  if (cursor !== bodyEnd) {
    throw new Error('バンドル末尾のバイト数が一致しません。');
  }

  return {
    kind: classifyBundleKind(files),
    createdAt: Number.isFinite(header.createdAt) ? header.createdAt : Date.now(),
    totalBytes: files.reduce((s, f) => s + f.size, 0),
    digestHex: bytesToHex(actualDigest),
    files,
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

// Realistic 60Hz physical screen-to-phone transfer duration estimate (conservative real-world goodput)
export function estimateTransferTime(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { turboText: '—', standardText: '—', turboSec: 0, standardSec: 0, overLimit: false };
  }
  if (bytes >= MAX_PAYLOAD_BYTES) {
    return { turboText: '上限超過（最大40 MiB）', standardText: '上限超過（最大40 MiB）', turboSec: Infinity, standardSec: Infinity, overLimit: true };
  }
  // Reference range only. A faster display does not guarantee a faster camera.
  const TURBO_FAST_BPS = 960 * 1024;
  const TURBO_SLOW_BPS = 600 * 1024;
  const STD_FAST_BPS = 480 * 1024;
  const STD_SLOW_BPS = 340 * 1024;
  const turboLo = 0.35 + bytes / (TURBO_FAST_BPS);
  const turboHi = 0.55 + bytes / (TURBO_SLOW_BPS);
  const stdLo = 0.35 + bytes / (STD_FAST_BPS);
  const stdHi = 0.60 + bytes / (STD_SLOW_BPS);

  const fmtRange = (lo, hi) => {
    if (hi < 1.1) return '約1秒';
    if (hi < 10) return `約${Math.max(1, Math.round(lo))}〜${Math.max(2, Math.ceil(hi))}秒`;
    if (hi < 60) return `約${Math.round(lo)}〜${Math.ceil(hi)}秒`;
    const mLo = (lo / 60).toFixed(1), mHi = (hi / 60).toFixed(1);
    return `約${mLo}〜${mHi}分`;
  };

  return {
    turboText: fmtRange(turboLo, turboHi),
    standardText: fmtRange(stdLo, stdHi),
    turboSec: (turboLo + turboHi) / 2,
    standardSec: (stdLo + stdHi) / 2,
    overLimit: false,
  };
}

// Optional browser-side image optimization ("スマホ向けに軽量化": max edge 2048px, JPEG q=0.86)
export async function optimizeImageEntry(entry, { maxEdge = 2048, quality = 0.86 } = {}) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return entry;
  const info = inspectImageHeader(entry.bytes);
  if (!info || !info.safe) return entry;
  // Skip tiny images (< 160 KB) that are already compact
  if (entry.bytes.length < 160 * 1024 && Math.max(info.width, info.height) <= maxEdge) return entry;

  const blob = new Blob([entry.bytes], { type: entry.type });
  const bmp = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const outBlob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
    if (!outBlob) return entry;
    const outBytes = new Uint8Array(await outBlob.arrayBuffer());
    if (outBytes.length >= entry.bytes.length * 0.92) return entry; // Keep original if not meaningfully smaller
    const stem = entry.name.replace(/\.[^.]+$/, '');
    return {
      name: sanitizeFilename(`${stem}.jpg`),
      type: 'image/jpeg',
      bytes: outBytes,
    };
  } finally {
    bmp.close?.();
  }
}

// Built-in zero-network sample generators (3 crisp photos, 1 valid PDF ticket, 1 warm chord WAV)
export function createSamplePdfBytes() {
  const lines = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 420 280] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
  ];
  const streamBody = [
    'BT',
    '/F1 18 Tf 36 226 Td (via0 Optical Transfer Pass) Tj',
    '/F1 11 Tf 0 -28 Td (Optical file delivery without uploads) Tj',
    '0 -20 Td (Gate: Hall B-04   Seat: 12A   Date: 2026-12-08) Tj',
    '0 -20 Td (The receiver checks SHA-256 locally.) Tj',
    'ET',
    '0.85 w 36 140 m 384 140 l S',
  ].join('\n');
  lines.push(`4 0 obj << /Length ${streamBody.length} >> stream\n${streamBody}\nendstream endobj`);
  lines.push('5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj');

  let body = '';
  const offsets = [0];
  for (const l of lines) {
    offsets.push(body.length);
    body += l + '\n';
  }
  const xrefStart = body.length;
  body += `xref\n0 ${lines.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= lines.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer << /Size ${lines.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

export function createSamplePdfWithJpegBytes(jpegBytes, imgW, imgH) {
  if (!(jpegBytes instanceof Uint8Array) || jpegBytes.length === 0) {
    return createSamplePdfBytes();
  }
  const enc = new TextEncoder();
  const chunks = [];
  let offset = 0;
  const pushBytes = b => { chunks.push(b); offset += b.length; };
  const pushStr = s => pushBytes(enc.encode(s));

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = [0];

  offsets.push(offset);
  pushStr('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n');

  offsets.push(offset);
  pushStr('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n');

  offsets.push(offset);
  pushStr('3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >> endobj\n');

  const contentStream = 'q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ\n';
  offsets.push(offset);
  pushStr(`4 0 obj << /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

  offsets.push(offset);
  pushStr(`5 0 obj << /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
  pushBytes(jpegBytes);
  pushStr('\nendstream\nendobj\n');

  const xrefStart = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  pushStr(xref);

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function pcm16Buffer(sampleRate, durationSec, channels) {
  const numFrames = Math.floor(sampleRate * durationSec);
  const blockAlign = channels * 2;
  const dataSize = numFrames * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };

  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataSize, true);

  return dv;
}

export function createSampleWavBytes({ sampleRate = 44100, durationSec = 10.0, channels = 2 } = {}) {
  const dv = pcm16Buffer(sampleRate, durationSec, channels);
  const buf = dv.buffer, blockAlign = channels * 2;
  const numFrames = (buf.byteLength - 44) / blockAlign;

  // Calm 4-chord ambient electric-piano / chime progression (~1.68 MB at 10s 44.1kHz stereo)
  const chords = [
    [261.63, 329.63, 392.00, 493.88], // Cmaj7
    [220.00, 261.63, 329.63, 392.00], // Am7
    [174.61, 220.00, 261.63, 329.63], // Fmaj7
    [196.00, 246.94, 293.66, 329.63], // G6
  ];
  const barSec = durationSec / chords.length;
  const twoPi = Math.PI * 2;

  for (let i = 0; i < numFrames; i++) {
    const t = i / sampleRate;
    const barIdx = Math.min(chords.length - 1, Math.floor(t / barSec));
    const localT = t - barIdx * barSec;
    const chord = chords[barIdx];
    const masterFade = Math.min(1, t / 0.12) * Math.min(1, Math.max(0, (durationSec - t) / 0.85));

    let lSig = 0;
    let rSig = 0;
    for (let k = 0; k < chord.length; k++) {
      const onset = localT - k * 0.14;
      if (onset <= 0) continue;
      const env = Math.min(1, onset / 0.024) * Math.exp(-onset * 1.15);
      const f = chord[k];
      const base = Math.sin(twoPi * f * onset) * 0.72 + Math.sin(twoPi * f * 2 * onset) * 0.16;
      const pan = 0.25 + (k / (chord.length - 1)) * 0.5;
      lSig += base * env * (1 - pan * 0.45);
      rSig += base * env * (0.55 + pan * 0.45);
    }

    const lPcm = Math.max(-1, Math.min(1, lSig * 0.22 * masterFade));
    const rPcm = Math.max(-1, Math.min(1, rSig * 0.22 * masterFade));
    const baseOff = 44 + i * blockAlign;
    dv.setInt16(baseOff, Math.round(lPcm * 29000), true);
    if (channels > 1) {
      dv.setInt16(baseOff + 2, Math.round(rPcm * 29000), true);
    }
  }
  return new Uint8Array(buf);
}
