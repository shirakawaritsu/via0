// via0 Atmospheric & Retro-PC Pixel Canvas Renderer
// Quiet Dot-Matrix + Organic Stipple Particle Clusters, Calm Pixel-Art Hero Preview,
// Bayer Dither Section Seams, 32x32 Bayer Emblem, and Luminous Optical-Blue Footer Horizon.
// Pure ES module (zero inline script, 100% CSP connect-src 'none' & script-src 'self' compliant).

const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

let heroTick = 0;
let heroTimer = 0;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function syncSkyBackdropHeight() {
  const backdrop = document.getElementById('sky-backdrop');
  if (!backdrop) return;
  const isRx = document.documentElement.dataset.view === 'receive';
  const leadBand = isRx
    ? document.querySelector('.rx-head')
    : document.querySelector('.act-hero');
  if (!leadBand) return;
  const totalH = isRx
    ? Math.max(220, (leadBand.offsetTop || 0) + leadBand.offsetHeight + 48)
    : Math.max(280, leadBand.offsetHeight + 24);
  backdrop.style.height = `${totalH}px`;
}

function drawStippleField(cv, opts) {
  if (!cv || !cv.parentElement) return;
  const w = cv.parentElement.clientWidth || window.innerWidth;
  const h = cv.parentElement.clientHeight || opts.fallbackH || 320;
  const cell = 2;
  const gw = Math.max(1, Math.ceil(w / cell));
  const gh = Math.max(1, Math.ceil(h / cell));
  cv.width = gw;
  cv.height = gh;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  ctx.clearRect(0, 0, gw, gh);
  if (opts.bg) {
    ctx.fillStyle = opts.bg;
    ctx.fillRect(0, 0, gw, gh);
  }

  const img = ctx.getImageData(0, 0, gw, gh);
  const d = img.data;
  const rnd = mulberry32(opts.seed || 20261208);
  const [cr, cg, cb] = opts.dotRgb || [21, 37, 61];
  const gridStep = opts.gridStep || 4; // 4 * 2px = 8px regular dot pitch
  const gridAlpha = opts.gridAlpha || 34;

  // 1) Quiet regular dot-matrix grid (also guarantees non-zero ink inside top-left 64x64)
  for (let y = 2; y < gh; y += gridStep) {
    for (let x = 2; x < gw; x += gridStep) {
      const idx = (y * gw + x) * 4;
      d[idx] = cr;
      d[idx + 1] = cg;
      d[idx + 2] = cb;
      d[idx + 3] = Math.max(d[idx + 3], gridAlpha);
    }
  }

  // 2) Organic Bayer/stipple particle clusters (粒の集合体 — fast trig-free inner loop)
  for (const cl of (opts.clusters || [])) {
    const cx = cl.nx * gw;
    const cy = cl.ny * gh;
    const rx = Math.max(18, cl.rx * Math.min(gw, gh * 1.6));
    const ry = Math.max(18, cl.ry * Math.min(gw, gh * 1.6));
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const x0 = Math.max(0, Math.floor(cx - rx * 1.32));
    const x1 = Math.min(gw - 1, Math.ceil(cx + rx * 1.32));
    const y0 = Math.max(0, Math.floor(cy - ry * 1.32));
    const y1 = Math.min(gh - 1, Math.ceil(cy + ry * 1.32));
    const strength = cl.strength || 0.72;
    const maxAlpha = cl.alpha || 110;
    const phaseSign = (cl.phase || 0) > 1 ? -1 : 1;

    for (let y = y0; y <= y1; y++) {
      const dy = (y - cy) * invRy;
      const dy2 = dy * dy;
      const rowOff = y * gw;
      const bRow = BAYER4[y & 3];
      for (let x = x0; x <= x1; x++) {
        const dx = (x - cx) * invRx;
        const dist2 = dx * dx + dy2;
        if (dist2 > 1.64) continue;
        const dist = Math.sqrt(dist2);
        const invD = dist > 1e-5 ? 1 / dist : 0;
        const c1 = dx * invD;
        const s1 = dy * invD;
        const wobble = 0.08 * phaseSign * (3 * c1 * c1 * s1 - s1 * s1 * s1) + 0.05 * (c1 * c1 - s1 * s1);
        const eff = 1 - (dist + wobble);
        if (eff <= 0) continue;
        const density = eff * Math.sqrt(eff) * strength;
        const th = (bRow[x & 3] + 0.5) * 0.0625;
        const jitter = (rnd() - 0.5) * 0.22;
        if (density + jitter > th) {
          const idx = (rowOff + x) * 4;
          const alpha = (maxAlpha * (0.45 + 0.55 * eff)) | 0;
          d[idx] = cr;
          d[idx + 1] = cg;
          d[idx + 2] = cb;
          if (alpha > d[idx + 3]) d[idx + 3] = alpha;
        }
      }
    }
  }

  ctx.putImageData(img, 0, 0);
}

