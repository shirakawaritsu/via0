import {
  createSamplePdfBytes,
  createSamplePdfWithJpegBytes,
  createSampleWavBytes,
  estimateTransferTime,
  formatBytes,
  inspectImageHeader,
  measureBundle,
  packBundle,
  safeMimeType,
  sanitizeFilename,
  unpackBundle,
} from '../sdk/bundle.js?v=62';
import { renderQrSvg } from '../sdk/qr.js?v=62';
import { initAtmosphere, renderAtmosphere } from './atmosphere.js?v=62';
import { initEnding } from './letter.js?v=62';

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));
const MAX_BUNDLE_BYTES = 40 * 1024 * 1024;

const appState = {
  viewMode: 'site',        // 'site' | 'receive'
  sendStep: 'files',       // 'files' | 'phone' | 'stream'
  rawEntries: [],
  frameShape: 'turbo',     // 'turbo' (wide) | 'standard' (square)
  noteComposerOpen: false,
  displayHz: 60,
  sendErrorKind: '',       // '' | 'size' | 'other'
  txGen: 0,
  rxGen: 0,
  tx: {
    running: false,
    paused: false,
    pausedByQr: false,
    encoder: null,
    packet: null,
    header: null,
    rafId: 0,
    glState: null,
    ctx2d: null,
    wakeLock: null,
    glListenerBound: false,
  },
  rx: {
    active: false,
    stream: null,
    worker: null,
    pumpMode: '',          // 'rvfc' | 'raf' | ''
    pumpHandle: 0,
    busy: false,
    reqSeq: 0,
    sessionBytes: 0,
    startedAt: 0,
    decodeMsSum: 0,
    decodeFrames: 0,
    wakeLock: null,
    receivedUrls: [],
    lastMilestonePct: -1,
    lastLockState: null,
    lastHudLocked: null,
    speedSamples: [],
    lastHudAt: 0,
    smoothedKbps: 0,
    receivingHudShown: false,
  },
};

let nextEntryId = 1;
let dragDepth = 0;
let opticalLinkPromise = null;

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = false;
    el.onload = () => resolve();
    el.onerror = () => {
      el.remove();
      reject(new Error(`送信エンジンの読み込みに失敗しました（${src}）。通信環境をご確認のうえ再試行してください。`));
    };
    document.head.appendChild(el);
  });
}

function ensureOpticalLink() {
  if (globalThis.OpticalLink?.BinaryEncoder) {
    return Promise.resolve(globalThis.OpticalLink);
  }
  if (!opticalLinkPromise) {
    opticalLinkPromise = (async () => {
      if (!globalThis.OpticalWasm) {
        await loadClassicScript('./sdk/optical-wasm.js?v=62');
      }
      if (!globalThis.OpticalLink?.BinaryEncoder) {
        await loadClassicScript('./sdk/opticallink.js?v=62');
      }
      if (!globalThis.OpticalLink?.BinaryEncoder) {
        throw new Error('送信エンジンの初期化に失敗しました。ページを再読み込みしてください。');
      }
      return globalThis.OpticalLink;
    })().catch(err => {
      opticalLinkPromise = null;
      throw err;
    });
  }
  return opticalLinkPromise;
}

globalThis.__via0EnsureOpticalLink = ensureOpticalLink;

function isTouchPhone() {
  return Boolean(window.matchMedia?.('(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 520px) and (max-width: 960px)').matches);
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function scrollWorkspaceIntoView() {
  $('#workspace')?.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'start',
  });
}

// Quietly measure monitor refresh rate (60 / 90 / 120 / 144 / 240 Hz)
function detectDisplayHz() {
  let last = 0;
  const deltas = [];
  function sample(now) {
    if (last > 0) {
      const d = now - last;
      if (d > 2 && d < 50) deltas.push(d);
    }
    last = now;
    if (deltas.length < 16) {
      requestAnimationFrame(sample);
      return;
    }
    deltas.sort((a, b) => a - b);
    const med = deltas[Math.floor(deltas.length / 2)];
    const rawHz = 1000 / med;
    appState.displayHz = [240, 144, 120, 90, 60].find(hz => Math.abs(rawHz - hz) <= hz * 0.14) || 60;
    updateSendSummary();
  }
  requestAnimationFrame(sample);
}

const boundGlCanvases = new WeakSet();

// WebGL2 Zero-Copy Blitter (preserveDrawingBuffer: true prevents black-out on pause/resize; auto 2D fallback on context loss)
function createWebGLBlitter(canvas, onLost) {
  if (!boundGlCanvases.has(canvas)) {
    boundGlCanvases.add(canvas);
    canvas.addEventListener('webglcontextlost', e => {
      e.preventDefault();
      onLost?.();
    });
  }

  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    desynchronized: true,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });
  if (!gl || gl.isContextLost()) return null;

  const vsSrc = `#version 300 es
    const vec2 pos[4] = vec2[4](vec2(-1.0,-1.0), vec2(1.0,-1.0), vec2(-1.0,1.0), vec2(1.0,1.0));
    const vec2 uv[4]  = vec2[4](vec2(0.0,1.0),   vec2(1.0,1.0),  vec2(0.0,0.0),  vec2(1.0,0.0));
    out vec2 vUv;
    void main() {
      vUv = uv[gl_VertexID];
      gl_Position = vec4(pos[gl_VertexID], 0.0, 1.0);
    }`;
  const fsSrc = `#version 300 es
    precision mediump float;
    in vec2 vUv;
    uniform sampler2D uTex;
    out vec4 outColor;
    void main() {
      outColor = texture(uTex, vUv);
    }`;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;

  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  const vao = gl.createVertexArray();
  return {
    gl,
    prog,
    tex,
    vao,
    texW: 0,
    texH: 0,
    draw(pixels, w, h) {
      if (gl.isContextLost()) return false;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (this.texW !== w || this.texH !== h) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        this.texW = w;
        this.texH = h;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    },
  };
}

function initWebGLBlitter(canvas) {
  return createWebGLBlitter(canvas, () => {
    appState.tx.glState = null;
    appState.tx.ctx2d = canvas.getContext('2d');
  });
}

async function acquireWakeLock() {
  if (!navigator.wakeLock?.request || document.visibilityState !== 'visible') return null;
  try { return await navigator.wakeLock.request('screen'); } catch { return null; }
}

// ============================================================================
// Workspace Chrome, Safe View Transition Morphing & View Mode Routing
// ============================================================================
let activeTransition = null;
function runStageMorph(mutate, afterDom) {
  if (!prefersReducedMotion() && typeof document.startViewTransition === 'function') {
    try {
      activeTransition?.skipTransition?.();
      const vt = document.startViewTransition(() => {
        mutate();
        afterDom?.();
      });
      activeTransition = vt;
      vt.updateCallbackDone?.then?.(() => { afterDom?.(); }).catch?.(() => {});
      vt.finished?.finally?.(() => {
        if (activeTransition === vt) activeTransition = null;
      });
      return;
    } catch {}
  }
  mutate();
  afterDom?.();
}

function getPrimaryFileActionBtn() {
  return $('#btn-to-phone-step');
}

function syncSendStepCtaRoles(entryCount, overLimit) {
  const toPhoneBtn = $('#btn-to-phone-step');
  const canStart = entryCount > 0 && !overLimit;
  if (toPhoneBtn) {
    toPhoneBtn.disabled = !canStart;
  }
}

function setSendStep(nextStep, { focus = true, morph = true } = {}) {
  const target = nextStep === 'phone' ? 'phone' : 'files';
  if (appState.tx.running) {
    stopTransmission({ nextStep: target, restoreFocus: focus });
    return;
  }
  const apply = () => {
    appState.sendStep = target;
    if (target === 'phone') {
      appState.noteComposerOpen = false;
      if (!$('#prep-qr-svg')?.firstElementChild) renderPrepQr();
    }
    renderSendFiles();
    updateSendSummary();
  };
  const focusAfter = () => {
    if (!focus) return;
    if (target === 'phone') {
      $('#phone-step-title')?.focus({ preventScroll: true });
    } else {
      (appState.rawEntries.length > 0 ? getPrimaryFileActionBtn() : $('#btn-pick-files'))?.focus({ preventScroll: true });
    }
  };
  if (morph) runStageMorph(apply, focusAfter);
  else {
    apply();
    focusAfter();
  }
}

function syncWorkspaceChrome() {
  const step = appState.tx.running ? 'stream' : appState.sendStep;
  const filesPane = $('#send-step-files');
  const phonePane = $('#send-step-phone');
  const txPane = $('#tx-active-stage');
  if (filesPane) filesPane.hidden = step !== 'files';
  if (phonePane) phonePane.hidden = step !== 'phone';
  if (txPane) txPane.hidden = step !== 'stream';

  const entries = getActiveSendEntries();
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes.length, 0);
  const est = estimateTransferTime(totalBytes);
  const canStream = entries.length > 0 && !est.overLimit;

  const btnFiles = $('#btn-step-files');
  const btnPhone = $('#btn-step-phone');
  const btnStream = $('#btn-step-stream');
  const stepBtns = [
    ['files', btnFiles],
    ['phone', btnPhone],
    ['stream', btnStream],
  ];
  for (const [key, btn] of stepBtns) {
    if (!btn) continue;
    if (key === step) btn.setAttribute('aria-current', 'step');
    else btn.removeAttribute('aria-current');
  }
  if (btnFiles) {
    btnFiles.disabled = false;
    if (appState.rawEntries.length > 0 && step !== 'files') btnFiles.dataset.done = 'true';
    else delete btnFiles.dataset.done;
  }
  if (btnPhone) {
    btnPhone.disabled = false;
    if (step === 'stream') btnPhone.dataset.done = 'true';
    else delete btnPhone.dataset.done;
  }
  if (btnStream) {
    btnStream.disabled = !appState.tx.running && !canStream;
    delete btnStream.dataset.done;
  }

  const quickBar = $('#tray-quick-bar');
  if (quickBar) {
    quickBar.hidden = !(step === 'files'
      && !appState.noteComposerOpen
      && appState.rawEntries.length === 0);
  }
  const stateBar = $('#win-state-bar');
  if (stateBar) {
    stateBar.textContent = appState.tx.running
      ? (appState.tx.paused ? 'PAUSED · 0 B UPLOAD' : 'STREAMING · 0 B UPLOAD')
      : 'READY · 0 B UPLOAD';
  }
}

