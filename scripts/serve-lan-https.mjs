#!/usr/bin/env node
/**
 * Local LAN HTTPS Real-Device Test Server for via0.
 *
 * - Strictly serves `site/` read-only (never writes keys/certs inside `site/`).
 * - PC Sender (zero cert warning): http://127.0.0.1:4173/
 * - PC Quick-Start QR Helper:      http://127.0.0.1:4173/__lan
 * - Smartphone Receiver (HTTPS):   https://<LAN_IP>:8443/#r
 * - Stores ephemeral self-signed SAN cert in OS temp dir (`os.tmpdir()/via0-lan-cert`).
 */
import { measurementAsset } from './measure-local.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderQrSvg } from '../site/sdk/qr.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const measuring = process.argv.includes('--measure');
const siteRoot = resolve(__dirname, '..', 'site');
const certDir = join(os.tmpdir(), 'via0-lan-cert');
const HTTP_PORT = Number(process.env.VIA0_HTTP_PORT || (measuring ? 4174 : 4173));
const HTTPS_PORT = Number(process.env.VIA0_HTTPS_PORT || (measuring ? 8444 : 8443));
const GIT_OPENSSL = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

function detectLanIp() {
  if (process.env.VIA0_LAN_IP) return process.env.VIA0_LAN_IP.trim();
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual = /tailscale|wsl|vethernet|hyper-v|loopback|vmware|virtualbox|tun|tap|utun|awdl|llw|bridge/.test(lower);
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        let score = 0;
        if (!isVirtual) score += 100;
        if (addr.address.startsWith('192.168.')) score += 30;
        else if (addr.address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address)) score += 20;
        if (/wi-fi|wlan|ethernet|イーサネット|^en0$/.test(lower)) score += 15;
        candidates.push({ name, address: addr.address, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || '127.0.0.1';
}

function ensureTlsCert(ip) {
  mkdirSync(certDir, { recursive: true });
  const certPath = join(certDir, 'cert.pem');
  const keyPath = join(certDir, 'key.pem');
  const cnfPath = join(certDir, 'openssl_san.cnf');
  const ipTagPath = join(certDir, 'cert_ip.txt');

  if (
    existsSync(certPath) &&
    existsSync(keyPath) &&
    existsSync(ipTagPath) &&
    readFileSync(ipTagPath, 'utf8').trim() === ip
  ) {
    return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
  }

  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1'];
  if (ip && ip !== '127.0.0.1') sanEntries.unshift(`IP:${ip}`);

  const cnf = [
    '[req]',
    'default_bits = 2048',
    'prompt = no',
    'default_md = sha256',
    'x509_extensions = v3_req',
    'distinguished_name = dn',
    '',
    '[dn]',
    `CN = ${ip}`,
    'O = via0 Local LAN Test',
    '',
    '[v3_req]',
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${sanEntries.join(',')}`,
    '',
  ].join('\n');

  writeFileSync(cnfPath, cnf, 'utf8');
  const opensslBin = existsSync(GIT_OPENSSL) ? GIT_OPENSSL : 'openssl';
  execFileSync(
    opensslBin,
    [
      'req', '-x509', '-nodes', '-newkey', 'rsa:2048',
      '-days', '30',
      '-keyout', keyPath,
      '-out', certPath,
      '-config', cnfPath,
    ],
    { stdio: 'pipe' }
  );
  writeFileSync(ipTagPath, ip, 'utf8');
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function makeDeterministicBytes(byteLength, seed = 0x56494130) {
  const buf = Buffer.allocUnsafe(byteLength);
  let x = seed >>> 0;
  for (let i = 0; i < byteLength; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    const rem = byteLength - i;
    if (rem >= 4) buf.writeUInt32LE(x >>> 0, i);
    else {
      for (let j = 0; j < rem; j++) buf[i + j] = (x >>> (j * 8)) & 0xff;
    }
  }
  return buf;
}

function serveStaticFile(req, res, { injectLanRxUrl = '' } = {}) {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const safePath = resolve(siteRoot, '.' + normalize(rel));
    if (!safePath.startsWith(siteRoot) || !existsSync(safePath) || statSync(safePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = extname(safePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (injectLanRxUrl && rel === '/index.html') {
      const html = readFileSync(safePath, 'utf8').replace(
        '</head>',
        `  <meta name="via0-lan-rx-url" content="${injectLanRxUrl}">\n</head>`
      );
      res.end(html);
      return;
    }
    if (measuring && (rel === '/app/main.js' || rel === '/sdk/opticallink.js')) {
      res.end(measurementAsset(rel, readFileSync(safePath, 'utf8').replaceAll('\r\n', '\n')));
      return;
    }
    res.end(readFileSync(safePath));
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
  }
}

const LAN_IP = detectLanIp();
const RX_URL = `https://${LAN_IP}:${HTTPS_PORT}/#r`;
const PC_URL = `http://127.0.0.1:${HTTP_PORT}/`;
const HELPER_URL = `http://127.0.0.1:${HTTP_PORT}/__lan`;
const qrSvg = renderQrSvg(RX_URL);
const tlsCreds = ensureTlsCert(LAN_IP);

function renderLanHelperHtml() {
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>via0 実機テスト案内（ローカルLAN）</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, "Yu Gothic UI", sans-serif; background: #eef4fb; color: #0f141c; line-height: 1.65; }
    main { max-width: 720px; margin: 36px auto; padding: 0 20px; }
    .card { background: #fff; border: 1px solid rgba(15,23,42,.1); border-radius: 20px; padding: 28px; box-shadow: 0 12px 32px -16px rgba(15,23,42,.14); }
    h1 { margin: 0 0 8px; font-size: 1.45rem; }
    .sub { margin: 0 0 22px; color: #3d4858; font-size: .95rem; }
    .grid { display: grid; grid-template-columns: 220px 1fr; gap: 24px; align-items: center; }
    .qr { background: #fff; border: 1px solid rgba(15,23,42,.12); border-radius: 14px; padding: 14px; }
    .qr svg { display: block; width: 100%; height: auto; }
    .url { font-family: ui-monospace, Consolas, monospace; font-size: .92rem; background: #f3f6fb; padding: 8px 12px; border-radius: 8px; word-break: break-all; margin: 8px 0 14px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
    a.btn { display: inline-flex; align-items: center; padding: 10px 16px; border-radius: 999px; text-decoration: none; font-weight: 600; font-size: .9rem; }
    a.primary { background: #0f141c; color: #fff; }
    a.sec { background: #f3f6fb; color: #0f141c; border: 1px solid rgba(15,23,42,.14); }
    ol { margin: 12px 0 0; padding-left: 20px; color: #243041; font-size: .92rem; }
    li + li { margin-top: 6px; }
    .note { margin-top: 18px; padding: 12px 14px; border-radius: 12px; background: #f8fafd; border: 1px solid rgba(15,23,42,.08); font-size: .86rem; color: #3d4858; }
    @media (max-width: 600px) { .grid { grid-template-columns: 1fr; } .qr { max-width: 220px; } }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <h1>via0 実機テスト（Gen-5 ローカルLAN）</h1>
      <p class="sub">同じWi-Fi上のスマホから下のQRコードを読むと、カメラが動くローカルHTTPS受信画面が開きます。</p>
      <div class="grid">
        <div class="qr">${qrSvg}</div>
        <div>
          <strong>スマホ受信URL（HTTPS）</strong>
          <div class="url">${RX_URL}</div>
          <ol>
            <li>スマホ標準カメラで左のQRを読む</li>
            <li>表示された接続先とテスト用証明書を確認する</li>
            <li>PCでテストファイルを選び、スマホのカメラを起動してからPCにコードを映す</li>
          </ol>
          <div class="actions">
            <a class="btn primary" href="${PC_URL}" target="_blank" rel="noopener">PC送信画面を開く（via0）</a>
            <a class="btn sec" href="/__testfile/1mb.bin" download="via0_test_1mb.bin">1 MB テストファイル</a>
            <a class="btn sec" href="/__testfile/3mb.bin" download="via0_test_3mb.bin">3 MB テストファイル</a>
          </div>
        </div>
      </div>
      <div class="note">
        受信が完了すると、スマホ画面の進捗欄に <strong>容量・所要時間・実効速度</strong> がそのまま表示されます（<code>via0/site/</code> は一切変更せず、証明書は OS の一時フォルダに保存されています）。
      </div>
    </div>
  </main>
</body>
</html>`;
}

const httpServer = createHttpServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${HTTP_PORT}`);
  if (url.pathname === '/__lan') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(renderLanHelperHtml());
    return;
  }
  if (url.pathname === '/__testfile/1mb.bin' || url.pathname === '/__testfile/3mb.bin') {
    const is3m = url.pathname.includes('3mb');
    const size = is3m ? 3_000_000 : 1_000_000;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="via0_test_${is3m ? '3mb' : '1mb'}.bin"`,
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
    });
    res.end(makeDeterministicBytes(size, is3m ? 0x334d4200 : 0x314d4200));
    return;
  }
  serveStaticFile(req, res, { injectLanRxUrl: RX_URL });
});

const httpsServer = createHttpsServer(tlsCreds, (req, res) => {
  serveStaticFile(req, res, { injectLanRxUrl: RX_URL });
});

httpServer.listen(HTTP_PORT, '127.0.0.1', () => {
  console.log(`[via0-lan] PC Sender:        ${PC_URL}`);
  console.log(`[via0-lan] PC QR Helper:     ${HELPER_URL}`);
});

httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
  console.log(`[via0-lan] Smartphone HTTPS: ${RX_URL}`);
  console.log(`[via0-lan] LAN IP: ${LAN_IP} | Cert dir: ${certDir}`);
});
