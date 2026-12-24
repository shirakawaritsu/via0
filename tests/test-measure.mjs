import { summarize } from '../scripts/summarize-measurements.mjs';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchChromium } from '../scripts/browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');


const port = 4191;
const server = spawn(process.execPath, [resolve(root, 'scripts', 'dev-server.mjs'), '--measure'], {
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('dev-server startup timeout')), 8000);
  server.stdout.on('data', chunk => {
    if (String(chunk).includes('listening')) { clearTimeout(t); res(); }
  });
  server.on('exit', code => { clearTimeout(t); rej(new Error(`dev-server exited (${code})`)); });
});

const baseUrl = `http://127.0.0.1:${port}`;
const browser = await launchChromium().catch(error => { server.kill(); throw error; });


async function exportRows(page) {
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: /計測ログを保存/ }).click();
  const download = await event;
  const data = readFileSync(await download.path(), 'utf8');
  assert.doesNotMatch(data, /private-test|payload-secret|deviceId|remoteAddress|cameraLabel/);
  return JSON.parse(data);
}

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', err => console.error(err));
  const posts = [];
  page.on('request', r => { if (r.method() !== 'GET') posts.push(r.method()); });
  await page.goto(baseUrl);
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(40 * 1024 * 1024)], 'boundary.bin'));
    const input = document.querySelector('#file-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => document.querySelector('#send-error').innerText.includes('40 MiB'));
  assert.equal(await page.locator('#btn-to-phone-step').isVisible(), false);
  await page.setInputFiles('#file-input', { name: 'private-test.txt', mimeType: 'text/plain', buffer: Buffer.from('payload-secret'.repeat(4500)) });
  await page.click('#btn-to-phone-step');
  await page.click('#btn-start-tx');
  await page.waitForSelector('#btn-tx-back');
  // Retain the actual square encoder for replay through the virtual camera.
  await page.evaluate(() => {
    const Original = OpticalLink.BinaryEncoder;
    OpticalLink.BinaryEncoder = class extends Original {
      constructor(...args) {
        super(...args);
        window.replay = this;
        this.close = () => {};
      }
    };
  });
  await page.click('#tx-active-stage [data-tx-shape="standard"]');
  await page.click('#btn-tx-back');
  const tx = await exportRows(page);
  assert.equal(tx.length, 2);
  assert.equal(tx.shift().status, 'mode-change');
  assert.equal(tx[0].status, 'stopped');
  assert.ok(Number.isInteger(tx[0].session));
  await page.goto(baseUrl + '/#r');
  await page.evaluate(() => {
    const enc = window.replay;
    delete enc.close;
    const srcC = document.createElement('canvas');
    srcC.width = enc.width;
    srcC.height = enc.height;
    const srcCtx = srcC.getContext('2d');

    const camC = document.createElement('canvas');
    camC.width = 960;
    camC.height = 960;
    const camCtx = camC.getContext('2d');

    let timer = 0;
    const drawTick = () => {
      try {
        srcCtx.putImageData(enc.nextFrame(), 0, 0);
        camCtx.fillStyle = '#f3f6fa';
        camCtx.fillRect(0, 0, camC.width, camC.height);
        camCtx.drawImage(srcC, 68, 68, 824, 824);
      } catch {}
    };
    drawTick();
    timer = setInterval(drawTick, 33);

    const stream = camC.captureStream(30);
    const [track] = stream.getVideoTracks();
    const origStop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); try { enc.close(); } catch {} origStop(); };

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => stream,
      },
    });
  });

  await page.click('#btn-start-cam');
  await page.waitForSelector('#rx-result-host .verified-banner', { timeout: 15000 });

  const rows = await exportRows(page);
  const rx = rows.find(r => r.role === 'rx');
  assert.equal(rx.status, 'verified');
  assert.equal(rx.digest, tx[0].digest);
  assert.equal(rx.session, tx[0].session);
  assert.deepEqual(rx.hashes, tx[0].hashes);
  assert.ok(rx.sessionAt < rx.restoredAt && rx.restoredAt <= rx.verifiedAt);
  assert.ok(rx.firstLockAt >= rx.startedAt);
  // The virtual camera shows the code upright at 824 of 960 px; its corner markers sit slightly inside
  assert.equal(rx.hold, 'landscape');
  assert.ok(rx.codeFill > 0.75 && rx.codeFill < 0.87, `Unexpected code size: ${rx.codeFill}`);
  assert.ok(rx.codeSkew < 0.02, `Unexpected skew: ${rx.codeSkew}`);
  assert.ok(rx.frames > 0 && rx.decodeMs > 0 && rx.decodeMsP90 >= rx.decodeMs && rx.timeline.length > 0);
  assert.ok(rx.lumaTiles > 0 && rx.colorTiles >= 0, `Unexpected split: ${rx.lumaTiles} + ${rx.colorTiles}`);
  assert.ok(rx.timeline.every(part => !part || (part.length === 3 && part[2] <= part[0])));
  const [sender] = tx;
  const table = summarize([sender, rx, rx]);
  assert.match(table, /standard \| landscape \| 63000 \| 1 \|/);
  assert.match(table, /standard \| landscape \| [78]\d% \| \d% \|/);
  const { hold, codeFill, codeSkew, frames, lumaTiles, colorTiles, decodeMs, decodeMsP90, timeline, ...older } = rx;
  assert.match(summarize([sender, older]), /\(viewport\) \| 63000 \| 1 \|/);
  assert.match(table, /incomplete receiver records: 0/);
  for (const change of [{ status: 'interrupted' }, { hashes: [] }, { digest: 'a'.repeat(64) }, { verifiedAt: null }]) {
    assert.match(summarize([sender, { ...rx, ...change }]), /incomplete receiver records: 1/);
  }
  assert.deepEqual(posts, []);
  console.log('PASS measured sender, size limit, virtual camera verification, local export, deduplication and rejection of mismatches');
} finally {
  await browser.close();
  server.kill();
}
