#!/usr/bin/env node
/**
 * Render the 1200x630 OGP card (site/assets/og-image.png) using via0's exact
 * daylight sky, DotGothic16 pixel typography, and classic PC preview window.
 */
import { existsSync, readFileSync } from 'node:fs';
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
const siteDir = resolve(root, 'site');
const outPath = resolve(siteDir, 'assets', 'og-image.png');

const toDataUri = (relPath, mime) =>
  `data:${mime};base64,${readFileSync(resolve(siteDir, relPath)).toString('base64')}`;

const fontPixel = toDataUri('assets/fonts/dotgothic16-ui.woff2', 'font/woff2');
const fontGeist = toDataUri('assets/fonts/geist-latin.woff2', 'font/woff2');
const fontMono = toDataUri('assets/fonts/geist-mono-latin.woff2', 'font/woff2');
const skyClouds = toDataUri('assets/sky-clouds.webp', 'image/webp');

// Build crisp 8x6 optical color grid for the PC monitor illustration
const palette = [
  '#1F5FD1', '#22C55E', '#EAB308', '#EF4444', '#06B6D4', '#A855F7', '#F97316', '#FFFFFF',
];
let gridRects = '';
for (let r = 0; r < 6; r++) {
  for (let c = 0; c < 8; c++) {
    const isCorner = (r === 0 || r === 5) && (c === 0 || c === 7);
    const fill = isCorner
      ? (r === 0 && c === 0 ? '#FFFFFF' : r === 0 && c === 7 ? '#06B6D4' : r === 5 && c === 0 ? '#EAB308' : '#EF4444')
      : palette[(r * 5 + c * 3 + (r ^ c)) % palette.length];
    gridRects += `<rect x="${30 + c * 14}" y="${60 + r * 13}" width="11" height="10" fill="${fill}"/>`;
  }
}

