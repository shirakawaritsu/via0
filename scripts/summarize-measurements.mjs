// Join local exports without exposing identifiers, filenames or hashes in the report.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function summarize(rows) {
  const unique = new Map();
  for (const row of rows) {
    if (!row.id || !['rx', 'tx'].includes(row.role)) throw Error('Invalid measurement');
    const old = unique.get(row.id);
    if (old && old.status !== 'active') {
      if (row.status !== 'active' && JSON.stringify(old) !== JSON.stringify(row)) throw Error('Conflicting records');
      continue;
    }
    unique.set(row.id, row);
  }
  const all = [...unique.values()];
  const sent = all.filter(r => r.role === 'tx');
  const received = all.filter(r => r.role === 'rx');
  const groups = new Map();
  const paired = new Set();
  const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  const share = v => Number.isFinite(v) ? (v * 100).toFixed(0) + '%' : '–';
  const ms = v => Number.isFinite(v) ? v.toFixed(1) : '–';
  const middle = values => {
    const v = values.filter(Number.isFinite).sort((a, b) => a - b);
    return v.length ? (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2 : NaN;
  };
  let excluded = 0;
  for (const r of received) {
    const tx = sent.filter(t => t.engine === r.engine && t.session === r.session && t.digest === r.digest);
    const t = tx[0];
    const time = r.restoredAt - r.sessionAt;
    if (r.status !== 'verified' || !Number.isInteger(r.session) || !hex(r.engine) || !hex(r.digest) ||
        !Number.isSafeInteger(r.bytes) || r.bytes <= 0 || !Number.isSafeInteger(time) || time <= 0 ||
        !Number.isSafeInteger(r.sessionAt) || !Number.isSafeInteger(r.verifiedAt) || r.verifiedAt < r.restoredAt ||
        tx.length !== 1 || r.bytes !== t.bytes || !Array.isArray(r.hashes) || !r.hashes.length ||
        !r.hashes.every(hex) || JSON.stringify(t.hashes) !== JSON.stringify(r.hashes) ||
        !['turbo', 'standard'].includes(t.mode) || !['landscape', 'portrait'].includes(r.hold ?? r.orientation)) {
      excluded++;
      continue;
    }
    paired.add(t.id);
    // Older exports only know the browser viewport, which is wrong when rotation is locked.
    const key = [r.engine, t.mode, r.hold ?? r.orientation + ' (viewport)', r.bytes].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...r, speed: r.bytes * 1000 / 1024 / time, seconds: time / 1000 });
  }
  const table = ['| Wasm | Mode | Phone held | Bytes | Verified | Median KiB/s | Min KiB/s | Max KiB/s | Median code size |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|'];
  const detail = ['| Mode | Phone held | Code size | Skew | KiB/s | Seconds | Frames/s | Tiles per frame (brightness + color) | Decode ms (p50 / p90) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|'];
  for (const [key, runs] of groups) {
    const speeds = runs.map(r => r.speed);
    table.push('| ' + [...key.split('|'), runs.length, middle(speeds).toFixed(1), Math.min(...speeds).toFixed(1),
      Math.max(...speeds).toFixed(1), share(middle(runs.map(r => r.codeFill)))].join(' | ') + ' |');
    const [, mode, held] = key.split('|');
    for (const r of runs.sort((a, b) => (a.codeFill ?? 0) - (b.codeFill ?? 0))) {
      detail.push('| ' + [mode, held, share(r.codeFill), share(r.codeSkew), r.speed.toFixed(1), r.seconds.toFixed(2),
        r.frames ? (r.frames / r.seconds).toFixed(1) : '–',
        Number.isFinite(r.lumaTiles) ? r.lumaTiles + ' + ' + r.colorTiles : '–', ms(r.decodeMs) + ' / ' + ms(r.decodeMsP90)].join(' | ') + ' |');
    }
  }
  return [...table, '', 'Each verified run, smallest code first (size = longer side of the code / longer side of the camera frame):', '',
    ...detail, '', 'Excluded or incomplete receiver records: ' + excluded,
    'Sender records without a verified match: ' + (sent.length - paired.size)].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) throw Error('Supply sender and receiver JSON files for one device and setup.');
  console.log(summarize(files.flatMap(file => JSON.parse(readFileSync(file, 'utf8')))));
}
