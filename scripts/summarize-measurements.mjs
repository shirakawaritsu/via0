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
  let excluded = 0;
  for (const r of received) {
    const tx = sent.filter(t => t.engine === r.engine && t.session === r.session && t.digest === r.digest);
    const t = tx[0];
    const ms = r.restoredAt - r.sessionAt;
    if (r.status !== 'verified' || !Number.isInteger(r.session) || !hex(r.engine) || !hex(r.digest) ||
        !Number.isSafeInteger(r.bytes) || r.bytes <= 0 || !Number.isSafeInteger(ms) || ms <= 0 ||
        !Number.isSafeInteger(r.sessionAt) || !Number.isSafeInteger(r.verifiedAt) || r.verifiedAt < r.restoredAt ||
        tx.length !== 1 || r.bytes !== t.bytes || !Array.isArray(r.hashes) || !r.hashes.length ||
        !r.hashes.every(hex) || JSON.stringify(t.hashes) !== JSON.stringify(r.hashes) ||
        !['turbo', 'standard'].includes(t.mode) || !['landscape', 'portrait'].includes(r.orientation)) {
      excluded++;
      continue;
    }
    paired.add(t.id);
    const key = [r.engine, t.mode, r.orientation, r.bytes].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r.bytes * 1000 / 1024 / ms);
  }
  const table = ['| Wasm | Mode | Viewport | Bytes | Verified | Median KiB/s | Max KiB/s |',
    '|---|---|---|---:|---:|---:|---:|'];
  for (const [key, speeds] of groups) {
    speeds.sort((a, b) => a - b);
    const n = speeds.length;
    const median = (speeds[Math.floor((n-1)/2)] + speeds[Math.floor(n/2)]) / 2;
    table.push('| ' + key + ' | ' + n + ' | ' + median.toFixed(1) + ' | ' + speeds.at(-1).toFixed(1) + ' |');
  }
  return [...table, '', 'Excluded or incomplete receiver records: ' + excluded,
    'Sender records without a verified match: ' + (sent.length - paired.size)].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) throw Error('Supply sender and receiver JSON files for one device and setup.');
  console.log(summarize(files.flatMap(file => JSON.parse(readFileSync(file, 'utf8')))));
}