function setViewMode(mode, { focusPrimary = false, scrollTarget = '' } = {}) {
  const next = mode === 'receive' ? 'receive' : 'site';
  const changed = appState.viewMode !== next || document.documentElement.dataset.view !== next;
  appState.viewMode = next;
  document.documentElement.dataset.view = next;

  if (next === 'receive') {
    if (appState.tx.running) stopTransmission({ keepView: false, animate: false, restoreFocus: false });
    if (changed) window.scrollTo(0, 0);
    renderAtmosphere();
    if (focusPrimary) $('#btn-start-cam')?.focus();
  } else {
    if (appState.rx.active) stopCameraReceive({ keepResult: false, restoreFocus: false });
    if (!$('#prep-qr-svg')?.firstElementChild) renderPrepQr();
    renderAtmosphere();
    if (scrollTarget) {
      $(scrollTarget)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
  }
}

// The epilogue's QR opens the same receiver as /?view=art#r. Older pages ignore the query.
const isArtView = () => document.documentElement.dataset.rx === 'art';

function syncArtView() {
  const art = appState.viewMode === 'receive'
    && new URLSearchParams(window.location.search).get('view') === 'art';
  if (art) document.documentElement.dataset.rx = 'art';
  else delete document.documentElement.dataset.rx;
  $('#btn-start-cam').textContent = art ? 'カメラを起動して絵を見る' : 'カメラを起動して受け取る';
}

function leaveReceiver() {
  const u = new URL(window.location.href);
  u.searchParams.delete('view');
  u.hash = '';
  try { history.replaceState(null, '', u); } catch {}
  stopCameraReceive({ keepResult: false, restoreFocus: false });
  setViewMode('site');
  syncArtView();
  window.scrollTo(0, 0);
}

function renderArtResult(host, bundle, elapsedSec, url, shareFiles, canShare) {
  const f = bundle.files[0];
  $('#rx-page').classList.add('has-art');
  $('#rx-art-name').textContent = f.name;

  const sheet = document.createElement('div');
  sheet.className = 'rx-art-sheet';
  const img = document.createElement('img');
  img.src = url;
  img.alt = f.name;
  sheet.appendChild(img);

  const row = document.createElement('div');
  row.className = 'rx-art-actions';
  const again = document.createElement('button');
  again.type = 'button';
  again.id = 'btn-rx-again';
  again.className = 'btn btn--sec';
  again.textContent = 'もう一度読み取る';
  again.addEventListener('click', () => void startCameraReceive());
  const save = document.createElement('a');
  save.className = 'btn btn--primary';
  save.href = url;
  save.download = f.name;
  save.textContent = '保存';
  if (canShare) {
    save.addEventListener('click', async e => {
      if (!navigator.share) return;
      e.preventDefault();
      try { await navigator.share({ files: shareFiles }); }
      catch (err) {
        if (err?.name !== 'AbortError') showRxError('保存メニューを開けませんでした。絵を長押しして保存してください。');
      }
    });
  }
  row.append(again, save);

  const meta = document.createElement('p');
  meta.className = 'rx-art-meta tabular';
  meta.textContent = `欠けなし確認済み${elapsedSec > 0 ? ` · ${formatRxDuration(elapsedSec)}` : ''}`;
  host.append(sheet, row, meta);
}

function showSendError(msg, kind = 'other') {
  const el = $('#send-error');
  if (!el) return;
  el.textContent = msg || '';
  appState.sendErrorKind = msg ? kind : '';
}

function showRxError(msg) {
  const el = $('#rx-error');
  if (!el) return;
  el.textContent = msg || '';
}

function announceRx(msg) {
  const live = $('#rx-live-status');
  if (live && msg) live.textContent = msg;
}

// ============================================================================
// Send Flow (Blob URL Ownership, Image Safety Check, Progressive Disclosure)
// ============================================================================
function revokeAllSendUrls() {
  for (const item of appState.rawEntries) {
    if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  }
}

function getActiveSendEntries() {
  return appState.rawEntries;
}

async function addFilesFromBlobList(fileObjs, { morph = true } = {}) {
  showSendError('');
  appState.noteComposerOpen = false;
  appState.sendStep = 'files';
  const wasEmpty = appState.rawEntries.length === 0;
  let runningBytes = appState.rawEntries.reduce((sum, e) => sum + e.bytes.length, 0);
  let rejectedMsg = '';

  for (const file of fileObjs) {
    if (appState.rawEntries.length >= 64) {
      rejectedMsg = '一度にまとめて送れるのは64ファイルまでです。';
      break;
    }
    if (Number.isFinite(file.size) && (file.size > MAX_BUNDLE_BYTES || runningBytes + file.size > MAX_BUNDLE_BYTES)) {
      rejectedMsg = '合計サイズが上限（40 MiB）を超えるため、超過ファイルは読み込みませんでした。';
      continue;
    }
    let buf;
    try {
      buf = new Uint8Array(await file.arrayBuffer());
    } catch {
      rejectedMsg = 'フォルダや読み取れない項目はスキップしました。ファイル単体でお選びください。';
      continue;
    }
    if (buf.length > MAX_BUNDLE_BYTES || runningBytes + buf.length > MAX_BUNDLE_BYTES) {
      rejectedMsg = '合計サイズが上限（40 MiB）を超えるため、超過ファイルは読み込みませんでした。';
      continue;
    }
    const name = sanitizeFilename(file.name || `clipboard-${Date.now()}.png`, appState.rawEntries.length + 1);
    let type = safeMimeType(file.type, name);
    const imgInfo = inspectImageHeader(buf);
    if (imgInfo && !imgInfo.safe) {
      rejectedMsg = `画像「${name}」の解像度（${imgInfo.width}×${imgInfo.height}）が安全上限を超えているため除外しました。`;
      continue;
    }
    if (type.startsWith('image/') && !imgInfo) {
      type = 'application/octet-stream';
    }
    const entry = { id: nextEntryId++, name, type, bytes: buf, isNote: false, thumbUrl: null };
    try {
      measureBundle([...appState.rawEntries, entry]);
    } catch (err) {
      rejectedMsg = `「${name}」を追加できません。${err.message}`;
      continue;
    }
    if (type.startsWith('image/') && imgInfo?.safe) {
      entry.thumbUrl = URL.createObjectURL(new Blob([buf], { type }));
    }
    appState.rawEntries.push(entry);
    runningBytes += buf.length;
  }

  const updateUi = () => {
    renderSendFiles();
    updateSendSummary();
    if (rejectedMsg) showSendError(rejectedMsg, 'other');
  };

  if (morph && wasEmpty && appState.rawEntries.length > 0) {
    runStageMorph(updateUi);
  } else {
    updateUi();
  }
}

function renderSendFiles() {
  const emptyWrap = $('#send-empty-wrap');
  const noteBox = $('#send-note-composer');
  const selectedBox = $('#send-selected');
  const listEl = $('#send-file-list');

  if (appState.tx.running) return;

  if (appState.noteComposerOpen) {
    emptyWrap.hidden = true;
    selectedBox.hidden = true;
    noteBox.hidden = false;
    syncWorkspaceChrome();
    return;
  }

  noteBox.hidden = true;
  const entries = getActiveSendEntries();
  if (entries.length === 0) {
    emptyWrap.hidden = false;
    selectedBox.hidden = true;
    syncWorkspaceChrome();
    return;
  }

  emptyWrap.hidden = true;
  selectedBox.hidden = false;
  syncWorkspaceChrome();

  listEl.innerHTML = '';
  entries.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'file-row';

    if (item.thumbUrl && item.type.startsWith('image/')) {
      const img = document.createElement('img');
      img.className = 'file-thumb';
      img.src = item.thumbUrl;
      img.alt = item.name;
      row.appendChild(img);
    } else {
      const badge = document.createElement('div');
      badge.className = 'file-badge';
      badge.textContent = item.type === 'application/pdf'
        ? 'PDF'
        : item.type.startsWith('audio/')
          ? 'AUDIO'
          : item.isNote
            ? 'TXT'
            : 'FILE';
      row.appendChild(badge);
    }

    const info = document.createElement('div');
    info.className = 'file-info';
    const nameDiv = document.createElement('div');
    nameDiv.className = 'file-name';
    nameDiv.title = item.name;
    nameDiv.textContent = item.name;

    const subDiv = document.createElement('div');
    subDiv.className = 'file-sub tabular';
    subDiv.textContent = formatBytes(item.bytes.length);
    info.append(nameDiv, subDiv);

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'icon-circle-btn';
    rmBtn.dataset.rmIdx = String(idx);
    rmBtn.setAttribute('aria-label', `${item.name}を一覧から外す`);
    rmBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round"/></svg>';
    rmBtn.addEventListener('click', () => {
      const rawItem = appState.rawEntries.find(x => x.id === item.id);
      if (rawItem?.thumbUrl) URL.revokeObjectURL(rawItem.thumbUrl);

      appState.rawEntries = appState.rawEntries.filter(x => x.id !== item.id);
      renderSendFiles();
      updateSendSummary();
      const remainingBtns = $$('#send-file-list .icon-circle-btn');
      if (remainingBtns.length > 0) {
        remainingBtns[Math.min(idx, remainingBtns.length - 1)]?.focus();
      } else {
        $('#btn-pick-files')?.focus();
      }
    });

    row.append(info, rmBtn);
    listEl.appendChild(row);
  });
}

function updateSendSummary() {
  const entries = getActiveSendEntries();
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes.length, 0);
  const est = estimateTransferTime(totalBytes);

  const sumEl = $('#sel-summary-text');
  const etaEl = $('#sel-eta-badge');
  const allPhotos = entries.length > 0 && entries.every(e => e.type.startsWith('image/'));
  const unitLabel = allPhotos ? `写真${entries.length}枚` : `${entries.length}件`;
  if (sumEl) sumEl.textContent = `${unitLabel}（${formatBytes(totalBytes)}）`;

  const etaText = appState.frameShape === 'standard' ? est.standardText : est.turboText;
  if (etaEl) etaEl.textContent = est.overLimit ? '上限超過（最大40 MiB）' : `iPhone 16eで${etaText}`;

  const phoneSumEl = $('#phone-summary-text');
  const phoneEtaEl = $('#phone-eta-badge');
  const phoneBackBtn = $('#btn-phone-back-files');
  const startBtn = $('#btn-start-tx');
  const pickFirstBtn = $('#btn-phone-pick-first');

  if (entries.length > 0) {
    if (phoneSumEl) phoneSumEl.textContent = `${unitLabel}（${formatBytes(totalBytes)}）`;
    if (phoneEtaEl) {
      phoneEtaEl.hidden = false;
      phoneEtaEl.textContent = est.overLimit ? '上限超過（最大40 MiB）' : `iPhone 16eで${etaText}`;
    }
    if (phoneBackBtn) phoneBackBtn.textContent = 'ファイルを変更';
    if (startBtn) {
      startBtn.hidden = false;
      startBtn.disabled = est.overLimit;
    }
    if (pickFirstBtn) pickFirstBtn.hidden = true;
  } else {
    if (phoneSumEl) phoneSumEl.textContent = 'まだファイルが選ばれていません（先にスマホで受信画面を開いておけます）';
    if (phoneEtaEl) phoneEtaEl.hidden = true;
    if (phoneBackBtn) phoneBackBtn.textContent = '01へ戻る';
    if (startBtn) {
      startBtn.hidden = true;
      startBtn.disabled = true;
    }
    if (pickFirstBtn) pickFirstBtn.hidden = false;
  }

  syncSendStepCtaRoles(entries.length, est.overLimit);
  syncWorkspaceChrome();

  if (entries.length > 0 && !est.overLimit) {
    void ensureOpticalLink().catch(() => {});
  }
  if (est.overLimit) {
    showSendError('合計サイズが上限（40 MiB）を超えています。ファイルを減らしてお試しください。', 'size');
  } else if (appState.sendErrorKind === 'size') {
    showSendError('');
  }
}

function resolveReceiverQrState() {
  const u = new URL(window.location.href);
  const rxUrl = `${u.origin}${u.pathname}#r`;
  const isLocal = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i.test(u.hostname);
  const devLanUrl = document.querySelector('meta[name="via0-lan-rx-url"]')?.content?.trim() || '';
  const effectiveUrl = (isLocal && devLanUrl) ? devLanUrl : rxUrl;
  const showQr = !isLocal || Boolean(devLanUrl);
  return { effectiveUrl, showQr, isLocal, hasDevLan: Boolean(devLanUrl) };
}

function renderQrIntoBox(host, url, showQr) {
  if (!host) return;
  if (!showQr) {
    host.innerHTML = '';
    return;
  }
  try {
    host.innerHTML = renderQrSvg(url);
  } catch {
    host.innerHTML = '<div style="padding:10px;font-size:11px;color:#3d4858;text-align:center">URLが長いためQRを省略しました</div>';
  }
}

function renderPrepQr() {
  const { effectiveUrl, showQr, isLocal, hasDevLan } = resolveReceiverQrState();
  const card = $('#prep-qr-card');
  card?.classList.toggle('is-no-qr', !showQr);
  renderQrIntoBox($('#prep-qr-svg'), effectiveUrl, showQr);
  const urlEl = $('#prep-qr-url');
  if (urlEl) urlEl.textContent = effectiveUrl;
  const warnEl = $('#prep-qr-local-warn');
  if (warnEl) warnEl.hidden = showQr;
  const lanInfoEl = $('#prep-qr-lan-info');
  if (lanInfoEl) lanInfoEl.hidden = !(isLocal && hasDevLan);
}

// ~300-400KB 2400x1600 camera-grade sample canvases so "スマホ向けに軽くする" (maxEdge 2048px, q=0.86) shows real ~40%+ reduction
async function generateSamplePhotos() {
  const specs = [
    { name: '01-morning-blue.jpg', title: 'Morning Desk', c0: '#dbeafe', c1: '#3b82f6', c2: '#1e3a8a', accent: '#0ea5e9', seed: 101 },
    { name: '02-glass-light.jpg',  title: 'Glass Light',  c0: '#f1f5f9', c1: '#64748b', c2: '#0f172a', accent: '#1d74e8', seed: 202 },
    { name: '03-warm-dusk.jpg',    title: 'Warm Dusk',    c0: '#fef3c7', c1: '#f97316', c2: '#9f1239', accent: '#d97706', seed: 303 },
  ];
  const files = [];
  for (const s of specs) {
    const c = document.createElement('canvas');
    c.width = 2400;
    c.height = 1600;
    const ctx = c.getContext('2d');

    const bg = ctx.createLinearGradient(0, 0, c.width, c.height);
    bg.addColorStop(0, s.c0);
    bg.addColorStop(0.55, s.c1);
    bg.addColorStop(1, s.c2);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, c.width, c.height);

    ctx.fillStyle = s.accent;
    ctx.globalAlpha = 0.78;
    ctx.beginPath();
    ctx.arc(1660, 740, 420, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.globalAlpha = 0.85;
    ctx.fillRect(280, 380, 780, 820);
    ctx.globalAlpha = 1;

    ctx.strokeStyle = 'rgba(15, 20, 28, 0.85)';
    ctx.lineWidth = 5;
    ctx.strokeRect(96, 96, c.width - 192, c.height - 192);

    ctx.fillStyle = '#0f141c';
    ctx.font = '700 80px system-ui, sans-serif';
    ctx.fillText(s.title, 180, 260);
    ctx.font = '500 38px ui-monospace, monospace';
    ctx.fillText('2400×1600 · VIA0 SAMPLE PHOTO', 180, 1420);

    // Light subtle grain gives realistic photo entropy (~300-400 KB at 2400x1600 q=0.92)
    const imgData = ctx.getImageData(0, 0, c.width, c.height);
    const px = imgData.data;
    let seed = (s.seed * 2654435761) >>> 0;
    for (let i = 0; i < px.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const g = ((seed >>> 24) & 15) - 8;
      px[i]     = Math.max(0, Math.min(255, px[i] + g));
      px[i + 1] = Math.max(0, Math.min(255, px[i + 1] + g));
      px[i + 2] = Math.max(0, Math.min(255, px[i + 2] + g));
    }
    ctx.putImageData(imgData, 0, 0);

    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    files.push(new File([blob], s.name, { type: 'image/jpeg' }));
  }
  return files;
}