function drawSkyGrain() {
  syncSkyBackdropHeight();
  const cv = document.getElementById('sky-grain');
  const w = (cv && cv.parentElement && cv.parentElement.clientWidth) || window.innerWidth;
  const isNarrow = w < 720;
  drawStippleField(cv, {
    fallbackH: 420,
    seed: 20261208,
    dotRgb: [22, 39, 64],
    gridStep: 4,
    gridAlpha: isNarrow ? 22 : 38,
    clusters: isNarrow
      ? [
          { nx: 0.06, ny: 0.08, rx: 0.22, ry: 0.22, strength: 0.44, alpha: 42, phase: 0.4 },
          { nx: 0.94, ny: 0.12, rx: 0.24, ry: 0.24, strength: 0.48, alpha: 46, phase: 1.7 },
        ]
      : [
          { nx: 0.08, ny: 0.26, rx: 0.28, ry: 0.34, strength: 0.58, alpha: 96, phase: 0.4 },
          { nx: 0.86, ny: 0.44, rx: 0.34, ry: 0.42, strength: 0.70, alpha: 112, phase: 1.7 },
        ],
  });
}

function drawOssStippleMat() {
  const cv = document.getElementById('oss-stipple-mat');
  if (!cv) return;
  drawStippleField(cv, {
    fallbackH: 460,
    seed: 90127,
    bg: '#C3DAE5',
    dotRgb: [36, 80, 107],
    gridStep: 4,
    gridAlpha: 36,
    clusters: [
      { nx: 0.10, ny: 0.86, rx: 0.34, ry: 0.42, strength: 0.76, alpha: 84, phase: 0.9 },
      { nx: 0.90, ny: 0.16, rx: 0.30, ry: 0.38, strength: 0.68, alpha: 76, phase: 2.3 },
    ],
  });
}

