/* via0 Camera Worker — pure OpticalLink Wasm decoder (NV12/I420 zero-copy + VideoFrame + OffscreenCanvas RGBA fallback). */
const qs = self.location?.search || '';
importScripts(`optical-wasm.js${qs}`, `opticallink.js${qs}`);

let decoder = null;
let generation = 0;
let activeTrack = null;
let activeReader = null;
let fallbackCanvas = null;
let cameraPixels = null;
let idle = false;
let nextPoll = 0;

function rgbaToNv12Plane(data, width, height, stride = width * 4, offset = 0) {
  const yPlane = new Uint8Array(width * height);
  for (let row = 0, i = 0; row < height; row++) {
    let p = offset + row * stride;
    for (let x = 0; x < width; x++, i++, p += 4) {
      yPlane[i] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2] + 128) >> 8;
    }
  }
  const cw = Math.floor(width / 2);
  const ch = Math.floor(height / 2);
  const uv = new Uint8Array(cw * ch * 2);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = offset + 2 * y * stride + x * 8;
      const i = (y * cw + x) * 2;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      uv[i]     = 128 + ((-43 * r - 85 * g + 128 * b) >> 8);
      uv[i + 1] = 128 + ((128 * r - 107 * g - 21 * b) >> 8);
    }
  }
  return { data: yPlane, width, height, stride: width, offset: 0, uv, uvStride: 2 * cw };
}

function reset() {
  decoder?.close?.();
  decoder = new OpticalLink.BinaryDecoder(event => {
    const transfer = event.bytes ? [event.bytes.buffer] : [];
    postMessage(event, transfer);
  });
}

reset();

async function consume(frame, token) {
  let lease = null;
  try {
    const width = frame.visibleRect.width;
    const height = frame.visibleRect.height;
    let plane;
    try {
      const native = /^(?:NV12|I420|I422|I444|I420A)$/.test(frame.format);
      const options = native ? undefined : { format: 'RGBA' };
      const size = frame.allocationSize(options);
      lease = native ? decoder.borrowFrame(size) : null;
      if (!lease && (!cameraPixels || cameraPixels.length !== size)) cameraPixels = new Uint8Array(size);
      const data = lease ? lease.data : cameraPixels;
      const layouts = await frame.copyTo(data, options);
      const [layout] = layouts;
      plane = native
        ? { data, width, height, offset: layout.offset, stride: layout.stride }
        : rgbaToNv12Plane(data, width, height, layout.stride, layout.offset);
      if (frame.format === 'NV12') {
        plane.uv = data.subarray(layouts[1].offset);
        plane.uvStride = layouts[1].stride;
      } else if (native) {
        plane.chromaPlanes = layouts.slice(1, 3);
        plane.subX = frame.format === 'I444' ? 1 : 2;
        plane.subY = frame.format.startsWith('I420') ? 2 : 1;
      }
    } catch {
      lease?.release();
      lease = null;
      if (typeof OffscreenCanvas !== 'function') throw new Error('カメラの画素形式を読み取れません。');
      if (!fallbackCanvas || fallbackCanvas.width !== width || fallbackCanvas.height !== height) {
        fallbackCanvas = new OffscreenCanvas(width, height);
      }
      const ctx = fallbackCanvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(frame, 0, 0, width, height);
      plane = rgbaToNv12Plane(ctx.getImageData(0, 0, width, height).data, width, height);
    }
    if (token !== generation) return null;
    const t0 = performance.now();
    const progress = decoder.pushLuma(plane, frame.timestamp || Math.round(performance.now() * 1000));
    const decodeMs = performance.now() - t0;
    return progress ? { ...progress, decodeMs } : progress;
  } finally {
    lease?.release();
    frame?.close?.();
  }
}

async function startTrackLoop(track, token) {
  let reader = null;
  try {
    const processor = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 });
    reader = processor.readable.getReader();
    activeReader = reader;
    activeTrack = track;
    postMessage({ type: 'capture-started', path: 'track' });
    while (token === generation) {
      const { value, done } = await reader.read();
      if (done) break;
      if (token !== generation) {
        value.close();
        break;
      }
      if (idle && performance.now() < nextPoll) {
        value.close();
        continue;
      }
      nextPoll = performance.now() + 750;
      const progress = await consume(value, token);
      if (token === generation) postMessage({ type: 'progress', progress });
    }
    if (token === generation) postMessage({ type: 'use-canvas' });
  } catch {
    if (token === generation) postMessage({ type: 'use-canvas' });
  } finally {
    reader?.releaseLock();
    track.stop();
    if (activeReader === reader) activeReader = null;
    if (activeTrack === track) activeTrack = null;
  }
}

function stop() {
  generation++;
  activeReader?.cancel().catch(() => {});
  activeTrack?.stop();
}

onmessageerror = () => {
  postMessage({ type: 'capture-error', text: 'カメラ映像の受け渡しに失敗しました。' });
};

onmessage = async ({ data: msg }) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'idle') { idle = Boolean(msg.value); nextPoll = 0; return; }
  if (msg.type === 'probe') {
    postMessage({ type: 'capabilities', track: typeof MediaStreamTrackProcessor === 'function' });
    return;
  }
  if (msg.type === 'reset') {
    stop();
    idle = false;
    reset();
    return;
  }
  if (msg.type === 'track') {
    stop();
    void startTrackLoop(msg.track, generation);
    return;
  }
  if (msg.type === 'rgba') {
    const token = generation;
    try {
      const plane = rgbaToNv12Plane(msg.rgba, msg.width, msg.height);
      const t0 = performance.now();
      const rawProgress = decoder.pushLuma(plane, msg.timestamp);
      const decodeMs = performance.now() - t0;
      const progress = rawProgress ? { ...rawProgress, decodeMs } : rawProgress;
      if (token === generation) postMessage({ type: 'progress', progress, request: msg.request });
    } catch (err) {
      if (token === generation) postMessage({ type: 'capture-error', text: err?.message || 'フレーム処理エラー', request: msg.request });
    }
    return;
  }
  if (msg.type === 'luma' || msg.type === 'video-frame') {
    const token = generation;
    try {
      let progress;
      if (msg.type === 'video-frame') {
        progress = await consume(msg.frame, token);
      } else {
        const t0 = performance.now();
        const rawProgress = decoder.pushLuma(msg.plane, msg.timestamp);
        const decodeMs = performance.now() - t0;
        progress = rawProgress ? { ...rawProgress, decodeMs } : rawProgress;
      }
      if (token === generation) postMessage({ type: 'progress', progress, request: msg.request });
    } catch (err) {
      if (msg.type === 'video-frame') msg.frame?.close?.();
      if (token === generation) postMessage({ type: 'capture-error', text: err?.message || 'フレーム処理エラー', request: msg.request });
    }
  }
};