async function generateSamplePdf() {
  const c = document.createElement('canvas');
  c.width = 1654;
  c.height = 2339;
  const ctx = c.getContext('2d');
  if (!ctx) return new File([createSamplePdfBytes()], 'via0-sample-sheet.pdf', { type: 'application/pdf' });

  // Crisp A4 editorial specification & calibration sheet (~1.0 MB real JPEG-embedded PDF)
  ctx.fillStyle = '#F8F9FA';
  ctx.fillRect(0, 0, c.width, c.height);

  // Subtle architectural grid
  ctx.strokeStyle = 'rgba(24, 26, 30, 0.06)';
  ctx.lineWidth = 1;
  for (let x = 110; x <= c.width - 110; x += 64) {
    ctx.beginPath(); ctx.moveTo(x, 110); ctx.lineTo(x, c.height - 110); ctx.stroke();
  }
  for (let y = 110; y <= c.height - 110; y += 64) {
    ctx.beginPath(); ctx.moveTo(110, y); ctx.lineTo(c.width - 110, y); ctx.stroke();
  }

  // Outer frame + header bar
  ctx.strokeStyle = '#181A1E';
  ctx.lineWidth = 3;
  ctx.strokeRect(110, 110, c.width - 220, c.height - 220);
  ctx.fillStyle = '#181A1E';
  ctx.fillRect(110, 110, c.width - 220, 74);

  ctx.fillStyle = '#F4F5F7';
  ctx.font = '600 30px ui-monospace, monospace';
  ctx.fillText('via0.sample · OPTICAL TRANSFER SPEC SHEET (A4)', 150, 158);

  // Main title & copy
  ctx.fillStyle = '#181A1E';
  ctx.font = '700 68px system-ui, sans-serif';
  ctx.fillText('Optical File Delivery', 160, 310);
  ctx.fillStyle = '#4B5565';
  ctx.font = '400 32px system-ui, sans-serif';
  ctx.fillText('Delivered directly from screen light to smartphone camera.', 160, 376);
  ctx.fillText('File uploads: 0 B · Dual SHA-256 checks on device.', 160, 424);

  // Spec figures
  const specs = [
    ['0 B', 'File uploads'],
    ['0 deps', 'Rust Wasm Core'],
    ['60 fps', 'Color Tile Stream'],
  ];
  specs.forEach(([val, lbl], idx) => {
    const sx = 160 + idx * 450;
    ctx.fillStyle = '#181A1E';
    ctx.font = '700 60px ui-monospace, monospace';
    ctx.fillText(val, sx, 560);
    ctx.fillStyle = '#4B5565';
    ctx.font = '500 26px system-ui, sans-serif';
    ctx.fillText(lbl, sx, 604);
  });

  // Color tile reference chart (visual verification target)
  const palette = ['#1F5FD1', '#0EA5E9', '#EAB308', '#F43F5E', '#181A1E', '#64748B', '#E2E8F0', '#FFFFFF'];
  const chartY = 700;
  const cols = 8;
  const rows = 5;
  const cellW = 156;
  const cellH = 128;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const cx = 160 + col * (cellW + 10);
      const cy = chartY + r * (cellH + 10);
      ctx.fillStyle = palette[(r * 3 + col) % palette.length];
      ctx.fillRect(cx, cy, cellW, cellH);
      ctx.strokeStyle = 'rgba(24, 26, 30, 0.25)';
      ctx.lineWidth = 2;
      ctx.strokeRect(cx, cy, cellW, cellH);
    }
  }

  // Lower gradient calibration strip + note
  const grad = ctx.createLinearGradient(160, 0, c.width - 160, 0);
  grad.addColorStop(0, '#181A1E');
  grad.addColorStop(0.35, '#1F5FD1');
  grad.addColorStop(0.7, '#0EA5E9');
  grad.addColorStop(1, '#F5F3EE');
  ctx.fillStyle = grad;
  ctx.fillRect(160, 1460, c.width - 320, 96);

  ctx.fillStyle = '#181A1E';
  ctx.font = '600 32px ui-monospace, monospace';
  ctx.fillText('VERIFICATION CHECKLIST', 160, 1660);
  ctx.fillStyle = '#374151';
  ctx.font = '400 28px system-ui, sans-serif';
  const notes = [
    '01. Crisp A4 page rendered locally in browser without network requests.',
    '02. Packed in VIA0B1 container with per-file and bundle SHA-256 digests.',
    '03. Sized around 1 MB so optical transfer progress and speed are visible.',
    '04. MIT License open-source core · via0 Gen-5.',
  ];
  notes.forEach((line, i) => ctx.fillText(line, 160, 1730 + i * 62));

  // Fine paper grain so JPEG compresses realistically to ~1.0 MB
  const imgData = ctx.getImageData(0, 0, c.width, c.height);
  const px = imgData.data;
  let seed = (404 * 2654435761) >>> 0;
  for (let i = 0; i < px.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const g = ((seed >>> 24) & 15) - 8;
    px[i]     = Math.max(0, Math.min(255, px[i] + g));
    px[i + 1] = Math.max(0, Math.min(255, px[i + 1] + g));
    px[i + 2] = Math.max(0, Math.min(255, px[i + 2] + g));
  }
  ctx.putImageData(imgData, 0, 0);

  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.90));
  if (!blob) return new File([createSamplePdfBytes()], 'via0-sample-sheet.pdf', { type: 'application/pdf' });
  const jpegBytes = new Uint8Array(await blob.arrayBuffer());
  const pdfBytes = createSamplePdfWithJpegBytes(jpegBytes, c.width, c.height);
  return new File([pdfBytes], 'via0-sample-sheet.pdf', { type: 'application/pdf' });
}

const endingTx = {
  running: false,
  gen: 0,
  rafId: 0,
  encoder: null,
  wakeLock: null,
  glState: null,
  ctx2d: null,
  packetPromise: null,
  packetFile: null,
};

function stopEndingStream({ bumpGen = true } = {}) {
  if (bumpGen) endingTx.gen++;
  if (endingTx.rafId) cancelAnimationFrame(endingTx.rafId);
  endingTx.rafId = 0;
  endingTx.running = false;
  endingTx.encoder?.close?.();
  endingTx.encoder = null;
  endingTx.wakeLock?.release?.().catch(() => {});
  endingTx.wakeLock = null;
  syncTxLiveChrome();
}

function syncTxLiveChrome() {
  const running = Boolean(appState.tx.running);
  const mainStreaming = running && !appState.tx.paused;
  document.documentElement.classList.toggle('is-tx-streaming', mainStreaming || endingTx.running);
  const frameEl = $('#tx-canvas-frame');
  if (frameEl) {
    frameEl.classList.toggle('is-live-cursor', mainStreaming);
    frameEl.classList.toggle('is-square', appState.frameShape === 'standard');
  }
  updateTxShapeTip();
}

function updateTxShapeTip() {
  const tip = $('#tx-shape-tip');
  const fallback = $('#tx-square-fallback');
  const isSq = appState.frameShape === 'standard';
  if (tip) {
    tip.textContent = isSq
      ? 'コードの四隅を入れたまま、できるだけ大きく映してください。'
      : 'ワイドではスマホを横向きにして、コードの四隅が入る範囲で大きく映してください。';
  }
  if (fallback) fallback.hidden = isSq;
}

function drawCurrentTxFrame(canvas, enc) {
  let drawn = false;
  if (appState.tx.glState) {
    drawn = appState.tx.glState.draw(enc.nextPixels(), enc.width, enc.height);
    if (!drawn) {
      appState.tx.glState = null;
      appState.tx.ctx2d = canvas.getContext('2d');
    }
  }
  if (!drawn && appState.tx.ctx2d) {
    if (canvas.width !== enc.width || canvas.height !== enc.height) {
      canvas.width = enc.width;
      canvas.height = enc.height;
    }
    appState.tx.ctx2d.putImageData(enc.nextFrame(), 0, 0);
  }
}

function updateTxSummaryBar() {
  const header = appState.tx.header;
  if (!header) return;
  const est = estimateTransferTime(header.totalBytes);
  const isSq = appState.frameShape === 'standard';
  const etaStr = isSq ? est.standardText : est.turboText;
  const shapeLabel = isSq ? '正方形' : 'ワイド';
  $('#tx-summary-title').textContent = `${header.files.length}件を画面に映しています（${formatBytes(header.totalBytes)}）`;
  $('#tx-summary-sub').textContent = `スマホの受信カメラでコードの四隅すべてを映し、保存できたら「送信をとめる」を押してください（${shapeLabel} · iPhone 16eで${etaStr}）`;
}