function drawHeroVisual() {
  const cv = document.getElementById('hero-visual');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const W = cv.width;
  const H = cv.height;

  const bg = '#FFFFFF';
  const ink = '#181A1E';
  const muted = '#4B5565';
  const accent = '#1F5FD1';
  const bezel = '#E6E8EE';
  const bezelHi = '#F7F8FA';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Quiet 14px dot-matrix drafting field
  ctx.fillStyle = '#E4E8F0';
  for (let y = 14; y < H - 10; y += 14) {
    for (let x = 14; x < W - 10; x += 14) {
      ctx.fillRect(x, y, 1, 1);
    }
  }

  const px = (x, y, w, h, c) => {
    ctx.fillStyle = c;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };

  // Classic PC Monitor (Left) — steady calm display
  const mx = 26, my = 36;
  px(mx, my, 136, 108, ink);
  px(mx + 2, my + 2, 132, 104, bezel);
  px(mx + 4, my + 4, 128, 2, bezelHi);
  px(mx + 10, my + 10, 116, 84, '#0D1015');

  // 4-corner white optical finder squares
  px(mx + 14, my + 14, 6, 6, '#FFFFFF');
  px(mx + 116, my + 14, 6, 6, '#FFFFFF');
  px(mx + 14, my + 84, 6, 6, '#FFFFFF');
  px(mx + 116, my + 84, 6, 6, '#FFFFFF');

  // Steady 9x6 multi-color optical tile grid (calm, no frantic flashing)
  const palette = ['#1D74E8', '#0EA5E9', '#F59E0B', '#E11D48', '#10B981', '#F8FAFC'];
  for (let gy = 0; gy < 6; gy++) {
    for (let gx = 0; gx < 9; gx++) {
      const idx = (gx * 3 + gy * 5) % palette.length;
      px(mx + 24 + gx * 10, my + 20 + gy * 10, 7, 7, palette[idx]);
    }
  }

  // Steady monitor power LED & stand
  px(mx + 116, my + 98, 4, 3, '#10B981');
  px(mx + 56, my + 108, 24, 12, ink);
  px(mx + 34, my + 120, 68, 6, ink);

  // Single quiet optical pulse gliding from PC to Phone
  const bx1 = 178, bx2 = 286, by = 90;
  for (let x = bx1, step = 0; x < bx2; x += 14, step++) {
    const active = (heroTick % 8) === step;
    px(x, by - 3, 6, 6, active ? accent : '#D5DCE6');
  }
  // Minimal pixel arrow tip
  px(bx2 + 2, by - 5, 2, 10, accent);
  px(bx2 + 4, by - 3, 2, 6, accent);
  px(bx2 + 6, by - 1, 2, 2, accent);

  ctx.fillStyle = muted;
  ctx.font = '12.5px "Via0Pixel", "MS Gothic", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('光だけで届く', (bx1 + bx2) / 2 + 2, by - 18);

  // Classic Pixel Smartphone Receiver (Right) — steady calm state
  const sx = 312, sy = 28;
  px(sx, sy, 82, 134, ink);
  px(sx + 2, sy + 2, 78, 130, bezel);
  px(sx + 7, sy + 16, 68, 102, '#0D1015');
  px(sx + 35, sy + 8, 12, 3, ink);

  // Steady corner lock brackets inside phone viewfinder
  px(sx + 14, sy + 24, 9, 2, accent); px(sx + 14, sy + 24, 2, 9, accent);
  px(sx + 59, sy + 24, 9, 2, accent); px(sx + 66, sy + 24, 2, 9, accent);
  px(sx + 14, sy + 76, 9, 2, accent); px(sx + 14, sy + 69, 2, 9, accent);
  px(sx + 59, sy + 76, 9, 2, accent); px(sx + 66, sy + 69, 2, 9, accent);

  // Received pixel-art painting inside phone
  px(sx + 23, sy + 33, 36, 36, '#7DD3FC');
  px(sx + 23, sy + 53, 36, 16, '#1D56C4');
  px(sx + 27, sy + 37, 8, 8, '#FACC15');
  px(sx + 36, sy + 49, 18, 8, '#FFFFFF');
  px(sx + 23, sy + 60, 14, 9, '#0F3C91');

  // Steady SHA-256 verified readout bar
  px(sx + 13, sy + 86, 56, 3, '#38BDF8');

  ctx.fillStyle = '#F4F5F7';
  ctx.font = '700 9.5px "Via0Mono", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('SHA256 OK', sx + 41, sy + 106);

  // Bottom captions in Via0Pixel
  ctx.fillStyle = ink;
  ctx.font = '12.5px "Via0Pixel", "MS Gothic", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('PC画面（送信）', mx + 68, 192);
  ctx.fillText('スマホ（受信）', sx + 41, 192);
}