const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: 'Via0Pixel';
    src: url('${fontPixel}') format('woff2');
    font-weight: 400;
    font-display: block;
  }
  @font-face {
    font-family: 'Via0Geist';
    src: url('${fontGeist}') format('woff2');
    font-weight: 100 900;
    font-display: block;
  }
  @font-face {
    font-family: 'Via0Mono';
    src: url('${fontMono}') format('woff2');
    font-weight: 100 900;
    font-display: block;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: linear-gradient(180deg, #86B3C7 0%, #B4D3E0 48%, #E4EFF4 84%, #F7F9FB 100%);
    color: #181A1E;
    font-family: 'Via0Geist', 'Hiragino Sans', 'Yu Gothic UI', 'Meiryo', sans-serif;
    position: relative;
  }
  .clouds {
    position: absolute;
    inset: 0 0 auto 0;
    height: 440px;
    background: url('${skyClouds}') center top / 1200px 440px no-repeat;
    mix-blend-mode: screen;
    opacity: 0.92;
    pointer-events: none;
  }
  .bottom-band {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 112px;
    background: linear-gradient(180deg, rgba(247, 249, 251, 0) 0%, rgba(255, 255, 255, 0.92) 70%, #FFFFFF 100%);
  }
  .frame {
    position: relative;
    z-index: 2;
    width: 1200px;
    height: 630px;
    padding: 72px 76px 64px;
    display: grid;
    grid-template-columns: 1fr 448px;
    gap: 44px;
    align-items: center;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 24px;
  }
  .brand-name {
    font-family: 'Via0Pixel', monospace;
    font-size: 28px;
    letter-spacing: 0.04em;
    color: #181A1E;
  }
  .brand-meta {
    font-family: 'Via0Mono', monospace;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: #181A1E;
  }
  h1 {
    font-family: 'Via0Pixel', monospace;
    font-size: 49px;
    font-weight: 400;
    line-height: 1.32;
    letter-spacing: 0.01em;
    color: #14171C;
    margin-bottom: 24px;
  }
  .lead {
    font-size: 20px;
    line-height: 1.68;
    color: #2B313B;
    font-weight: 500;
    margin-bottom: 28px;
    max-width: 560px;
  }
  .specs {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    font-family: 'Via0Mono', 'Hiragino Sans', 'Yu Gothic UI', sans-serif;
    font-size: 15px;
    font-weight: 600;
    color: #181A1E;
    padding-top: 16px;
    border-top: 1px solid rgba(24, 26, 30, 0.16);
  }
  .pc-win {
    background: #FFFFFF;
    border: 2px solid #181A1E;
    box-shadow: 0 18px 40px rgba(20, 28, 38, 0.12);
  }
  .pc-bar {
    height: 36px;
    background: #181A1E;
    color: #FFFFFF;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 14px;
    font-family: 'Via0Mono', monospace;
    font-size: 13px;
    letter-spacing: 0.04em;
  }
  .pc-bar-dots {
    display: flex;
    gap: 6px;
  }
  .pc-bar-dots span {
    width: 8px;
    height: 8px;
    border: 1px solid rgba(255, 255, 255, 0.45);
  }
  .pc-body {
    padding: 20px 16px 18px;
    background: #FFFFFF;
  }
</style>
</head>
<body>
  <div class="clouds"></div>
  <div class="bottom-band"></div>
  <div class="frame">
    <div class="copy">
      <div class="brand">
        <svg width="26" height="26" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="2" y="2" width="12" height="12" fill="none" stroke="#181A1E" stroke-width="2"/>
          <rect x="6" y="6" width="4" height="4" fill="#1F5FD1"/>
        </svg>
        <span class="brand-name">via0</span>
        <span class="brand-meta">· MIT OSS</span>
      </div>
      <h1>PC画面の光で、<br>スマートフォンへ<br>ファイルを送る。</h1>
      <p class="lead">動くカラーコードが運ぶのはURLではなくファイルの中身そのもの。外部サーバーを1バイトも通らずに届きます。</p>
      <div class="specs">
        <span>Wi-Fi不要</span>
        <span>·</span>
        <span>ログイン不要</span>
        <span>·</span>
        <span>転送時の外部通信 0 B</span>
      </div>
    </div>

    <div class="pc-win">
      <div class="pc-bar">
        <span>via0.preview</span>
        <div class="pc-bar-dots"><span></span><span></span></div>
      </div>
      <div class="pc-body">
        <svg viewBox="0 0 412 248" width="412" height="248" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges">
          <!-- PC Monitor -->
          <rect x="18" y="46" width="136" height="106" fill="#FFFFFF" stroke="#181A1E" stroke-width="3"/>
          <rect x="24" y="52" width="124" height="94" fill="#12151C"/>
          ${gridRects}
          <rect x="74" y="152" width="24" height="14" fill="#181A1E"/>
          <rect x="52" y="166" width="68" height="7" fill="#181A1E"/>
          <text x="86" y="206" text-anchor="middle" fill="#475569" font-family="'Via0Geist','Yu Gothic UI',sans-serif" font-size="14" font-weight="600">PC画面（送信）</text>

          <!-- Optical Stream -->
          <text x="220" y="88" text-anchor="middle" fill="#475569" font-family="'Via0Mono',monospace" font-size="12" font-weight="700" letter-spacing="1.2">LIGHT · 0 B</text>
          <rect x="172" y="102" width="8" height="8" fill="#1F5FD1"/>
          <rect x="188" y="102" width="8" height="8" fill="#94A3B8"/>
          <rect x="204" y="102" width="8" height="8" fill="#94A3B8"/>
          <rect x="220" y="102" width="8" height="8" fill="#1F5FD1"/>
          <rect x="236" y="102" width="8" height="8" fill="#94A3B8"/>
          <rect x="252" y="102" width="8" height="8" fill="#1F5FD1"/>
          <polygon points="268,99 278,106 268,113" fill="#1F5FD1"/>

          <!-- Smartphone Receiver -->
          <rect x="292" y="34" width="102" height="142" fill="#FFFFFF" stroke="#181A1E" stroke-width="3"/>
          <rect x="300" y="46" width="86" height="114" fill="#12151C"/>
          <!-- Finder brackets -->
          <path d="M308 62 V54 H316 M370 54 H378 V62 M308 118 V126 H316 M370 126 H378 V118" fill="none" stroke="#3B82F6" stroke-width="2.5"/>
          <!-- Received photo thumbnail -->
          <rect x="320" y="66" width="46" height="36" fill="#DBEAFE"/>
          <rect x="320" y="88" width="46" height="14" fill="#1F5FD1"/>
          <rect x="350" y="72" width="9" height="9" fill="#FACC15"/>
          <!-- SHA-256 badge -->
          <rect x="308" y="136" width="70" height="16" fill="#0B1220"/>
          <text x="343" y="148" text-anchor="middle" fill="#60A5FA" font-family="'Via0Mono',monospace" font-size="10" font-weight="700">SHA256 OK</text>
          <text x="343" y="206" text-anchor="middle" fill="#475569" font-family="'Via0Geist','Yu Gothic UI',sans-serif" font-size="14" font-weight="600">スマホ（受信）</text>
        </svg>
      </div>
    </div>
  </div>
</body>
</html>`;

async function launchChromium() {
  try {
    return await chromium.launch();
  } catch (err) {
    const localAppData = process.env.LOCALAPPDATA || resolve(homedir(), 'AppData', 'Local');
    const fallbacks = [
      process.env.CHROMIUM_EXECUTABLE,
      resolve(localAppData, 'ms-playwright', 'chromium_headless_shell-1234', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
      resolve(localAppData, 'ms-playwright', 'chromium-1234', 'chrome-win64', 'chrome.exe'),
    ].filter(Boolean);
    for (const exe of fallbacks) {
      if (existsSync(exe)) {
        return await chromium.launch({ executablePath: exe });
      }
    }
    throw err;
  }
}

const browser = await launchChromium();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: outPath, type: 'png' });
  console.log(`Generated ${outPath}`);
} finally {
  await browser.close();
}