function setFrameShape(nextShape) {
  if (nextShape !== 'turbo' && nextShape !== 'standard') return;
  if (appState.frameShape === nextShape) return;
  appState.frameShape = nextShape;
  for (const btn of $$('[data-tx-shape]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.txShape === nextShape));
  }
  updateSendSummary();
  syncTxLiveChrome();
  if (appState.tx.running && appState.tx.packet) {
    appState.tx.encoder?.close?.();
    const nextEnc = new globalThis.OpticalLink.BinaryEncoder(appState.tx.packet, {
      mode: nextShape,
      displayFps: appState.displayHz,
    });
    appState.tx.encoder = nextEnc;
    updateTxSummaryBar();
    const canvas = $('#tx-canvas');
    if (canvas) drawCurrentTxFrame(canvas, nextEnc);
  }
}

function scheduleTxLoop() {
  if (appState.tx.rafId) {
    cancelAnimationFrame(appState.tx.rafId);
    appState.tx.rafId = 0;
  }
  const canvas = $('#tx-canvas');
  let last = 0;
  let hz = appState.displayHz || 60;
  const periods = [];
  const tick = now => {
    appState.tx.rafId = 0;
    if (!appState.tx.running || appState.tx.paused || !appState.tx.encoder) return;
    const enc = appState.tx.encoder;
    const elapsed = now - last;
    if (last && elapsed > 2 && elapsed < 35) {
      periods.push(elapsed);
      if (periods.length > 24) periods.shift();
      if (periods.length >= 4) {
        const sorted = [...periods].sort((a, b) => a - b);
        const rate = 1000 / sorted[Math.floor(sorted.length / 4)];
        const nearest = [60, 90, 120, 144, 240].reduce((a, b) => Math.abs(a - rate) < Math.abs(b - rate) ? a : b);
        if (nearest !== hz) {
          hz = nearest;
          appState.displayHz = nearest;
          enc.setDisplayFps?.(nearest);
        }
      }
    }
    last = now;
    drawCurrentTxFrame(canvas, enc);
    appState.tx.rafId = requestAnimationFrame(tick);
  };
  appState.tx.rafId = requestAnimationFrame(tick);
}

async function startTransmission() {
  const entries = getActiveSendEntries();
  if (!entries.length) return;
  showSendError('');

  const gen = ++appState.txGen;

  try {
    const [, { packet, header }] = await Promise.all([ensureOpticalLink(), packBundle(entries)]);
    if (gen !== appState.txGen || appState.viewMode !== 'site') return;

    stopEndingStream();
    stopTransmission({ keepView: true, restoreFocus: false, bumpGen: false });

    const encoder = new globalThis.OpticalLink.BinaryEncoder(packet, {
      mode: appState.frameShape,
      displayFps: appState.displayHz,
    });

    const canvas = $('#tx-canvas');
    if (!appState.tx.glState && !appState.tx.ctx2d) {
      appState.tx.glState = initWebGLBlitter(canvas);
      if (!appState.tx.glState) appState.tx.ctx2d = canvas.getContext('2d');
    }

    const wakeLock = await acquireWakeLock();
    if (gen !== appState.txGen || appState.viewMode !== 'site') {
      encoder.close();
      wakeLock?.release?.().catch(() => {});
      return;
    }

    appState.tx.encoder = encoder;
    appState.tx.packet = packet;
    appState.tx.header = header;
    appState.tx.running = true;
    appState.tx.paused = false;
    appState.tx.pausedByQr = false;
    appState.tx.wakeLock = wakeLock;
    appState.sendStep = 'stream';

    updateTxSummaryBar();
    $('#tx-live-dot')?.classList.remove('is-paused');

    $('#send-empty-wrap').hidden = true;
    $('#send-note-composer').hidden = true;
    $('#send-selected').hidden = true;
    $('#workspace')?.classList.add('is-expanded');
    syncTxLiveChrome();
    syncWorkspaceChrome();
    $('#tx-summary-title')?.focus({ preventScroll: true });

    scheduleTxLoop();
  } catch (err) {
    if (gen !== appState.txGen) return;
    showSendError(err.message || '送信データの準備に失敗しました。');
  }
}

function stopTransmission({ keepView = false, restoreFocus = true, bumpGen = true, nextStep = 'files' } = {}) {
  if (bumpGen) appState.txGen++;
  const txStage = $('#tx-active-stage');
  if (txStage && document.fullscreenElement === txStage) {
    document.exitFullscreen?.().catch(() => {});
  }
  appState.tx.running = false;
  appState.tx.paused = false;
  appState.tx.pausedByQr = false;
  if (appState.tx.rafId) cancelAnimationFrame(appState.tx.rafId);
  appState.tx.rafId = 0;
  appState.tx.encoder?.close?.();
  appState.tx.encoder = null;
  appState.tx.packet = null;
  appState.tx.header = null;
  appState.tx.wakeLock?.release?.().catch(() => {});
  appState.tx.wakeLock = null;
  syncTxLiveChrome();

  if (!keepView) {
    appState.sendStep = nextStep === 'phone' ? 'phone' : 'files';
    $('#tx-active-stage').hidden = true;
    $('#workspace')?.classList.remove('is-expanded');
    if (appState.sendStep === 'phone' && !$('#prep-qr-svg')?.firstElementChild) {
      renderPrepQr();
    }
    renderSendFiles();
    updateSendSummary();
    if (restoreFocus) {
      if (appState.sendStep === 'phone') {
        $('#phone-step-title')?.focus({ preventScroll: true });
      } else {
        (appState.rawEntries.length > 0 ? getPrimaryFileActionBtn() : $('#btn-pick-files'))?.focus({ preventScroll: true });
      }
    }
  }
}

// ============================================================================
// Receive Flow (Unified VideoFrame/Canvas Pump + Cover Crop Transform + SR Milestones)
// ============================================================================
function revokeReceivedUrls() {
  for (const u of appState.rx.receivedUrls) URL.revokeObjectURL(u);
  appState.rx.receivedUrls = [];
}

function clearRxOverlay() {
  const overlay = $('#cam-overlay');
  if (!overlay) return;
  const ctx = overlay.getContext('2d');
  ctx?.clearRect(0, 0, overlay.width, overlay.height);
}

function mapCornerToVideo(nx, ny, fw, fh, vw, vh) {
  if (fw && fh && vw && vh && (fw > fh) !== (vw > vh)) {
    const ang = screen.orientation?.angle ?? window.orientation ?? 0;
    return (ang === 180 || ang === -90 || ang === 270) ? [ny, 1 - nx] : [1 - ny, nx];
  }
  return [nx, ny];
}

function showRxTip(msg) {
  const el = $('#rx-tip-banner');
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
}

function fitCamViewport() {
  const video = $('#cam-video');
  const vp = $('#cam-viewport');
  if (!video || !vp || !video.videoWidth || !video.videoHeight) return;
  vp.dataset.hasStream = 'true';
}

function resetCamViewport() {
  const vp = $('#cam-viewport');
  if (!vp) return;
  delete vp.dataset.hasStream;
}

// Maps the raw camera sensor (0..1) onto the overlay, which covers the area clear of the controls.
// The corner marks outline the camera picture inside that area, so everything between them can be filled.
function drawRxGuideOverlay(progress) {
  const overlay = $('#cam-overlay');
  const video = $('#cam-video');
  if (!overlay) return;

  const rect = overlay.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  // One factor for both sides. Capping them separately stretched the frame on tall screens.
  const res = Math.min(dpr, 1280 / Math.max(rect.width, rect.height, 1));
  const targetW = Math.max(1, Math.round(rect.width * res));
  const targetH = Math.max(1, Math.round(rect.height * res));
  if (overlay.width !== targetW || overlay.height !== targetH) {
    overlay.width = targetW;
    overlay.height = targetH;
  }

  const ctx = overlay.getContext('2d');
  const w = overlay.width;
  const h = overlay.height;
  ctx.clearRect(0, 0, w, h);

  const box = video?.getBoundingClientRect() || rect;
  const vidW = video?.videoWidth || progress?.width || w;
  const vidH = video?.videoHeight || progress?.height || h;
  const scale = Math.min(box.width / vidW, box.height / vidH) * res;
  const ox = (box.left + box.width / 2 - rect.left) * res - (vidW * scale) / 2;
  const oy = (box.top + box.height / 2 - rect.top) * res - (vidH * scale) / 2;

  if (video?.videoWidth && video.videoHeight) {
    const inset = 3 * res;
    const left = Math.max(0, ox) + inset;
    const top = Math.max(0, oy) + inset;
    const right = Math.min(w, ox + vidW * scale) - inset;
    const bottom = Math.min(h, oy + vidH * scale) - inset;
    const arm = Math.min(right - left, bottom - top) * 0.09;
    ctx.beginPath();
    for (const [x, y, sx, sy] of [[left, top, 1, 1], [right, top, -1, 1], [right, bottom, -1, -1], [left, bottom, 1, -1]]) {
      ctx.moveTo(x + sx * arm, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + sy * arm);
    }
    ctx.strokeStyle = 'rgba(8, 10, 14, 0.7)';
    ctx.lineWidth = 5 * res;
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5 * res;
    ctx.stroke();
  }

  if (progress?.corners && progress.corners.length === 8) {
    const c = progress.corners;
    const mapPt = i => {
      const [mx, my] = mapCornerToVideo(c[i * 2], c[i * 2 + 1], progress.width, progress.height, vidW, vidH);
      return [mx * vidW * scale + ox, my * vidH * scale + oy];
    };

    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.lineWidth = 3.4 * res;
    ctx.beginPath();
    const p0 = mapPt(0), p1 = mapPt(1), p2 = mapPt(2), p3 = mapPt(3);
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineTo(p2[0], p2[1]);
    ctx.lineTo(p3[0], p3[1]);
    ctx.closePath();
    ctx.stroke();

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2 * res;
    ctx.stroke();
    ctx.restore();
  }
}

async function copyTextWithFallback(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below for non-HTTPS LAN environments
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatTransferProgressBytes(gotBytes, totalBytes) {
  if (totalBytes >= 1024) {
    const fmt = n => Math.round(n / 1024).toLocaleString('en-US');
    return `${fmt(gotBytes)} / ${fmt(totalBytes)} KiB`;
  }
  return `${gotBytes} / ${totalBytes} B`;
}

function formatRxDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  if (sec < 10) return `${sec.toFixed(2)}秒`;
  if (sec < 60) return `${sec.toFixed(1)}秒`;
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const rem = total % 60;
  return `${m}分${String(rem).padStart(2, '0')}秒`;
}

function formatRxSpeed(kbps) {
  if (!Number.isFinite(kbps) || kbps <= 0) return '—';
  if (kbps >= 1000) return `${Math.round(kbps).toLocaleString('en-US')} KiB/s`;
  if (kbps >= 100) return `${Math.round(kbps)} KiB/s`;
  return `${kbps.toFixed(1)} KiB/s`;
}

function formatRxMbps(bytes, sec) {
  if (!Number.isFinite(sec) || sec <= 0 || bytes <= 0) return '';
  const mbps = (bytes * 8) / (sec * 1_000_000);
  if (mbps >= 0.1) return `約${mbps.toFixed(1)} Mbps`;
  return `約${Math.max(1, Math.round(mbps * 1000))} kbps`;
}

function formatEtaText(remSec) {
  if (!Number.isFinite(remSec) || remSec < 0) return '';
  if (remSec < 1) return 'あと少し';
  if (remSec < 60) return `残り約${Math.ceil(remSec)}秒`;
  const total = Math.ceil(remSec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `残り約${m}分` : `残り約${m}分${s}秒`;
}

function resetRxHud() {
  const wrap = $('#rx-progress-wrap');
  wrap?.classList.remove('is-receiving', 'is-paused');
  const guide = $('#rx-guide');
  if (guide) guide.hidden = false;
  const sizeEl = $('#rx-size');
  if (sizeEl) {
    sizeEl.hidden = true;
    sizeEl.textContent = '';
  }
  const metrics = $('#rx-live-metrics');
  if (metrics) metrics.hidden = true;
  const speedEl = $('#rx-speed');
  if (speedEl) {
    speedEl.textContent = '—';
    speedEl.classList.remove('is-paused');
  }
  const etaEl = $('#rx-eta');
  if (etaEl) etaEl.textContent = '';
  const pctEl = $('#rx-pct');
  if (pctEl) pctEl.textContent = '0%';
  const fillEl = $('#rx-bar-fill');
  if (fillEl) fillEl.style.width = '0%';
  $('#rx-progress-bar')?.setAttribute('aria-valuenow', '0');
}

async function renderReceivedBundle(bytes, gen) {
  showRxError('');
  const elapsedSec = appState.rx.startedAt > 0
    ? Math.max(0.01, (performance.now() - appState.rx.startedAt) / 1000)
    : 0;
  try {
    const bundle = await unpackBundle(bytes);
    if (gen !== appState.rxGen) return;

    try { navigator.vibrate?.(25); } catch {}
    stopCameraReceive({ keepResult: true, restoreFocus: false });
    const camVp = $('#cam-viewport');
    if (camVp) camVp.hidden = true;
    const idleBox = $('#cam-idle-prompt');
    if (idleBox) idleBox.hidden = true;
    revokeReceivedUrls();

    const sustainedKbps = elapsedSec > 0 ? (bundle.totalBytes / 1024) / elapsedSec : 0;
    const speedLabel = elapsedSec > 0 ? formatRxSpeed(sustainedKbps) : '—';
    const mbpsText = formatRxMbps(bundle.totalBytes, elapsedSec);

    $('#rx-status-label').textContent = '受け取りが完了しました';
    announceRx(elapsedSec > 0
      ? `受け取りが完了しました。${bundle.files.length}件、${formatBytes(bundle.totalBytes)}、${formatRxDuration(elapsedSec)}、${speedLabel}、欠けなし確認済みです。`
      : `受け取りが完了しました。${bundle.files.length}件、欠けなし確認済みです。`);

    const host = $('#rx-result-host');
    host.innerHTML = '';

    const banner = document.createElement('div');
    banner.className = 'verified-banner rx-result-card tabular';

    const head = document.createElement('div');
    head.className = 'rx-result-head';
    const status = document.createElement('span');
    status.className = 'rx-result-status';
    const check = document.createElement('span');
    check.className = 'rx-check-mark';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = '✓';
    const statusText = document.createElement('span');
    statusText.textContent = '欠けなし確認済み · SHA-256一致';
    status.append(check, statusText);

    const countEl = document.createElement('span');
    countEl.className = 'rx-result-count';
    countEl.textContent = `${bundle.files.length}件`;
    head.append(status, countEl);

    const grid = document.createElement('dl');
    grid.className = 'rx-metrics-grid';

    const appendMetric = (label, value, sub) => {
      const cell = document.createElement('div');
      cell.className = 'rx-metric-cell';
      const dt = document.createElement('dt');
      dt.className = 'rx-metric-label';
      dt.textContent = label;
      const ddVal = document.createElement('dd');
      ddVal.className = 'rx-metric-val';
      ddVal.textContent = value;
      cell.append(dt, ddVal);
      if (sub) {
        const ddSub = document.createElement('dd');
        ddSub.className = 'rx-metric-sub';
        ddSub.textContent = sub;
        cell.appendChild(ddSub);
      }
      grid.appendChild(cell);
    };

    appendMetric('容量', formatBytes(bundle.totalBytes));
    appendMetric('時間', formatRxDuration(elapsedSec));
    appendMetric('実効速度', speedLabel, mbpsText);

    banner.append(head, grid);
    host.appendChild(banner);

    // Reuse File instances (File extends Blob) for both Web Share API and Object URLs to avoid duplicating 40MB RAM
    const shareFiles = bundle.files.map(f => new File([f.bytes], f.name, { type: f.type }));
    const fileUrls = shareFiles.map(sf => {
      const u = URL.createObjectURL(sf);
      appState.rx.receivedUrls.push(u);
      return u;
    });

    const canWebShareFiles = typeof navigator.canShare === 'function' && (() => {
      try { return navigator.canShare({ files: shareFiles }); } catch { return false; }
    })();

    if (isArtView() && bundle.files.length === 1 && bundle.files[0].type.startsWith('image/') && bundle.files[0].previewSafe) {
      host.innerHTML = '';
      renderArtResult(host, bundle, elapsedSec, fileUrls[0], shareFiles, canWebShareFiles);
      return;
    }

    if (canWebShareFiles) {
      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'btn btn--primary';
      shareBtn.textContent = bundle.kind === 'photos'
        ? `${bundle.files.length}枚の写真をまとめて保存・共有`
        : 'ファイルをまとめて保存・共有';
      shareBtn.addEventListener('click', async () => {
        try {
          await navigator.share({ files: shareFiles, title: 'via0で受け取ったファイル' });
        } catch (err) {
          if (err?.name !== 'AbortError') {
            showRxError('共有メニューを開けませんでした。下のボタンから個別に保存できます。');
          }
        }
      });
      host.appendChild(shareBtn);
    } else if (bundle.files.length > 1) {
      const dlAllBtn = document.createElement('button');
      dlAllBtn.type = 'button';
      dlAllBtn.className = 'btn btn--primary';
      dlAllBtn.textContent = `${bundle.files.length}件すべて保存`;
      dlAllBtn.addEventListener('click', () => {
        host.querySelectorAll('a[data-rx-dl]').forEach((a, i) => setTimeout(() => a.click(), i * 180));
      });
      host.appendChild(dlAllBtn);
    }

    const appendReceiveAgain = () => {
      const againBtn = document.createElement('button');
      againBtn.type = 'button';
      againBtn.id = 'btn-rx-again';
      againBtn.className = 'btn btn--sec';
      againBtn.textContent = '続けて別のファイルを受け取る';
      againBtn.addEventListener('click', () => void startCameraReceive());
      host.appendChild(againBtn);
    };

    if (bundle.kind === 'photos' && bundle.files.every(f => f.previewSafe)) {
      const gal = document.createElement('div');
      gal.className = 'rx-gallery';
      bundle.files.forEach((f, idx) => {
        const url = fileUrls[idx];
        const card = document.createElement('div');
        card.className = 'rx-photo-card';
        const img = document.createElement('img');
        img.src = url;
        img.alt = f.name;
        const dl = document.createElement('a');
        dl.className = 'btn btn--sec btn--sm';
        dl.href = url;
        dl.download = f.name;
        dl.dataset.rxDl = '1';
        dl.textContent = '保存';
        card.append(img, dl);
        gal.appendChild(card);
      });
      host.appendChild(gal);
      appendReceiveAgain();
      return;
    }

    if (bundle.kind === 'note' && bundle.files.length === 1) {
      const f = bundle.files[0];
      const text = new TextDecoder().decode(f.bytes);
      const box = document.createElement('div');
      box.className = 'rx-note-box';
      box.textContent = text;
      const row = document.createElement('div');
      row.className = 'action-row';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn--primary btn--sm';
      copyBtn.textContent = 'テキストをコピー';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(text);
        if (ok) {
          copyBtn.textContent = 'コピーしました';
          setTimeout(() => { copyBtn.textContent = 'テキストをコピー'; }, 1800);
        } else {
          showRxError('自動コピーできませんでした。上の枠内からテキストを選択してコピーしてください。');
        }
      });
      const dl = document.createElement('a');
      dl.className = 'btn btn--sec btn--sm';
      dl.href = fileUrls[0];
      dl.download = f.name;
      dl.textContent = '.txtを保存';
      row.append(copyBtn, dl);
      host.append(box, row);
      appendReceiveAgain();
      return;
    }

    const list = document.createElement('div');
    list.className = 'file-list';
    bundle.files.forEach((f, idx) => {
      const url = fileUrls[idx];

      if (f.type.startsWith('audio/')) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = url;
        audio.className = 'rx-audio-player';
        host.appendChild(audio);
      }

      const row = document.createElement('div');
      row.className = 'file-row';
      if (f.type.startsWith('image/') && f.previewSafe) {
        const img = document.createElement('img');
        img.className = 'file-thumb';
        img.src = url;
        img.alt = f.name;
        row.appendChild(img);
      } else {
        const badge = document.createElement('div');
        badge.className = 'file-badge';
        badge.textContent = f.type === 'application/pdf' ? 'PDF' : f.type.startsWith('audio/') ? 'AUDIO' : 'FILE';
        row.appendChild(badge);
      }

      const info = document.createElement('div');
      info.className = 'file-info';
      const nm = document.createElement('div');
      nm.className = 'file-name';
      nm.textContent = f.name;
      const sub = document.createElement('div');
      sub.className = 'file-sub tabular';
      sub.textContent = formatBytes(f.size);
      info.append(nm, sub);

      const actWrap = document.createElement('div');
      actWrap.className = 'action-row';
      if (f.type === 'application/pdf') {
        const openLink = document.createElement('a');
        openLink.className = 'btn btn--sec btn--sm';
        openLink.href = url;
        openLink.target = '_blank';
        openLink.rel = 'noopener';
        openLink.textContent = '開く';
        actWrap.appendChild(openLink);
      }
      const dl = document.createElement('a');
      dl.className = 'btn btn--sec btn--sm';
      dl.href = url;
      dl.download = f.name;
      dl.dataset.rxDl = '1';
      dl.textContent = '保存';
      actWrap.appendChild(dl);

      row.append(info, actWrap);
      list.appendChild(row);
    });
    host.appendChild(list);
    appendReceiveAgain();
  } catch (err) {
    if (gen !== appState.rxGen) return;
    stopCameraReceive({ keepResult: false, restoreFocus: true });
    showRxError(err.message || '受信データの確認に失敗しました。もう一度読み取ってください。');
  }
}

