#!/usr/bin/env node
/**
 * Bake the original 2-layer SVG feTurbulence daylight clouds into a single
 * lightweight transparent WebP (site/assets/sky-clouds.webp) so the browser
 * renders the exact organic cloud texture at ~0ms runtime raster cost.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    resolve(homedir(), '.codex', 'tooling', 'playwright-test', '1.62.1', 'node_modules', 'playwright'),
  ].filter(Boolean);
  for (const id of candidates) {
    try { return require(id); } catch {}
  }
  throw new Error('Playwright module not found. Install "playwright" or set PLAYWRIGHT_MODULE.');
}
const { chromium } = loadPlaywright();

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = resolve(root, 'site', 'assets', 'sky-clouds.webp');

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: 960px; height: 352px; background: #000000; overflow: hidden; }
  .layer { position: relative; width: 960px; height: 352px; }
  svg { position: absolute; left: 0; width: 960px; display: block; }
  .a { top: -10px; height: 352px; opacity: 0.72; }
  .b { top: 18px; height: 328px; opacity: 0.38; }
</style>
</head>
<body>
  <div class="layer">
    <svg class="a" viewBox="0 0 1200 440" preserveAspectRatio="none">
      <defs>
        <filter id="skyCloudA1" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.0018 0.0045" numOctaves="5" seed="41" stitchTiles="stitch"/>
          <feColorMatrix type="matrix" values="0 0 0 0 1   0 0 0 0 1   0 0 0 0 1   2.9 0 0 0 -1.28"/>
          <feGaussianBlur stdDeviation="2.4"/>
        </filter>
      </defs>
      <rect width="1200" height="440" filter="url(#skyCloudA1)"/>
    </svg>
    <svg class="b" viewBox="0 0 1200 410" preserveAspectRatio="none">
      <defs>
        <filter id="skyCloudB1" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.0028 0.0065" numOctaves="5" seed="9" stitchTiles="stitch"/>
          <feColorMatrix type="matrix" values="0 0 0 0 1   0 0 0 0 1   0 0 0 0 1   2.6 0 0 0 -1.25"/>
          <feGaussianBlur stdDeviation="2.4"/>
        </filter>
      </defs>
      <rect width="1200" height="410" filter="url(#skyCloudB1)"/>
    </svg>
  </div>
</body>
</html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 352 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.waitForTimeout(150);

  const pngBuf = await page.screenshot({ omitBackground: false, type: 'png' });
  const pngB64 = pngBuf.toString('base64');

  const webpB64 = await page.evaluate(async b64 => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const cv = document.createElement('canvas');
    cv.width = 960;
    cv.height = 352;
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0, 960, 352);
    const dataUrl = cv.toDataURL('image/webp', 0.78);
    return dataUrl.split(',')[1];
  }, pngB64);

  const webpBuf = Buffer.from(webpB64, 'base64');
  writeFileSync(outPath, webpBuf);
  console.log(`Baked ${outPath} (${webpBuf.length} bytes, ${(webpBuf.length / 1024).toFixed(1)} KB)`);
} finally {
  await browser.close();
}
