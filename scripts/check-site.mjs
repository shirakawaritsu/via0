// Only reviewed static assets may ship, even when Git ignores a file.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = fileURLToPath(new URL('../site/', import.meta.url));
const expected = new Set([
  'app/atmosphere.js',
  'app/boot.js',
  'app/letter.js',
  'app/main.js',
  'assets/compare-cimbar.png',
  'assets/compare-decimen.png',
  'assets/compare-jab.png',
  'assets/compare-qr.png',
  'assets/compare-via0.webp',
  'assets/fonts/dotgothic16-OFL.txt',
  'assets/fonts/dotgothic16-ui.woff2',
  'assets/fonts/geist-OFL.txt',
  'assets/fonts/geist-latin.woff2',
  'assets/fonts/geist-mono-latin.woff2',
  'assets/fonts/geistmono-OFL.txt',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'assets/og-image.png',
  'assets/optical-teardown.svg',
  'assets/sky-clouds.webp',
  'assets/sky-dither.webp',
  'favicon.svg',
  'index.html',
  'manifest.webmanifest',
  'robots.txt',
  'sdk/bundle.js',
  'sdk/camera-worker.js',
  'sdk/optical-wasm.js',
  'sdk/opticallink.js',
  'sdk/qr.js',
  'sitemap.xml',
  'styles/letter.css',
  'styles/main.css',
  'styles/sky.css',
  'styles/tokens.css',
  'sw.js',
]);

function inspect(prefix = '') {
  for (const entry of readdirSync(join(site, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory() && [...expected].some(name => name.startsWith(path + '/'))) {
      inspect(path + '/');
      continue;
    }
    if (!entry.isFile() || !expected.delete(path)) throw new Error('Unexpected entry in site/. Review the directory before publishing.');
    const file = readFileSync(join(site, path));
    let data = file.toString('latin1');
    if (path === 'sdk/optical-wasm.js') {
      const match = data.match(/globalThis\.OpticalWasm\s*=\s*"([A-Za-z0-9+/=]+)"/);
      if (!match) throw new Error('Missing embedded Wasm');
      const wasm = Buffer.from(match[1], 'base64');
      new WebAssembly.Module(wasm);
      data = data.replace(match[1], '') + '\n' + wasm.toString('latin1');
    }
    if (/[a-z]:[\\/]Users[\\/]|\/(?:Users|home|private|tmp)\/|\.rustup[\\/]|-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}/i.test(data) || /AKIA[A-Z0-9]{16}/.test(data)) {
      throw new Error('Check for a private path or credential in ' + path);
    }
  }
}
const count = expected.size;
inspect();
if (expected.size) throw new Error('Missing assets: ' + [...expected].join(', '));
console.log('Checked', count, 'site files including embedded Wasm.');