async function startCameraReceive() {
  showRxError('');

  if (!navigator.mediaDevices?.getUserMedia) {
    showRxError('このブラウザではカメラを利用できません。HTTPSのSafariまたはChromeから開いてください。');
    return;
  }

  stopCameraReceive({ keepResult: false, restoreFocus: false });
  const gen = ++appState.rxGen;

  try {
    let stream;
    const openAt60 = height => navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: height },
        frameRate: { exact: 60 },
      },
    });
    try {
      // 4:3 leaves room for a larger wide code than 16:9
      stream = await openAt60(1440);
      const s = stream.getVideoTracks()[0]?.getSettings?.() || {};
      // Safari can return a large size at 30 fps despite `exact`, which blends two codes in one frame
      if (Math.min(s.width, s.height) > 1100 && s.frameRate < 50) {
        stream.getTracks().forEach(t => t.stop());
        stream = await openAt60(1080);
      }
    } catch (err) {
      if (err?.name !== 'OverconstrainedError' && err?.name !== 'NotFoundError') throw err;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 60 },
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      }
    }

    if (gen !== appState.rxGen || appState.viewMode !== 'receive') {
      stream.getTracks().forEach(t => t.stop());
      return;
    }

    const video = $('#cam-video');
    $('#cam-idle-prompt').hidden = true;
    $('#cam-viewport').hidden = false;
    video.onloadedmetadata = fitCamViewport;
    video.onresize = fitCamViewport;
    video.srcObject = stream;
    await video.play();
    fitCamViewport();

    if (gen !== appState.rxGen || appState.viewMode !== 'receive') {
      stream.getTracks().forEach(t => t.stop());
      video.srcObject = null;
      resetCamViewport();
      return;
    }

    const wakeLock = await acquireWakeLock();
    if (gen !== appState.rxGen || appState.viewMode !== 'receive') {
      stream.getTracks().forEach(t => t.stop());
      video.srcObject = null;
      resetCamViewport();
      wakeLock?.release?.().catch(() => {});
      return;
    }

    let worker = null;
    let workerRestarts = 0;
    let captureErrors = 0;
    appState.rx.stream = stream;
    appState.rx.active = true;
    document.documentElement.classList.add('is-rx-camera');
    appState.rx.busy = false;
    appState.rx.reqSeq = 0;
    appState.rx.sessionBytes = 0;
    appState.rx.startedAt = 0;
    appState.rx.decodeMsSum = 0;
    appState.rx.decodeFrames = 0;
    appState.rx.wakeLock = wakeLock;
    appState.rx.lastMilestonePct = -1;
    appState.rx.lastLockState = null;
    appState.rx.lastHudLocked = null;
    appState.rx.speedSamples = [];
    appState.rx.lastHudAt = 0;
    appState.rx.smoothedKbps = 0;
    appState.rx.receivingHudShown = false;

    const [videoTrack] = stream.getVideoTracks();
    videoTrack?.addEventListener('ended', () => {
      if (gen !== appState.rxGen || !appState.rx.active) return;
      stopCameraReceive({ keepResult: true, restoreFocus: true });
      showRxError('カメラ映像が中断されました。もう一度「カメラを起動して受け取る」を押してください。');
    }, { once: true });

    // Two-phase 720p + persistent short-exposure assist for 30fps Android cameras (no auto-zoom: always 1.0x)
    let slowFrames = 0;
    let downscaled = false;
    let exposureAdv = null;
    let expBusy = false;
    let lastExpCheckAt = 0;
    let supportsShortExp = false;
    let wbManual = false;
    let wbContinuous = false;
    let wbLocked = false;
    let wbBusy = false;
    let trackCaps = null;
    let unlockedSince = performance.now();
    let tipShown = false;
    let landscapeTipShown = false;
    let landscapeTipActive = false;
    let wideLockFrames = 0;
    let sizeState = '';
    let sizeCandidate = '';
    let sizeCandidateAt = 0;
    let speedTextAt = 0;
    let speedTextKbps = 0;
    let etaReady = false;
    // Share of the camera frame along the fuller side. Changes must last 400 ms so the hint does not flicker.
    const updateSizeState = corners => {
      const xs = corners.filter((_, i) => i % 2 === 0);
      const ys = corners.filter((_, i) => i % 2 === 1);
      const fill = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      const next = fill < 0.7 ? 'small' : fill >= 0.74 ? 'ok' : sizeState;
      const now = performance.now();
      if (next !== sizeCandidate) {
        sizeCandidate = next;
        sizeCandidateAt = now;
      }
      if (now - sizeCandidateAt >= 400) sizeState = next;
    };
    showRxTip('');
    const applyShortExposure = async () => {
      if (!videoTrack?.applyConstraints || !supportsShortExp || !trackCaps) return;
      if (gen !== appState.rxGen || !appState.rx.active || videoTrack.readyState !== 'live') return;
      const s = videoTrack.getSettings?.() || {};
      const targetExp = Math.max(trackCaps.exposureTime.min, Math.min(trackCaps.exposureTime.max, 75));
      const adv = { exposureMode: 'manual', exposureTime: targetExp };
      if (trackCaps.iso && trackCaps.iso.max > trackCaps.iso.min) {
        const baseEv = (s.iso > 0 && s.exposureTime > 0) ? Math.max(18000, s.iso * s.exposureTime) : 22500;
        adv.iso = Math.max(trackCaps.iso.min, Math.min(trackCaps.iso.max, Math.min(800, Math.round(baseEv / targetExp))));
      }
      const sizePart = downscaled ? { width: { ideal: 1280 }, height: { ideal: 720 } } : {};
      const attempts = [
        { ...sizePart, advanced: [adv] },
        { advanced: [adv] },
      ];
      if (adv.iso !== undefined) {
        const noIso = { exposureMode: 'manual', exposureTime: targetExp };
        attempts.push({ ...sizePart, advanced: [noIso] }, { advanced: [noIso] });
      }
      for (const c of attempts) {
        try {
          await videoTrack.applyConstraints(c);
          exposureAdv = c.advanced[0];
          return;
        } catch {}
      }
    };
    if (videoTrack?.applyConstraints) {
      try { trackCaps = videoTrack.getCapabilities?.(); } catch {}
      const initSettings = videoTrack.getSettings?.() || {};
      const initPx = (initSettings.width || 0) * (initSettings.height || 0);
      downscaled = initPx > 0 && initPx <= 1000000;
      const maxFps = initSettings.frameRate || trackCaps?.frameRate?.max || 60;
      supportsShortExp = Boolean(
        trackCaps?.exposureMode?.includes('manual') && trackCaps?.exposureTime?.max >= 1000 && maxFps <= 45
      );
      wbManual = Boolean(trackCaps?.whiteBalanceMode?.includes('manual'));
      wbContinuous = Boolean(trackCaps?.whiteBalanceMode?.includes('continuous'));
      if (supportsShortExp) {
        tipShown = true;
        showRxTip('30fpsカメラではPC側を「正方形」に切り替えると安定して読み取れます。');
        void (async () => {
          await new Promise(r => setTimeout(r, 50));
          if (gen !== appState.rxGen || !appState.rx.active || videoTrack.readyState !== 'live') return;
          if (!downscaled) {
            downscaled = true;
            try { await videoTrack.applyConstraints({ width: { ideal: 1280 }, height: { ideal: 720 } }); } catch {}
          }
          await new Promise(r => setTimeout(r, 350));
          if (gen !== appState.rxGen || !appState.rx.active || videoTrack.readyState !== 'live') return;
          await applyShortExposure();
          await new Promise(r => setTimeout(r, 1200));
          if (gen !== appState.rxGen || !appState.rx.active || videoTrack.readyState !== 'live') return;
          const cur = videoTrack.getSettings?.() || {};
          if (cur.exposureTime > 110 || cur.exposureMode === 'continuous') {
            await applyShortExposure();
          }
        })();
      }
    }

    $('#cam-idle-prompt').hidden = true;
    resetRxHud();
    $('#rx-progress-wrap').hidden = false;
    $('#rx-status-label').textContent = 'カラーコードを探しています…';
    announceRx('カメラを起動しました。PC画面のカラーコードに向けてください。');
    drawRxGuideOverlay(null);

    const capCanvas = document.createElement('canvas');
    const capCtx = capCanvas.getContext('2d', { willReadFrequently: true });
    let workerFrameCapture = typeof VideoFrame === 'function';
    let latestMediaTime = -1;

    const scheduleNextFrame = fn => {
      if (!appState.rx.active || gen !== appState.rxGen) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        appState.rx.pumpMode = 'rvfc';
        appState.rx.pumpHandle = video.requestVideoFrameCallback((now, meta) => fn(now, meta));
      } else {
        appState.rx.pumpMode = 'raf';
        appState.rx.pumpHandle = requestAnimationFrame(now => fn(now, null));
      }
    };

    // Unified frame pump (mediaTime dedup + VideoFrame zero-copy transfer -> RGBA fallback, fail-safe busy reset)
    const pumpFrame = (_now, metadata) => {
      if (!appState.rx.active || gen !== appState.rxGen) return;
      const imageTime = metadata?.mediaTime ?? video.currentTime;
      if (!appState.rx.busy && video.readyState >= 2 && video.videoWidth > 0 && imageTime !== latestMediaTime) {
        latestMediaTime = imageTime;
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const ts = Number.isFinite(imageTime) && imageTime > 0
          ? Math.round(imageTime * 1e6)
          : Math.round(performance.now() * 1000);
        const reqId = ++appState.rx.reqSeq;
        appState.rx.busy = true;

        let posted = false;
        if (workerFrameCapture) {
          let vf = null;
          try {
            vf = new VideoFrame(video, { timestamp: ts });
            worker.postMessage({ type: 'video-frame', frame: vf, request: reqId }, [vf]);
            posted = true;
          } catch {
            vf?.close?.();
            workerFrameCapture = false;
          }
        }

        if (!posted) {
          try {
            const scale = Math.min(1, 1280 / Math.max(vw, vh));
            const cw = Math.max(16, Math.round(vw * scale) & ~1);
            const ch = Math.max(16, Math.round(vh * scale) & ~1);
            if (capCanvas.width !== cw || capCanvas.height !== ch) {
              capCanvas.width = cw;
              capCanvas.height = ch;
            }
            capCtx.drawImage(video, 0, 0, cw, ch);
            const rgba = capCtx.getImageData(0, 0, cw, ch).data;
            worker.postMessage({ type: 'rgba', rgba, width: cw, height: ch, timestamp: ts, request: reqId }, [rgba.buffer]);
          } catch {
            appState.rx.busy = false;
          }
        }
      }
      scheduleNextFrame(pumpFrame);
    };

    let mainPumpStarted = false;
    const startMainPump = () => {
      if (mainPumpStarted || !appState.rx.active || gen !== appState.rxGen) return;
      mainPumpStarted = true;
      scheduleNextFrame(pumpFrame);
    };

    const onWorkerMessage = ({ data: ev }) => {
      if (gen !== appState.rxGen || !appState.rx.active) return;
      if (!ev || typeof ev !== 'object') return;

      if (ev.type === 'capabilities') {
        if (ev.track && typeof videoTrack?.clone === 'function') {
          let clone = null;
          try {
            clone = videoTrack.clone();
            worker.postMessage({ type: 'track', track: clone }, [clone]);
            return;
          } catch {
            clone?.stop?.();
          }
        }
        startMainPump();
        return;
      }
      if (ev.type === 'use-canvas') {
        startMainPump();
        return;
      }
      if (ev.type === 'capture-started') {
        return;
      }

      if (ev.type === 'decoder-crash') {
        restartWorker();
        return;
      }
      if (ev.type === 'capture-error') {
        appState.rx.busy = false;
        if (++captureErrors >= 30) onWorkerError();
        return;
      }
      if (ev.type === 'session') {
        appState.rx.sessionBytes = ev.lengths?.[1] || ev.lengths?.[0] || 0;
        appState.rx.startedAt = performance.now();
        appState.rx.decodeMsSum = 0;
        appState.rx.decodeFrames = 0;
        appState.rx.speedSamples = [{ t: appState.rx.startedAt, bytes: 0 }];
        appState.rx.lastHudAt = 0;
        appState.rx.smoothedKbps = 0;
        speedTextAt = 0;
        speedTextKbps = 0;
        etaReady = false;
        if (appState.rx.sessionBytes > 0) {
          const sizeEl = $('#rx-size');
          if (sizeEl) sizeEl.textContent = formatTransferProgressBytes(0, appState.rx.sessionBytes);
        }
        return;
      }
      if (ev.type === 'progress') {
        appState.rx.busy = false;
        captureErrors = 0;
        const p = ev.progress;
        if (mainPumpStarted && !downscaled && videoTrack?.applyConstraints && p?.width && p?.height && p.width * p.height > 1000000) {
          if (Number.isFinite(p.decodeMs) && p.decodeMs > 45) {
            if (++slowFrames >= 10) {
              downscaled = true;
              const downC = exposureAdv
                ? { width: { ideal: 1280 }, height: { ideal: 720 }, advanced: [exposureAdv] }
                : { width: { ideal: 1280 }, height: { ideal: 720 } };
              videoTrack.applyConstraints(downC).then(() => {
                if (supportsShortExp) setTimeout(() => void applyShortExposure(), 350);
              }).catch(() => {});
            }
          } else {
            slowFrames = 0;
          }
        }
        if (supportsShortExp && exposureAdv && !expBusy && videoTrack?.readyState === 'live') {
          const nowMs = performance.now();
          if (nowMs - lastExpCheckAt >= 2000) {
            lastExpCheckAt = nowMs;
            const cur = videoTrack.getSettings?.() || {};
            if (cur.exposureTime > 110 || cur.exposureMode === 'continuous') {
              expBusy = true;
              void applyShortExposure().finally(() => { expBusy = false; });
            }
          }
        }
        const isLockedNow = Boolean(p?.corners && p.inliers >= 14);
        if (wbManual && !supportsShortExp && !wbBusy && isLockedNow !== wbLocked && videoTrack?.applyConstraints && videoTrack.readyState === 'live') {
          wbLocked = isLockedNow;
          const wbAdv = {};
          if (isLockedNow) {
            wbAdv.whiteBalanceMode = 'manual';
            const s = videoTrack.getSettings?.() || {};
            if (Number.isFinite(s.colorTemperature) && s.colorTemperature > 0) {
              wbAdv.colorTemperature = s.colorTemperature;
            }
          } else if (wbContinuous) {
            wbAdv.whiteBalanceMode = 'continuous';
          }
          if (Object.keys(wbAdv).length) {
            wbBusy = true;
            videoTrack.applyConstraints({ advanced: [wbAdv] }).catch(() => {}).finally(() => { wbBusy = false; });
          }
        }
        if (isLockedNow) {
          unlockedSince = performance.now();
        } else if (!tipShown && performance.now() - unlockedSince >= 5000) {
          tipShown = true;
          showRxTip('PC画面のカラーコード全体が枠に入る距離に調整してください。読み取りにくいときはPC側を「正方形」にすると安定します。');
        }
        if (appState.rx.startedAt > 0 && Number.isFinite(p?.decodeMs)) {
          appState.rx.decodeMsSum += p.decodeMs;
          appState.rx.decodeFrames += 1;
        }
        drawRxGuideOverlay(p);

        // Wide code filmed while the phone is upright: suggest rotating (measured faster) once per session
        if (isLockedNow && p?.corners?.length === 8 && p.width > 0 && p.height > 0) {
          updateSizeState(p.corners);
          const c = p.corners;
          const pt = i => [c[i * 2] * p.width, c[i * 2 + 1] * p.height];
          const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
          const e1 = (dist(pt(0), pt(1)) + dist(pt(2), pt(3))) / 2;
          const e2 = (dist(pt(1), pt(2)) + dist(pt(3), pt(0))) / 2;
          const isWideCode = Math.max(e1, e2) / Math.max(1, Math.min(e1, e2)) >= 1.3;
          wideLockFrames = isWideCode ? wideLockFrames + 1 : 0;
          // Judge by the code itself. With rotation locked, a phone held sideways still reports portrait.
          const [longA, longB] = e1 >= e2 ? [pt(0), pt(1)] : [pt(1), pt(2)];
          const alongX = Math.abs(longA[0] - longB[0]) > Math.abs(longA[1] - longB[1]);
          const crosswise = isWideCode && alongX !== (p.width > p.height);
          if (landscapeTipActive && !crosswise) landscapeTipActive = false;
          if (!landscapeTipShown && wideLockFrames >= 20 && crosswise) {
            landscapeTipShown = true;
            landscapeTipActive = true;
          }
        }

        if (p?.required > 0) {
          const rank = Math.min(p.required, p.rank || 0);
          const exactPct = Math.min(99.9, (rank / p.required) * 100);
          const pct = Math.floor(exactPct);
          const locked = Boolean(p.inliers);
          $('#rx-progress-wrap')?.classList.toggle('is-paused', !locked);
          $('#rx-status-label').textContent = locked
            ? (landscapeTipActive ? 'スマホを横向きにすると速く届きます'
              : sizeState === 'small' ? 'もう少し近づくと速くなります'
              : isArtView() ? 'untitled.png を開いています'
              : sizeState === 'ok' ? '読み取り中 · この大きさでOK' : '読み取り中')
            : '画面へ戻すと続きから再開します';

          // Throttled SR announcements at milestones only (no 60fps aria-live spam)
          const milestone = Math.floor(pct / 25) * 25;
          if (locked && appState.rx.lastLockState !== true) {
            appState.rx.lastLockState = true;
            announceRx('カラーコードを捉えました。読み取り中です。');
          } else if (!locked && appState.rx.lastLockState === true) {
            appState.rx.lastLockState = false;
            announceRx('画面から外れました。もう一度かざすと続きから再開します。');
          } else if (milestone >= 25 && milestone > appState.rx.lastMilestonePct) {
            appState.rx.lastMilestonePct = milestone;
            announceRx(`読み取り ${milestone}%`);
          }

          if (!appState.rx.receivingHudShown) {
            appState.rx.receivingHudShown = true;
            $('#rx-progress-wrap')?.classList.add('is-receiving');
            const guide = $('#rx-guide');
            if (guide) guide.hidden = true;
            const sizeEl = $('#rx-size');
            if (sizeEl) sizeEl.hidden = false;
            const liveMetrics = $('#rx-live-metrics');
            if (liveMetrics) liveMetrics.hidden = false;
          }

          const now = performance.now();
          const gotBytes = appState.rx.sessionBytes > 0
            ? Math.min(appState.rx.sessionBytes, Math.round((appState.rx.sessionBytes * rank) / p.required))
            : 0;
          const samples = appState.rx.speedSamples;
          samples.push({ t: now, bytes: gotBytes });
          while (samples.length > 2 && now - samples[1].t > 750) {
            samples.shift();
          }

          const lockChanged = locked !== appState.rx.lastHudLocked;
          if (lockChanged || appState.rx.lastHudAt === 0 || now - appState.rx.lastHudAt >= 180) {
            appState.rx.lastHudLocked = locked;
            appState.rx.lastHudAt = now;
            $('#rx-bar-fill').style.width = `${exactPct.toFixed(2)}%`;
            $('#rx-progress-bar')?.setAttribute('aria-valuenow', String(pct));
            $('#rx-pct').textContent = `${pct}%`;
            const sizeElLive = $('#rx-size');
            if (sizeElLive && appState.rx.sessionBytes > 0) {
              sizeElLive.textContent = formatTransferProgressBytes(gotBytes, appState.rx.sessionBytes);
            }

            const speedEl = $('#rx-speed');
            const etaEl = $('#rx-eta');
            if (!locked) {
              if (speedEl) {
                speedEl.textContent = '一時停止';
                speedEl.classList.add('is-paused');
              }
              if (etaEl) etaEl.textContent = '画面を映すと再開';
              speedTextAt = 0;
            } else {
              speedEl?.classList.remove('is-paused');
              const oldest = samples[0] || { t: now, bytes: gotBytes };
              const dt = (now - oldest.t) / 1000;
              const db = Math.max(0, gotBytes - oldest.bytes);
              let instKbps = 0;
              if (dt >= 0.25 && db > 0) {
                instKbps = (db / 1024) / dt;
              } else if (dt >= 0.45 && db === 0) {
                instKbps = 0;
              } else if (appState.rx.startedAt > 0 && gotBytes > 0) {
                instKbps = (gotBytes / 1024) / Math.max(0.15, (now - appState.rx.startedAt) / 1000);
              }
              appState.rx.smoothedKbps = instKbps > 0
                ? (appState.rx.smoothedKbps > 0 ? appState.rx.smoothedKbps * 0.35 + instKbps * 0.65 : instKbps)
                : (dt >= 0.45 ? appState.rx.smoothedKbps * 0.35 : appState.rx.smoothedKbps);

              const dispKbps = appState.rx.smoothedKbps;
              if (dispKbps >= 1) {
                // Twice a second is readable. The estimate waits until the speed settles.
                if (now - speedTextAt >= 500 && now - appState.rx.startedAt >= 400) {
                  if (now - appState.rx.startedAt >= 1000 && Math.abs(dispKbps - speedTextKbps) < speedTextKbps * 0.25) etaReady = true;
                  speedTextAt = now;
                  speedTextKbps = dispKbps;
                  if (speedEl) speedEl.textContent = formatRxSpeed(dispKbps);
                  const remBytes = Math.max(0, appState.rx.sessionBytes - gotBytes);
                  if (etaEl) etaEl.textContent = etaReady && appState.rx.sessionBytes > 0 ? formatEtaText((remBytes / 1024) / dispKbps) : '';
                } else if (!speedTextAt && speedEl) {
                  speedEl.textContent = '計測中…';
                }
              } else {
                if (speedEl) speedEl.textContent = '計測中…';
                if (etaEl) etaEl.textContent = '';
              }
            }
          }
        }
        return;
      }
      if (ev.type === 'final' && ev.bytes) {
        void renderReceivedBundle(new Uint8Array(ev.bytes), gen);
      }
    };

    const onWorkerError = () => {
      if (gen !== appState.rxGen) return;
      appState.rx.busy = false;
      stopCameraReceive({ keepResult: false, restoreFocus: true });
      showRxError('読み取り処理でエラーが発生しました。もう一度「カメラを起動して受け取る」をお試しください。');
    };

    const attachWorker = () => {
      worker = new Worker('./sdk/camera-worker.js?v=62');
      appState.rx.worker = worker;
      worker.onmessage = onWorkerMessage;
      worker.onerror = onWorkerError;
      worker.onmessageerror = () => {
        appState.rx.busy = false;
      };
      // A running main pump simply continues with the new worker.
      if (!mainPumpStarted) worker.postMessage({ type: 'probe' });
    };

    // The camera stays on. Reception restarts from 0% because the decoder held the progress.
    const restartWorker = () => {
      if (++workerRestarts > 2) {
        onWorkerError();
        return;
      }
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      Object.assign(appState.rx, {
        busy: false,
        sessionBytes: 0,
        startedAt: 0,
        lastMilestonePct: -1,
        lastLockState: null,
        lastHudLocked: null,
        lastHudAt: 0,
        receivingHudShown: false,
      });
      resetRxHud();
      $('#rx-status-label').textContent = 'カラーコードを探しています…';
      attachWorker();
    };

    attachWorker();
  } catch (err) {
    if (gen !== appState.rxGen) return;
    const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
    showRxError(denied
      ? 'カメラの使用が許可されませんでした。ブラウザのカメラ権限をオンにしてお試しください。'
      : 'カメラを起動できませんでした。別のアプリがカメラを使用中でないかご確認ください。');
    stopCameraReceive({ keepResult: false, restoreFocus: true });
  }
}