function hexToRgb(hex) {
  const v = parseInt(hex.replace('#', ''), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

// data-seam lists the colours from top to bottom; each neighbouring pair is one Bayer dither.
// Dots are drawn in whole device pixels so display scaling cannot stripe them.
function drawDitherSeams() {
  const dpr = window.devicePixelRatio || 1;
  const cell = Math.max(1, Math.round(2 * dpr));
  for (const cv of document.querySelectorAll('canvas.dither-seam')) {
    const box = cv.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const stops = cv.dataset.seam.split(',').map(hexToRgb);
    const w = Math.round(box.width * dpr);
    const h = Math.round(box.height * dpr);
    const gw = Math.ceil(w / cell);
    const gh = Math.ceil(h / cell);
    const dots = document.createElement('canvas');
    dots.width = gw;
    dots.height = gh;
    const dotCtx = dots.getContext('2d');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d');
    if (!dotCtx || !ctx) continue;

    const img = dotCtx.createImageData(gw, gh);
    const d = img.data;
    for (let y = 0; y < gh; y++) {
      const at = ((y + 0.5) / gh) * (stops.length - 1);
      const i = Math.min(stops.length - 2, Math.floor(at));
      const bRow = BAYER4[y & 3];
      for (let x = 0; x < gw; x++) {
        const c = at - i > (bRow[x & 3] + 0.5) * 0.0625 ? stops[i + 1] : stops[i];
        const idx = (y * gw + x) * 4;
        d[idx] = c[0];
        d[idx + 1] = c[1];
        d[idx + 2] = c[2];
        d[idx + 3] = 255;
      }
    }
    dotCtx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(dots, 0, 0, gw * cell, gh * cell);
  }
}

function drawNightEmblem() {
  const cv = document.getElementById('night-emblem');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const lit = '#181A1E';
  const voidBg = '#F6F4EE';
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const d = Math.hypot(x - 15.5, y - 15.5);
      let v = 0;
      if (d <= 11.5) {
        v = Math.max(0.06, Math.min(1, 1 - Math.hypot(x - 11.5, y - 11.5) / 14));
      }
      const th = (BAYER4[y & 3][x & 3] + 0.5) / 16;
      ctx.fillStyle = v > th ? lit : voidBg;
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

let belowFoldDrawn = false;
let belowFoldScheduled = false;
let ossMatDrawn = false;

function renderAboveFold() {
  drawSkyGrain();
  drawHeroVisual();
}

function renderBelowFoldStatic() {
  if (belowFoldDrawn) return;
  belowFoldDrawn = true;
  // Split into tiny non-blocking micro-tasks (each < 2ms with ImageData)
  drawDitherSeams();
  setTimeout(() => {
    drawNightEmblem();
  }, 0);
}

function scheduleBelowFold() {
  if (belowFoldScheduled) return;
  belowFoldScheduled = true;
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(renderBelowFoldStatic, { timeout: 220 });
  } else {
    setTimeout(renderBelowFoldStatic, 30);
  }
}

export function renderAtmosphere() {
  renderAboveFold();
  if (belowFoldDrawn) {
    drawDitherSeams();
    drawNightEmblem();
  } else {
    scheduleBelowFold();
  }
  if (ossMatDrawn) {
    drawOssStippleMat();
  }
}

// The dithered sky stores one image pixel per dot. Size and offset it in whole device pixels,
// otherwise 125% / 150% display scaling turns the even dots into visible stripes.
function fitSkyDots() {
  const dpr = window.devicePixelRatio || 1;
  const tile = 960 * Math.max(1, Math.round(2 * dpr));
  const root = document.documentElement;
  root.style.setProperty('--sky-tile', `${tile / dpr}px`);
  root.style.setProperty('--sky-x', `${Math.round((root.clientWidth * dpr - tile) / 2) / dpr}px`);
}

export function initAtmosphere() {
  fitSkyDots();
  window.addEventListener('resize', fitSkyDots);

  // Defer first canvas pass to rAF so HTML parse & DOMContentLoaded finish without synchronous reflow
  requestAnimationFrame(() => {
    renderAboveFold();
    scheduleBelowFold();
  });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => drawHeroVisual()).catch(() => {});
  }

  // Single quiet optical dot glide (auto-pauses during TX, receive view, hidden tab, or reduced motion)
  if (heroTimer) clearInterval(heroTimer);
  heroTimer = setInterval(() => {
    if (
      document.hidden ||
      prefersReducedMotion() ||
      document.documentElement.classList.contains('is-tx-streaming') ||
      document.documentElement.dataset.view === 'receive'
    ) {
      return;
    }
    heroTick = (heroTick + 1) % 8;
    drawHeroVisual();
  }, 720);

  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      renderAtmosphere();
    }, 120);
  };
  window.addEventListener('resize', onResize);

  if (typeof IntersectionObserver === 'function') {
    const ossMat = document.querySelector('.oss-stage-mat');
    if (ossMat) {
      const ossIo = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) {
          ossMatDrawn = true;
          drawOssStippleMat();
          ossIo.disconnect();
        }
      }, { rootMargin: '600px 0px' });
      ossIo.observe(ossMat);
    }

    const belowIo = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        renderBelowFoldStatic();
        belowIo.disconnect();
      }
    }, { rootMargin: '400px 0px' });
    for (const sel of ['#notes', '.site-footer']) {
      const el = document.querySelector(sel);
      if (el) belowIo.observe(el);
    }
  }

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el = entry.target;
        if (el.classList.contains('act-hero') || el.classList.contains('rx-head')) {
          drawSkyGrain();
        } else if (el.classList.contains('oss-stage-mat') && ossMatDrawn) {
          drawOssStippleMat();
        }
      }
    });
    for (const target of document.querySelectorAll('.act-hero, .rx-head, .oss-stage-mat')) {
      ro.observe(target);
    }
  }
}
