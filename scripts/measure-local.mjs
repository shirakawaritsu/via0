// Served only in --measure mode. No POST endpoint, storage or camera captures.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function startLocalMeter(engine) {
  const runs = [];
  let rx, tx;
  const save = document.createElement('button');
  save.type = 'button';
  save.style.cssText = 'position:fixed;bottom:6px;right:6px;z-index:99999;padding:6px;background:#fff;color:#101828;border:1px solid';
  const refresh = () => { save.textContent = '計測ログを保存 (' + runs.length + ')'; };
  refresh();
  save.onclick = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(runs, null, 2)], { type: 'application/json' }));
    link.download = 'via0-measure-' + Date.now() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  };
  document.body.append(save);
  function begin(role) {
    const run = { id: crypto.randomUUID(), engine, role, startedAt: Date.now(), status: 'active' };
    runs.push(run);
    refresh();
    return run;
  }
  function finish(run, status) {
    if (run?.status === 'active') Object.assign(run, { status, endedAt: Date.now() });
  }
  addEventListener('pagehide', () => { finish(rx, 'page-hidden'); finish(tx, 'page-hidden'); });
  return {
    send(encoder, mode, packet, header) {
      finish(tx, 'mode-change');
      tx = begin('tx');
      Object.assign(tx, { session: encoder.sessionNonce, mode, bytes: header.totalBytes,
        hashes: header.files.map(f => f.sha256),
        digest: Array.from(packet.slice(-32), x => x.toString(16).padStart(2, '0')).join('') });
    },
    stopSend() { finish(tx, 'stopped'); },
    camera() { rx = begin('rx'); },
    lock() {
      if (rx?.status === 'active' && !rx.restoredAt) rx.firstLockAt ??= Date.now();
    },
    session(session) {
      if (rx?.session !== undefined && rx.session !== session) {
        finish(rx, 'session-change');
        rx = begin('rx');
      }
      Object.assign(rx, { session, sessionAt: Date.now(),
        orientation: innerWidth > innerHeight ? 'landscape' : 'portrait' });
    },
    restored() {
      if (rx?.status === 'active') rx.restoredAt = Date.now();
      return rx;
    },
    verified(run, bundle) {
      if (run?.status !== 'active') return;
      Object.assign(run, { verifiedAt: Date.now(), bytes: bundle.totalBytes,
        hashes: bundle.files.map(f => f.sha256), digest: bundle.digestHex });
      finish(run, 'verified');
    },
    fail(run, reason) { finish(run, reason); },
    stop(reason = 'interrupted') { finish(rx, reason); },
  };
}

// Match hooks exactly once so a changed app cannot silently produce incomplete data.
export function measurementAsset(path, source) {
  const patch = (from, to) => {
    if (source.split(from).length !== 2) throw Error('Missing or ambiguous measurement hook: ' + from);
    source = source.replace(from, () => to);
  };
  if (path === '/sdk/opticallink.js') {
    patch('crypto.getRandomValues(new Uint32Array(1))[0]', 'this.sessionNonce = crypto.getRandomValues(new Uint32Array(1))[0]');
    return source;
  }
  if (path !== '/app/main.js') return source;
  const codec = readFileSync(new URL('../site/sdk/optical-wasm.js', import.meta.url), 'utf8');
  const engine = createHash('sha256').update(Buffer.from(codec.split('"')[1], 'base64')).digest('hex');
  const after = (from, action) => patch(from, from + '\n' + action);
  after('appState.tx.running = true;', 'meter.send(encoder, appState.frameShape, packet, header);');
  after('appState.tx.encoder = nextEnc;', 'meter.send(nextEnc, nextShape, appState.tx.packet, appState.tx.header);');
  after("nextStep = 'files' } = {}) {", 'meter.stopSend();');
  after('const gen = ++appState.rxGen;', 'meter.camera();');
  after("if (ev.type === 'session') {", 'meter.session(ev.session);');
  after('const isLockedNow = Boolean(p?.corners && p.inliers >= 14);', 'if (isLockedNow) meter.lock();');
  after('async function renderReceivedBundle(bytes, gen) {', 'const run = meter.restored();');
  after('const bundle = await unpackBundle(bytes);', 'if (gen === appState.rxGen) meter.verified(run, bundle);');
  patch("stopCameraReceive({ keepResult: false, restoreFocus: true });\n    showRxError(err.message",
    "meter.fail(run, 'verification-error');\n    stopCameraReceive({ keepResult: false, restoreFocus: true });\n    showRxError(err.message");
  after('const onWorkerError = () => {\n      if (gen !== appState.rxGen) return;', "meter.stop('worker-error');");
  after("const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';",
    "meter.stop(denied ? 'permission-denied' : 'camera-error');");
  after('function stopCameraReceive({ keepResult = false, restoreFocus = false } = {}) {', 'meter.stop();');
  patch("if ('serviceWorker' in navigator &&", "if (false &&");
  return 'const meter = (' + startLocalMeter.toString() + ')(' + JSON.stringify(engine) + ');\n' + source;
}