function stopCameraReceive({ keepResult = false, restoreFocus = false } = {}) {
  appState.rxGen++;
  appState.rx.active = false;
  appState.rx.busy = false;
  document.documentElement.classList.remove('is-rx-camera');

  const video = $('#cam-video');
  if (appState.rx.pumpHandle) {
    if (appState.rx.pumpMode === 'rvfc' && typeof video?.cancelVideoFrameCallback === 'function') {
      video.cancelVideoFrameCallback(appState.rx.pumpHandle);
    } else if (appState.rx.pumpMode === 'raf') {
      cancelAnimationFrame(appState.rx.pumpHandle);
    }
    appState.rx.pumpHandle = 0;
    appState.rx.pumpMode = '';
  }

  appState.rx.worker?.postMessage({ type: 'reset' });
  appState.rx.worker?.terminate();
  appState.rx.worker = null;

  if (appState.rx.stream) {
    for (const t of appState.rx.stream.getTracks()) t.stop();
    appState.rx.stream = null;
  }
  if (video) {
    video.onloadedmetadata = null;
    video.onresize = null;
    video.srcObject = null;
  }
  resetCamViewport();

  appState.rx.wakeLock?.release?.().catch(() => {});
  appState.rx.wakeLock = null;
  clearRxOverlay();
  showRxTip('');

  const camVp = $('#cam-viewport');
  if (camVp) camVp.hidden = true;
  $('#rx-progress-wrap').hidden = true;
  appState.rx.speedSamples = [];
  appState.rx.lastHudAt = 0;
  appState.rx.smoothedKbps = 0;
  appState.rx.receivingHudShown = false;
  appState.rx.lastHudLocked = null;
  resetRxHud();
  if (!keepResult) {
    $('#rx-page').classList.remove('has-art');
    $('#rx-art-name').textContent = 'untitled.png';
    revokeReceivedUrls();
    const host = $('#rx-result-host');
    if (host) host.innerHTML = '';
    $('#cam-idle-prompt').hidden = false;
    $('#rx-status-label').textContent = '待機中';
  } else {
    const hasResult = Boolean($('#rx-result-host')?.childElementCount);
    $('#cam-idle-prompt').hidden = hasResult;
  }
  if (restoreFocus) $('#btn-start-cam')?.focus();
}

