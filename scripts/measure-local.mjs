// Served only in --measure mode. No POST endpoint, storage or camera captures.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function startLocalMeter(engine) {
  const runs = [];
  let rx, tx, frames = [];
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
  // Shape of the code in one camera frame. Corners are ordered by the code's own markers.
  function shape(p) {
    const pt = i => [p.corners[i * 2] * p.width, p.corners[i * 2 + 1] * p.height];
    const side = (a, b) => Math.hypot(pt(a)[0] - pt(b)[0], pt(a)[1] - pt(b)[1]);
    const [top, right, bottom, left] = [side(0, 1), side(1, 2), side(2, 3), side(3, 0)];
    const topAlongX = Math.abs(pt(0)[0] - pt(1)[0]) > Math.abs(pt(0)[1] - pt(1)[1]);
    return {
      fill: Math.max(top + bottom, right + left) / 2 / Math.max(p.width, p.height),
      skew: Math.max(Math.abs(top - bottom) / Math.max(top, bottom), Math.abs(right - left) / Math.max(right, left)),
      landscape: topAlongX === (p.width >= p.height),
    };
  }
  // Numbers only: medians over the transfer, plus tiles, decode time and brightness tiles per half second.
  function summary() {
    const at = (values, q) => values.sort((a, b) => a - b)[Math.floor((values.length - 1) * q)];
    const round = (v, n) => Math.round(v * n) / n;
    const seen = frames.filter(f => f.shape);
    if (!seen.length) return {};
    const parts = [];
    for (const f of frames) (parts[Math.floor((f.t - frames[0].t) / 500)] ??= []).push(f);
    return {
      hold: seen.filter(f => f.shape.landscape).length * 2 >= seen.length ? 'landscape' : 'portrait',
      codeFill: round(at(seen.map(f => f.shape.fill), 0.5), 1000),
      codeSkew: round(at(seen.map(f => f.shape.skew), 0.5), 1000),
      frames: frames.length,
      lumaTiles: at(frames.map(f => f.luma), 0.5),
      colorTiles: at(frames.map(f => f.tiles - f.luma), 0.5),
      decodeMs: round(at(frames.map(f => f.ms), 0.5), 10),
      decodeMsP90: round(at(frames.map(f => f.ms), 0.9), 10),
      timeline: Array.from(parts, part => part
        ? [at(part.map(f => f.tiles), 0.5), round(at(part.map(f => f.ms), 0.5), 10), at(part.map(f => f.luma), 0.5)] : null),
    };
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
    frame(p) {
      if (rx?.status !== 'active' || !rx.sessionAt || rx.restoredAt || !p || frames.length >= 20000) return;
      frames.push({ t: Date.now(), tiles: p.tiles || 0, luma: p.luma || 0, ms: p.decodeMs || 0,
        shape: p.corners?.length === 8 && p.inliers >= 14 && p.width > 0 && p.height > 0 ? shape(p) : null });
    },
    session(session) {
      if (rx?.session !== undefined && rx.session !== session) {
        finish(rx, 'session-change');
        rx = begin('rx');
      }
      frames = [];
      Object.assign(rx, { session, sessionAt: Date.now(),
        orientation: innerWidth > innerHeight ? 'landscape' : 'portrait' });
    },
    restored() {
      if (rx?.status === 'active') Object.assign(rx, { restoredAt: Date.now() }, summary());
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
  const after = (from, action) => patch(from, from + '\n' + action);
  if (path === '/sdk/opticallink.js') {
    patch('crypto.getRandomValues(new Uint32Array(1))[0]', 'this.sessionNonce = crypto.getRandomValues(new Uint32Array(1))[0]');
    // Brightness packets are read first, so the count at this point excludes color.
    after('core.push(state.ptr, yPtr, n, width, height, stride, timestamp);', 'const luma = core.stat(state.ptr, 1) >>> 0;');
    patch('return {inliers, tiles:stat(1),', 'return {inliers, luma, tiles:stat(1),');
    return source;
  }
  if (path !== '/app/main.js') return source;
  const codec = readFileSync(new URL('../site/sdk/optical-wasm.js', import.meta.url), 'utf8');
  const engine = createHash('sha256').update(Buffer.from(codec.split('"')[1], 'base64')).digest('hex');
  after('appState.tx.running = true;', 'meter.send(encoder, appState.frameShape, packet, header);');
  after('appState.tx.encoder = nextEnc;', 'meter.send(nextEnc, nextShape, appState.tx.packet, appState.tx.header);');
  after("nextStep = 'files' } = {}) {", 'meter.stopSend();');
  after('const gen = ++appState.rxGen;', 'meter.camera();');
  after("if (ev.type === 'session') {", 'meter.session(ev.session);');
  after('const isLockedNow = Boolean(p?.corners && p.inliers >= 14);', 'if (isLockedNow) meter.lock(); meter.frame(p);');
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
