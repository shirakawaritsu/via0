/* OpticalLink synchronous binary SDK. The embedded module also works on file URLs. */
(() => {
  "use strict";
  const binary = Uint8Array.from(atob(globalThis.OpticalWasm), c => c.charCodeAt(0));
  const core = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports;
  const limit = 40 * 1024 * 1024;
  const view = (ptr, n) => new Uint8Array(core.memory.buffer, ptr, n);
  const finalizer = typeof FinalizationRegistry === "function" ? new FinalizationRegistry(dispose) : null;
  function dispose(state) {
    if (!state.ptr) return;
    state.free(state.ptr);
    state.ptr = 0;
    if (!state.borrowed && state.buf) {
      core.release(state.buf, state.size);
      state.buf = 0;
    }
  }
  function copyIn(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length > limit) throw new RangeError("Invalid optical layer");
    const ptr = core.allocate(bytes.length);
    view(ptr, bytes.length).set(bytes);
    return ptr;
  }
  class BinaryEncoder {
    constructor(bytes, {mode = "standard", displayFps = 60, preview = new Uint8Array(0)} = {}) {
      if (!["standard", "turbo"].includes(mode)) throw new RangeError("Unknown optical mode");
      const p = copyIn(preview);
      let f;
      try {
        f = copyIn(bytes);
        const ptr = core.encoder_new(p, preview.length, f, bytes.length, Number(mode === "turbo"), crypto.getRandomValues(new Uint32Array(1))[0]);
        this.width = mode === "turbo" ? 1632 : 824;
        this.height = mode === "turbo" ? 1080 : 824;
        const size = this.width * this.height * (core.draw_rgba ? 4 : 3);
        this.state = {ptr, buf: core.allocate(size), size, free: core.encoder_free};
        this.finalReady = Boolean(bytes.length);
        this.setDisplayFps(displayFps);
        finalizer?.register(this, this.state, this);
      } finally {
        core.release(p, preview.length);
        if (f !== undefined) core.release(f, bytes.length);
      }
    }
    setFinal(bytes) {
      if (!this.state.ptr) throw new Error("Encoder is closed");
      if (this.finalReady || !bytes.length) throw new Error("Expected one deferred final layer");
      const p = copyIn(bytes);
      try {
        if (!core.set_final(this.state.ptr, p, bytes.length)) throw new RangeError("Invalid final layer");
        this.finalReady = true;
      } finally { core.release(p, bytes.length); }
    }
    setDisplayFps(hz) {
      if (this.state.ptr) core.set_fast(this.state.ptr, Math.round(hz));
    }
    // Borrow only through the synchronous texture upload. Wasm growth can detach this view.
    nextPixels() {
      const {ptr, buf, size} = this.state;
      if (!ptr) throw new Error("Encoder is closed");
      core.draw_rgba(ptr, buf, size);
      return view(buf, size);
    }
    // Keep both halves of an exposure pair alive. Use snapshot for archival
    // callers retaining more than two frames or transferring the buffer.
    nextFrame({snapshot = false} = {}) {
      const pixels = this.nextPixels();
      this.frames ??= [];
      const index = this.nextIndex || 0;
      let image = this.frames[index];
      if (snapshot || !image?.data.byteLength) image = new ImageData(this.width, this.height);
      image.data.set(pixels);
      if (!snapshot) {
        this.frames[index] = image;
        this.nextIndex = 1-index;
      }
      return image;
    }
    close() { this.frames = null; finalizer?.unregister(this); dispose(this.state); }
  }
  class BinaryDecoder {
    constructor(onEvent) {
      this.state = {ptr: core.decoder_new(), buf: 0, size: 0, free: core.decoder_free};
      finalizer?.register(this, this.state, this);
      this.onEvent = onEvent;
      this.decoded = [null, null];
    }
    borrowFrame(size) {
      const state = this.state;
      if (!state.ptr || state.borrowed || !Number.isSafeInteger(size) || size < 1 || size > limit) return null;
      if (state.size < size) {
        if (state.buf) core.release(state.buf, state.size);
        state.buf = core.allocate(size);
        state.size = size;
      }
      let active = true;
      state.borrowed = true;
      return {
        data: view(state.buf, size),
        release() {
          if (!active) return;
          active = state.borrowed = false;
          if (!state.ptr && state.buf) {
            core.release(state.buf, state.size);
            state.buf = 0;
          }
        }
      };
    }
    pushLuma({data, width, height, stride = width, offset = 0, uv, uvStride = width, chromaPlanes, subX, subY}, timestamp) {
      const state = this.state;
      const n = (height - 1) * stride + width;
      if (!state.ptr) throw new Error("Decoder is closed");
      if (!(data instanceof Uint8Array) || ![width,height,stride,offset].every(Number.isSafeInteger)
          || width < 16 || height < 16 || width > 8192 || height > 8192 || offset < 0
          || stride < width || n > limit || offset + n > data.length) return {tiles: 0, inliers: 0};
      let planar = Array.isArray(chromaPlanes) && chromaPlanes.length === 2 &&
        [1, 2].includes(subX) && [1, 2].includes(subY);
      let needed = n + (uv instanceof Uint8Array && uv.length <= n ? uv.length : 0);
      if (planar) {
        const cw = Math.ceil(width / subX), ch = Math.ceil(height / subY);
        planar = chromaPlanes.every(p => p && Number.isSafeInteger(p.offset) && p.offset >= 0 &&
          Number.isSafeInteger(p.stride) && p.stride >= cw && p.stride <= 32768 &&
          p.offset + (ch - 1) * p.stride + cw <= data.length);
        if (planar) needed = Math.max(offset + n, ...chromaPlanes.map(p => p.offset + (ch - 1) * p.stride + cw));
      }
      const direct = state.borrowed && data.buffer === core.memory.buffer && data.byteOffset === state.buf;
      if (state.borrowed && !direct) return {tiles: 0, inliers: 0};
      const uvLength = uv instanceof Uint8Array ? uv.length : 0;
      const interleaved = !planar && uvLength > 0 && Number.isSafeInteger(uvStride) &&
        uvStride >= 2 * Math.floor(width / 2) && uvStride <= 32768 &&
        uvLength >= (Math.floor(height / 2) - 1) * uvStride + 2 * Math.floor(width / 2);
      const uvAddress = direct && interleaved && uv.buffer === data.buffer ? uv.byteOffset : 0;
      if (direct) {
        if (interleaved && (uvAddress < state.buf || uvAddress + uvLength > state.buf + state.size)) return {tiles: 0, inliers: 0};
        needed = planar ? needed : Math.max(offset+n, interleaved ? uvAddress-state.buf+uvLength : 0);
        if (needed > state.size) return {tiles: 0, inliers: 0};
      }
      if (needed > limit) return {tiles: 0, inliers: 0};
      if (state.size < needed) {
        if (state.buf) core.release(state.buf, state.size);
        state.size = needed;
        state.buf = core.allocate(needed);
      }
      const yPtr = state.buf + (planar || direct ? offset : 0);
      if (!direct) {
        if (planar) view(state.buf, needed).set(data.subarray(0, needed));
        else {
          view(state.buf, n).set(data.subarray(offset, offset + n));
          if (interleaved && uvLength <= state.size-n) view(state.buf+n, uvLength).set(uv);
        }
      }
      core.push(state.ptr, yPtr, n, width, height, stride, timestamp);
      if (planar) {
        const [u, v] = chromaPlanes;
        core.push_planar(state.ptr, yPtr, n, width, height, stride,
          state.buf + u.offset, needed - u.offset, u.stride,
          state.buf + v.offset, needed - v.offset, v.stride, subX, subY);
      } else if (interleaved && (direct || uvLength <= state.size-n)) {
        core.push_uv(state.ptr, direct ? uvAddress : state.buf+n, uvLength,
          Math.floor(width/2), Math.floor(height/2), uvStride, yPtr, n, stride);
      }
      const stat = i => core.stat(state.ptr,i) >>> 0;
      const lengths = [stat(7),stat(8)], checksums = [stat(9),stat(10)];
      const session = stat(14);
      if (stat(15) && this.session !== session) {
        this.session = session;
        this.decoded = [null, null];
        this.onEvent?.({type: "session", session, lengths, checksums});
      }
      for (let layer = 0; layer < 2; layer++) {
        if (!this.decoded[layer] && stat(11+layer)) {
          const bytes = view(core.result(state.ptr,layer),lengths[layer]).slice();
          this.decoded[layer] = bytes;
          this.onEvent?.({type: layer ? "final" : "preview", bytes});
        }
      }
      const inliers = stat(0);
      const corners = inliers ? Array.from({length:8}, (_,i) => core.corner(state.ptr,i) / (i%2 ? height : width)) : null;
      return {inliers, tiles:stat(1), rank:stat(4), required:stat(5), symbolBytes:stat(13), corners, width, height};
    }
    recoveredBytes() { return this.decoded[1]; }
    close() { finalizer?.unregister(this); dispose(this.state); }
  }
  globalThis.OpticalLink = {BinaryEncoder, BinaryDecoder, maxLayer: limit};
  const Legacy = globalThis.CWH?.Receiver;
  if (Legacy) {
    class CameraReceiver {
      constructor(notify) {
        this.modem = new BinaryDecoder(notify);
        this.legacy = new Legacy(notify);
        this.legacyLocked = false;
        this.modernSeen = false;
        this.legacyProbe = 0;
      }
      borrowFrame(size) { return this.legacyLocked ? null : this.modem.borrowFrame(size); }
      pushLuma(plane, time) {
        if (this.legacyLocked) {
          const result = this.legacy.pushLuma(plane,time);
          if (result.inliers) return result;
          this.legacyLocked = false;
        }
        const direct = this.modem.state.borrowed && plane.data.buffer === core.memory.buffer;
        const originalSize = plane.data.byteLength;
        const result = this.modem.pushLuma(plane,time);
        if (this.modem.session !== undefined || result.tiles > 0) {
          this.modernSeen = true;
          return result;
        }
        // Once the modern Wasm modem has CRC-validated a session or tile, never waste CPU
        // scanning blurred frames with the legacy JS decoder. Before any verified modern
        // lock, keep 1/4 legacy probing on <1.8MP streams (e.g. CWH1 1140x900) and the first
        // 16 frames of 1080p, then throttle to 1/16 on prolonged unlocked 1080p.
        const probeIdx = this.legacyProbe++;
        const legacyMask = probeIdx >= 16 && plane.width * plane.height >= 1800000 ? 15 : 3;
        if (this.modernSeen || (probeIdx & legacyMask) !== 0) {
          return result;
        }
        if (direct && !plane.data.byteLength) {
          // The modern decoder can grow memory during acquisition. The legacy
          // luma reader still needs a live view of this borrowed camera frame.
          plane = {...plane, data: view(this.modem.state.buf, originalSize)};
        }
        const old = this.legacy.pushLuma(plane,time);
        this.legacyLocked = old.tiles > 0;
        return old.tiles > 0 || !result.inliers ? old : result;
      }
      close() { this.modem.close(); }
    }
    globalThis.CWH.Receiver = CameraReceiver;
  }
})();