function setupSmoothAccordions() {
  for (const details of $$('.faq-list details')) {
    const summary = details.querySelector('summary');
    const body = details.querySelector('.faq-ans');
    const inner = details.querySelector('.faq-ans-inner');
    if (!summary || !body || !inner) continue;

    summary.addEventListener('click', e => {
      e.preventDefault();
      if (prefersReducedMotion() || typeof body.animate !== 'function') {
        details.classList.remove('is-closing');
        details.open = !details.open;
        return;
      }

      const isOpening = !details.open || details.classList.contains('is-closing');
      const liveRectH = details.open ? body.getBoundingClientRect().height : 0;
      const liveOp = details.open ? (parseFloat(getComputedStyle(body).opacity) || 0) : 0;

      if (details._anim) {
        details._anim.cancel();
        details._anim = null;
      }

      if (isOpening) {
        details.classList.remove('is-closing');
        details.open = true;
        const targetH = inner.offsetHeight;
        const startH = Math.min(liveRectH, targetH);
        const startOp = liveRectH > 0 ? liveOp : 0;
        const anim = body.animate(
          [
            { height: `${startH}px`, opacity: startOp },
            { height: `${targetH}px`, opacity: 1 },
          ],
          { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
        );
        details._anim = anim;
        anim.onfinish = () => {
          if (details._anim !== anim) return;
          details._anim = null;
          anim.cancel();
        };
      } else {
        const startH = liveRectH || inner.offsetHeight;
        const startOp = liveOp || 1;
        details.classList.add('is-closing');
        const anim = body.animate(
          [
            { height: `${startH}px`, opacity: startOp },
            { height: '0px', opacity: 0 },
          ],
          { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
        );
        details._anim = anim;
        anim.onfinish = () => {
          if (details._anim !== anim) return;
          details._anim = null;
          details.open = false;
          details.classList.remove('is-closing');
          anim.cancel();
        };
      }
    });
  }
}

// ============================================================================
// Wire DOM Events & Initialization
// ============================================================================
function prepareEndingPacket(file) {
  if (endingTx.packetFile === file && endingTx.packetPromise) return endingTx.packetPromise;
  endingTx.packetFile = file;
  endingTx.packetPromise = (async () => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const [, packed] = await Promise.all([
      ensureOpticalLink(),
      packBundle([{ name: file.name, type: file.type, bytes }]),
    ]);
    return packed.packet;
  })().catch(err => {
    if (endingTx.packetFile === file) {
      endingTx.packetFile = null;
      endingTx.packetPromise = null;
    }
    throw err;
  });
  return endingTx.packetPromise;
}

function drawEndingTxFrame(canvas, enc) {
  let drawn = false;
  if (endingTx.glState) {
    drawn = endingTx.glState.draw(enc.nextPixels(), enc.width, enc.height);
    if (!drawn) {
      endingTx.glState = null;
      endingTx.ctx2d = canvas.getContext('2d');
    }
  }
  if (!drawn && endingTx.ctx2d) {
    if (canvas.width !== enc.width || canvas.height !== enc.height) {
      canvas.width = enc.width;
      canvas.height = enc.height;
    }
    endingTx.ctx2d.putImageData(enc.nextFrame(), 0, 0);
  }
}

async function startEndingStream(file, canvas) {
  const gen = ++endingTx.gen;
  const packet = await prepareEndingPacket(file);
  if (gen !== endingTx.gen || appState.viewMode !== 'site') return;

  if (appState.tx.running) stopTransmission({ restoreFocus: false });
  stopEndingStream({ bumpGen: false });

  const encoder = new globalThis.OpticalLink.BinaryEncoder(packet, {
    mode: 'standard',
    displayFps: appState.displayHz,
  });

  if (!endingTx.glState && !endingTx.ctx2d) {
    endingTx.glState = createWebGLBlitter(canvas, () => {
      endingTx.glState = null;
      endingTx.ctx2d = canvas.getContext('2d');
    });
    if (!endingTx.glState) endingTx.ctx2d = canvas.getContext('2d');
  }

  const wakeLock = await acquireWakeLock();
  if (gen !== endingTx.gen || appState.viewMode !== 'site') {
    encoder.close();
    wakeLock?.release?.().catch(() => {});
    return;
  }

  endingTx.encoder = encoder;
  endingTx.wakeLock = wakeLock;
  endingTx.running = true;
  syncTxLiveChrome();

  let last = 0;
  let hz = appState.displayHz || 60;
  const periods = [];
  const tick = now => {
    endingTx.rafId = 0;
    if (!endingTx.running || !endingTx.encoder) return;
    const enc = endingTx.encoder;
    const elapsed = now - last;
    if (last && elapsed > 2 && elapsed < 35) {
      periods.push(elapsed);
      if (periods.length > 24) periods.shift();
      if (periods.length >= 4) {
        const sorted = [...periods].sort((a, b) => a - b);
        const rate = 1000 / sorted[Math.floor(sorted.length / 4)];
        const nearest = [60, 90, 120, 144, 240].reduce((a, b) => Math.abs(a - rate) < Math.abs(b - rate) ? a : b);
        if (nearest !== hz) {
          hz = nearest;
          appState.displayHz = nearest;
          enc.setDisplayFps?.(nearest);
        }
      }
    }
    last = now;
    drawEndingTxFrame(canvas, enc);
    endingTx.rafId = requestAnimationFrame(tick);
  };
  drawEndingTxFrame(canvas, encoder);
  endingTx.rafId = requestAnimationFrame(tick);
}

function init() {
  initEnding(isTouchPhone, {
    getQrState() {
      const state = resolveReceiverQrState();
      let qrSvg = '';
      if (state.showQr) {
        const artUrl = new URL(state.effectiveUrl);
        artUrl.searchParams.set('view', 'art');
        try { qrSvg = renderQrSvg(artUrl.href); }
        catch { qrSvg = '<div style="padding:10px;font-size:11px;color:#3d4858;text-align:center">URLが長いためQRを省略しました</div>'; }
      }
      return { ...state, qrSvg };
    },
    preload(file) {
      void prepareEndingPacket(file).catch(() => {});
    },
    startStream: startEndingStream,
    stopStream: stopEndingStream,
  });
  initAtmosphere();
  detectDisplayHz();
  if (document.documentElement.dataset.view !== 'receive') {
    renderPrepQr();
  }
  setupSmoothAccordions();

  // Re-render prep QR if dev:lan meta override is injected or updated dynamically
  if (typeof MutationObserver === 'function' && document.head) {
    new MutationObserver(muts => {
      if (muts.some(m => [...m.addedNodes, ...m.removedNodes].some(n => n.nodeName === 'META') || m.target?.nodeName === 'META')) {
        renderPrepQr();
      }
    }).observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });
  }

  // Re-acquire WakeLock cleanly after tab background/foreground transitions
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (appState.tx.running && !appState.tx.paused && !appState.tx.wakeLock) {
      void acquireWakeLock().then(wl => {
        if (wl && appState.tx.running && !appState.tx.paused) appState.tx.wakeLock = wl;
        else wl?.release?.().catch(() => {});
      });
    }
    if (endingTx.running && !endingTx.wakeLock) {
      void acquireWakeLock().then(wl => {
        if (wl && endingTx.running) endingTx.wakeLock = wl;
        else wl?.release?.().catch(() => {});
      });
    }
    if (appState.rx.active && !appState.rx.wakeLock) {
      void acquireWakeLock().then(wl => {
        if (wl && appState.rx.active) appState.rx.wakeLock = wl;
        else wl?.release?.().catch(() => {});
      });
    }
  });

  // Release all Blob URLs & codecs on page unload
  window.addEventListener('pagehide', () => {
    revokeAllSendUrls();
    revokeReceivedUrls();
    stopTransmission({ keepView: true, restoreFocus: false, bumpGen: false });
    stopCameraReceive({ keepResult: false, restoreFocus: false });
  });

  const fileInput = $('#file-input');
  $('#quick-pick').addEventListener('click', () => {
    setSendStep('files', { focus: false, morph: false });
    scrollWorkspaceIntoView();
    fileInput.click();
  });
  $('#quick-demo').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      setSendStep('files', { focus: false, morph: false });
      scrollWorkspaceIntoView();
      await addFilesFromBlobList(await generateSamplePhotos());
      $('#btn-to-phone-step')?.focus({preventScroll:true});
    } finally { button.disabled = false; }
  });
  $('#btn-pick-files')?.addEventListener('click', () => fileInput?.click());
  $('#btn-add-more')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    if (fileInput.files?.length) {
      await addFilesFromBlobList(Array.from(fileInput.files));
      fileInput.value = '';
    }
  });

  $('#btn-clear-files')?.addEventListener('click', () => {
    revokeAllSendUrls();
    appState.rawEntries = [];
    showSendError('');
    runStageMorph(() => {
      renderSendFiles();
      updateSendSummary();
    }, () => {
      $('#btn-pick-files')?.focus();
    });
  });

  // Flicker-free drag-and-drop using dragDepth counter + tactile pane illumination
  const dropZone = $('#send-drop-zone');
  const sendPane = $('#pc-stage-box');
  const stage = $('.glass-tray');
  const setDragVisual = on => {
    dropZone?.classList.toggle('is-dragover', on);
    sendPane?.classList.toggle('is-dragover', on);
  };
  if (stage) {
    stage.addEventListener('dragenter', e => {
      e.preventDefault();
      dragDepth++;
      setDragVisual(true);
    });
    stage.addEventListener('dragover', e => {
      e.preventDefault();
      setDragVisual(true);
    });
    stage.addEventListener('dragleave', e => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDragVisual(false);
    });
    stage.addEventListener('drop', async e => {
      e.preventDefault();
      dragDepth = 0;
      setDragVisual(false);
      if (e.dataTransfer?.files?.length) {
        const dropped = Array.from(e.dataTransfer.files);
        if (appState.tx.running) stopTransmission({ restoreFocus: false });
        await addFilesFromBlobList(dropped);
      }
    });
  }

  // Escape closes Camera Viewfinder, Note Composer, or returns from Step 02 to Step 01
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (document.querySelector('dialog[open]')) return;
      if (appState.rx.active) {
        stopCameraReceive({ keepResult: true, restoreFocus: true });
      } else if (appState.noteComposerOpen) {
        appState.noteComposerOpen = false;
        renderSendFiles();
        $('#btn-open-note')?.focus();
      } else if (appState.viewMode === 'site' && appState.sendStep === 'phone' && !appState.tx.running) {
        setSendStep('files');
      }
    }
  });

  // Global Ctrl+V / Cmd+V screenshot paste into PC Sender
  window.addEventListener('paste', async e => {
    if (appState.viewMode !== 'site' || isTouchPhone()) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT') return;
    const items = Array.from(e.clipboardData?.items || []);
    const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
    if (files.length) {
      e.preventDefault();
      if (appState.tx.running) stopTransmission({ restoreFocus: false });
      await addFilesFromBlobList(files);
    }
  });

  // Note composer (reliable focus inside and after View Transition)
  $('#btn-open-note')?.addEventListener('click', () => {
    showSendError('');
    runStageMorph(() => {
      appState.noteComposerOpen = true;
      renderSendFiles();
    }, () => {
      $('#note-textarea')?.focus();
    });
  });
  $('#btn-cancel-note')?.addEventListener('click', () => {
    showSendError('');
    runStageMorph(() => {
      appState.noteComposerOpen = false;
      renderSendFiles();
    }, () => {
      (appState.rawEntries.length > 0 ? getPrimaryFileActionBtn() : $('#btn-open-note'))?.focus();
    });
  });
  $('#btn-save-note')?.addEventListener('click', () => {
    const val = ($('#note-textarea')?.value || '').trim();
    if (!val) {
      showSendError('送るテキストを入力してください。');
      $('#note-textarea')?.focus();
      return;
    }
    const bytes = new TextEncoder().encode(val);
    const entry = {
      id: nextEntryId++,
      name: `memo-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.txt`,
      type: 'text/plain',
      bytes,
      isNote: true,
      thumbUrl: null,
    };
    try {
      measureBundle([...appState.rawEntries, entry]);
    } catch (err) {
      showSendError(err.message);
      return;
    }
    appState.rawEntries.push(entry);
    $('#note-textarea').value = '';
    appState.noteComposerOpen = false;
    appState.sendStep = 'files';
    showSendError('');
    renderSendFiles();
    updateSendSummary();
    getPrimaryFileActionBtn()?.focus();
  });

  // Quick samples (Photos, PDF, Audio) + Bento Card 1 real-sample connection
  $('#sample-photos')?.addEventListener('click', async () => {
    const photos = await generateSamplePhotos();
    await addFilesFromBlobList(photos);
  });
  $('#btn-try-sample-photos')?.addEventListener('click', async () => {
    scrollWorkspaceIntoView();
    if (appState.tx.running) stopTransmission({ restoreFocus: false });
    revokeAllSendUrls();
    appState.rawEntries = [];
    const photos = await generateSamplePhotos();
    await addFilesFromBlobList(photos);
  });
  $('#sample-pdf')?.addEventListener('click', async () => {
    const pdf = await generateSamplePdf();
    await addFilesFromBlobList([pdf]);
  });
  $('#sample-audio')?.addEventListener('click', async () => {
    const wav = new File([createSampleWavBytes()], 'sample-chime.wav', { type: 'audio/wav' });
    await addFilesFromBlobList([wav]);
  });

  $$('[data-tx-shape]').forEach(btn => {
    btn.addEventListener('click', () => setFrameShape(btn.dataset.txShape));
  });

  $('#btn-rx-to-site')?.addEventListener('click', leaveReceiver);
  $('#rx-art-close')?.addEventListener('click', leaveReceiver);
  $('#btn-tray-open-rx')?.addEventListener('click', e => {
    e.preventDefault();
    if (window.location.hash !== '#r') {
      window.location.hash = '#r';
    } else {
      setViewMode('receive', { focusPrimary: true });
    }
  });

  // Step Rail & 3-Step Flow Controls
  $('#btn-step-files')?.addEventListener('click', () => setSendStep('files'));
  $('#btn-step-phone')?.addEventListener('click', () => setSendStep('phone'));
  $('#btn-step-stream')?.addEventListener('click', () => {
    if (!appState.tx.running && appState.rawEntries.length > 0 && !$('#btn-step-stream')?.disabled) {
      void startTransmission();
    }
  });
  $('#btn-to-phone-step')?.addEventListener('click', () => setSendStep('phone'));
  $('#btn-phone-back-files')?.addEventListener('click', () => setSendStep('files'));
  $('#btn-phone-pick-first')?.addEventListener('click', () => setSendStep('files'));

  // TX Controls (Shape, optional Desktop Fullscreen, Stop; Step 02 rail returns to QR)
  $('#btn-start-tx')?.addEventListener('click', () => void startTransmission());
  $('#btn-tx-back')?.addEventListener('click', () => stopTransmission());

  const fsBtn = $('#btn-tx-fullscreen');
  const txStageEl = $('#tx-active-stage');
  if (fsBtn && txStageEl && !isTouchPhone() && document.fullscreenEnabled && typeof txStageEl.requestFullscreen === 'function') {
    fsBtn.hidden = false;
    const syncFsLabel = () => {
      const isFs = document.fullscreenElement === txStageEl;
      fsBtn.textContent = isFs ? '全画面をとじる' : '全画面';
      fsBtn.setAttribute('aria-pressed', String(isFs));
    };
    syncFsLabel();
    fsBtn.addEventListener('click', () => {
      if (document.fullscreenElement === txStageEl) {
        document.exitFullscreen?.().catch(() => {});
      } else {
        txStageEl.requestFullscreen?.().catch(() => {});
      }
    });
    document.addEventListener('fullscreenchange', syncFsLabel);
  }

  // Camera Receive Controls
  $('#btn-start-cam')?.addEventListener('click', () => void startCameraReceive());
  $('#btn-stop-cam')?.addEventListener('click', () => stopCameraReceive({ keepResult: true, restoreFocus: true }));

  const demo = $('#xor-demo');
  const equation = demo.closest('.decode-row').querySelector('.tile-strip');
  const inputs = [...equation.querySelectorAll('.piece:not(.back) svg')];
  const answer = equation.querySelector('.back svg');
  // Superimpose the two actual bitmaps. Difference blending cancels coincident dots.
  demo.addEventListener('click', () => {
    const overlay = equation.querySelector('.xor-overlay');
    if (overlay) {
      overlay.remove();
      demo.textContent = '模様を重ねてみる';
      return;
    }
    const target = answer.getBoundingClientRect();
    const layer = document.createElement('span');
    layer.className = 'xor-overlay';
    answer.parentNode.append(layer);
    for (const input of inputs) {
      const copy = input.cloneNode(true);
      layer.append(copy);
      if (!prefersReducedMotion()) {
        const start = input.getBoundingClientRect();
        copy.animate([{transform:'translateX('+(start.x-target.x)+'px)'},{transform:'translateX(0)'}],
          {duration:850,easing:'ease-in-out'});
      }
    }
    demo.textContent = '元に戻す';
    if (!prefersReducedMotion()) {
      setTimeout(() => {
        if (!layer.isConnected) return;
        layer.remove();
        demo.textContent = 'もう一度重ねる';
      }, 1750);
    }
  });

  const zoom = $('#figure-size');
  const view = $('#optic-view');
  function resizeFigure(expanded) {
    view.classList.toggle('enlarged', expanded);
    view.scrollLeft = 0;
    zoom.textContent = expanded ? '全体表示' : '拡大';
    zoom.setAttribute('aria-expanded', String(expanded));
  }
  zoom.addEventListener('click', () => resizeFigure(!view.classList.contains('enlarged')));
  window.matchMedia('(max-width:640px)').addEventListener('change', () => resizeFigure(false));

  // URL hash routing:
  // - /#r and /#receive open the dedicated Smartphone Receiver View (#rx-page)
  // - / and all other anchors open the Full Site View (smartphones see article + receive-only redirect CTA)
  const applyHashView = () => {
    const h = window.location.hash;
    if (h === '#r' || h === '#receive') {
      setViewMode('receive');
    } else {
      setViewMode('site');
    }
    syncArtView();
  };
  applyHashView();
  window.addEventListener('hashchange', () => { applyHashView(); });

  if (isTouchPhone()) {
    appState.frameShape = 'standard';
    for (const btn of $$('[data-tx-shape]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.txShape === 'standard'));
    }
    const startTxBtn = $('#btn-start-tx');
    if (startTxBtn) startTxBtn.textContent = 'カラーコードを映して確認する';
  }

  renderSendFiles();
  updateSendSummary();

  // Defer Service Worker registration until after load/idle so initial render keeps full bandwidth
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    const registerSw = () => {
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(() => navigator.serviceWorker.ready)
        .then(() => {
          document.documentElement.dataset.swReady = '1';
        })
        .catch(() => {});
    };
    const scheduleSw = () => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(registerSw, { timeout: 1000 });
      } else {
        setTimeout(registerSw, 250);
      }
    };
    if (document.readyState === 'complete') {
      scheduleSw();
    } else {
      window.addEventListener('load', scheduleSw, { once: true });
    }
  }
}

init();
