import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const teardownDir = process.env.VIA0_TEARDOWN_DIR;
const hasGeometry = teardownDir && ['geometry.js', 'projection.js'].every(file => existsSync(resolve(teardownDir, file)));
const G = hasGeometry && require(resolve(teardownDir, 'geometry.js'));
const P = hasGeometry && require(resolve(teardownDir, 'projection.js'));

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function slabX(widthY, heightZ, thickX, radius = 3, role = 'edge') {
  const prof = G.roundedRectangle(widthY, heightZ, radius);
  const s = G.extrude(G.piece(), prof, { depth: thickX, role, creaseAngle: 28 });
  return G.transform(s, {
    origin: [-thickX / 2, 0, 0],
    xAxis: [0, 1, 0],
    yAxis: [0, 0, 1],
    zAxis: [1, 0, 0],
  });
}

export function generateOpticalDiagram() {
  const parts = [];

  // Stage 01: Payload & Erasure Blocks
  const p1 = G.part('payload', '01 Payload + RS Blocks', [-16, 0, 0]);
  const s1 = slabX(46, 36, 4.5, 3, 'edge');
  for (let r = -1; r <= 1; r++) {
    for (let c = -1; c <= 1; c++) {
      const tile = slabX(9.5, 7.2, 1.8, 1.0, 'detail');
      G.transform(tile, { origin: [3.15, c * 12.5, r * 9.5] });
      G.merge(s1, tile);
    }
  }
  G.transform(s1, { origin: [-68, 0, 0] });
  G.merge(p1, s1);
  parts.push(p1);

  // Stage 02: 60fps Optical Display Matrix
  const p2 = G.part('display', '02 60fps Optical Matrix', [-5, 0, 0]);
  const s2 = slabX(78, 52, 5.0, 4, 'edge');
  const neck = slabX(14, 7.5, 3.0, 1.2, 'detail');
  G.transform(neck, { origin: [-1.0, 0, -28.5] });
  G.merge(s2, neck);
  const fx = 2.58;
  G.polyline(s2, [
    [fx, -33, -21],
    [fx,  33, -21],
    [fx,  33,  21],
    [fx, -33,  21],
  ], { closed: true, role: 'detail' });
  for (const [sy, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const cy = sy * 29.5, cz = sz * 17.5;
    G.polyline(s2, [
      [fx + 0.04, cy - sy * 5.2, cz],
      [fx + 0.04, cy, cz],
      [fx + 0.04, cy, cz - sz * 5.2],
    ], { closed: false, role: 'edge' });
  }
  for (let r = -1; r <= 1; r++) {
    for (let c = -1.5; c <= 1.5; c += 1) {
      const yc = c * 13.5, zc = r * 9.8;
      G.polyline(s2, [
        [fx + 0.03, yc - 5.0, zc - 3.6],
        [fx + 0.03, yc + 5.0, zc - 3.6],
        [fx + 0.03, yc + 5.0, zc + 3.6],
        [fx + 0.03, yc - 5.0, zc + 3.6],
      ], { closed: true, role: 'detail' });
    }
  }
  G.transform(s2, { origin: [-14, 0, 2] });
  G.merge(p2, s2);
  parts.push(p2);

  // Stage 03: Handheld Smartphone Camera & Visible Rear Lens Module facing the display
  const p3 = G.part('camera', '03 Camera Homography Lock', [9, 0, 0]);
  const s3 = slabX(34, 62, 4.2, 5.5, 'edge');
  // Front screen border + tilted tracked quad on phone display
  G.polyline(s3, [
    [2.15, -14, -26],
    [2.15,  14, -26],
    [2.15,  14,  26],
    [2.15, -14,  26],
  ], { closed: true, role: 'detail' });
  G.polyline(s3, [
    [2.18, -10.5, -7.5],
    [2.18,  10.0, -9.2],
    [2.18,  11.0,  8.5],
    [2.18,  -9.5,  9.5],
  ], { closed: true, role: 'edge' });

  // Visible protruding rear camera lens barrel on the monitor-facing (-X) near-left top corner (y = -8.5, z = 19)
  const lensLocalY = -8.5;
  const lensLocalZ = 19.0;
  G.lathe(s3, [
    [-7.8, 0], [-7.8, 4.2], [-6.2, 5.4], [-4.2, 5.4], [-4.2, 6.8], [-2.1, 6.8], [-2.1, 0],
  ], { axis: 'x', at: [0, lensLocalY, lensLocalZ], segments: 48, creaseAngle: 28, role: 'edge' });
  // Concentric aperture ring on the monitor-facing lens front
  G.circle(s3, [-7.85, lensLocalY, lensLocalZ], 3.1, [-1, 0, 0], { segments: 36, role: 'detail' });

  const ang = -6 * Math.PI / 180;
  const cosA = Math.cos(ang);
  const sinA = Math.sin(ang);
  const p3Origin = [42, 0, 0];
  G.transform(s3, {
    origin: p3Origin,
    xAxis: [cosA, sinA, 0],
    yAxis: [-sinA, cosA, 0],
    zAxis: [0, 0, 1],
  });
  G.merge(p3, s3);
  parts.push(p3);

  // Exact world coordinates of the visible rear lens center (local [-7.85, lensLocalY, lensLocalZ])
  const lensWorld = [
    p3Origin[0] + (-7.85) * cosA + lensLocalY * (-sinA),
    p3Origin[1] + (-7.85) * sinA + lensLocalY * cosA,
    p3Origin[2] + lensLocalZ,
  ];

  // Stage 04: Reassembled SHA-256 Verified Output
  const p4 = G.part('verified', '04 SHA-256 Verified Output', [22, 0, 0]);
  const s4 = slabX(44, 34, 4.5, 3, 'edge');
  G.circle(s4, [2.32, 0, 0], 8.2, [1, 0, 0], { segments: 64, role: 'detail' });
  G.polyline(s4, [
    [2.36, -3.4, -0.4],
    [2.36, -0.8, -3.0],
    [2.36,  4.0,  3.2],
  ], { closed: false, role: 'edge' });
  G.transform(s4, { origin: [92, 0, 0] });
  G.merge(p4, s4);
  parts.push(p4);

  const trails = [
    { a: [-64, 0, 0], b: [-16.5, 0, 2], from: 'payload', to: 'display', role: 'axis' },
    { a: [-11.4, -29.5, -15.5], b: lensWorld, from: 'display', to: 'camera', role: 'axis' },
    { a: [-11.4,  29.5, -15.5], b: lensWorld, from: 'display', to: 'camera', role: 'axis' },
    { a: [-11.4,  29.5,  19.5], b: lensWorld, from: 'display', to: 'camera', role: 'axis' },
    { a: [-11.4, -29.5,  19.5], b: lensWorld, from: 'display', to: 'camera', role: 'axis' },
    { a: [44.2, 0, 0], b: [89.5, 0, 0], from: 'camera', to: 'verified', role: 'axis' },
  ];

  const camera = { azimuth: -56, elevation: 17, roll: 0 };
  const exp = 0.78;
  const res = P.render(parts, { camera, explosion: exp, trails, fill: true, annotate: false, sample: 0.04 });

  const cam = P.createCamera(camera);
  const paperPt = (pt, partObj) => {
    const shifted = [
      pt[0] + partObj.explosion[0] * exp,
      pt[1] + partObj.explosion[1] * exp,
      pt[2] + partObj.explosion[2] * exp,
    ];
    const pr = cam.project(shifted);
    return [res.offset[0] + pr[0] * res.scale, res.offset[1] + pr[1] * res.scale];
  };

  const accentSpecs = [
    { yz: [-20.25, 11.8], color: '#1d74e8' },
    { yz: [-6.75, 2.0],   color: '#0ea5e9' },
    { yz: [6.75, -7.8],   color: '#d97706' },
    { yz: [20.25, 11.8],  color: '#e11d48' },
  ];
  const lensPt = paperPt(lensWorld, p3);
  const accentTiles = accentSpecs.map(t => {
    const corners2d = [
      [-5.0, -3.6], [5.0, -3.6], [5.0, 3.6], [-5.0, 3.6],
    ].map(([dy, dz]) => paperPt([-14 + 2.61, t.yz[0] + dy, t.yz[1] + dz], p2));
    const center2d = paperPt([-14 + 2.61, t.yz[0], t.yz[1]], p2);
    return { ...t, corners2d, center2d, lensPt };
  });

  // Compute crisp labeled 01..04 callout pills directly below each 3D stage
  const stageLabels = [
    { id: 'payload',  label: '01 分割',       w: 31, world: [-68, 0, -28], part: p1 },
    { id: 'display',  label: '02 光で表示',  w: 46, world: [-14, 0, -38], part: p2 },
    { id: 'camera',   label: '03 カメラ追尾', w: 46, world: [42,  0, -39], part: p3 },
    { id: 'verified', label: '04 復元・照合', w: 46, world: [92,  0, -27], part: p4 },
  ].map(s => {
    const [x, y] = paperPt(s.world, s.part);
    return { ...s, x, y };
  });

  const maxLabelY = Math.max(...stageLabels.map(s => s.y));
  const minTagX = Math.min(res.bounds.x, ...stageLabels.map(s => s.x - s.w / 2));
  const maxTagX = Math.max(res.bounds.x + res.bounds.width, ...stageLabels.map(s => s.x + s.w / 2));
  const padX = 16;
  const padTop = 18;
  const padBottom = Math.max(20, Math.ceil(maxLabelY - (res.bounds.y + res.bounds.height) + 12));
  const vbX = Math.floor(minTagX - padX);
  const vbY = Math.floor(res.bounds.y - padTop);
  const vbW = Math.ceil((maxTagX - minTagX) + padX * 2);
  const vbH = Math.ceil(res.bounds.height + padTop + padBottom);

  const tilePolys = accentTiles.map(t => {
    const pts = t.corners2d.map(p => p.map(n => n.toFixed(2)).join(',')).join(' ');
    return `<polygon points="${pts}" fill="${t.color}" fill-opacity="0.88"/>`;
  }).join('');

  const rayLines = accentTiles.map(t => {
    return `<line x1="${t.center2d[0].toFixed(2)}" y1="${t.center2d[1].toFixed(2)}" x2="${t.lensPt[0].toFixed(2)}" y2="${t.lensPt[1].toFixed(2)}" stroke="${t.color}" stroke-width="0.52" stroke-opacity="0.84" stroke-dasharray="2.4 1.5"/>`;
  }).join('');

  // Subtle optical focus dot at the visible rear camera aperture center
  const lensAccent = `<circle class="td-lens-focus" cx="${lensPt[0].toFixed(2)}" cy="${lensPt[1].toFixed(2)}" r="1.45"/>`;

  const calloutMarkup = stageLabels.map(s => {
    const cx = s.x.toFixed(2);
    const hw = s.w / 2;
    return `<g class="td-stage-tag" data-item="${s.id}"><rect x="${(s.x - hw).toFixed(2)}" y="${(s.y - 4.8).toFixed(2)}" width="${s.w}" height="9.6" rx="4.8"/><text x="${cx}" y="${(s.y + 1.55).toFixed(2)}" text-anchor="middle">${s.label}</text></g>`;
  }).join('');

  const camFillMatch = res.markup.match(/<path data-fill="camera"[^>]*d="([^"]+)"/);
  const camMaskDef = camFillMatch
    ? `<defs><mask id="via0-behind-phone"><rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="white"/><path d="${camFillMatch[1]}" fill="black"/></mask></defs>`
    : '';
  const layeredMarkup = res.markup.replace(
    /(<g id="part-display-[^>]*>[\s\S]*?<\/g>)/,
    `$1<g data-accent-tiles="" data-item="display">${tilePolys}</g><g data-accent-rays="" ${camFillMatch ? 'mask="url(#via0-behind-phone)"' : ''}>${rayLines}</g>`
  ) + `<g data-item="camera">${lensAccent}</g><g class="td-stage-tags" aria-hidden="true">${calloutMarkup}</g>`;

  return `<svg class="teardown-svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" role="img" aria-label="via0の光転送構造図：01 ブロックへ分割、02 PC画面でカラー模様へ変換、03 スマホの背面カメラレンズで斜めから捉えて4隅を追尾、04 端末内で復号しSHA-256照合" xmlns="http://www.w3.org/2000/svg">${camMaskDef}${layeredMarkup}</svg>`;
}

const outDir = resolve(root, 'site', 'assets');
mkdirSync(outDir, { recursive: true });
const asset = resolve(outDir, 'optical-teardown.svg');
const svg = hasGeometry ? generateOpticalDiagram() : readFileSync(asset, 'utf8');
if (hasGeometry) writeFileSync(asset, svg, 'utf8');
else console.log('Using the checked-in optical diagram.');

const tplPath = resolve(root, 'src', 'index.template.html');
if (existsSync(tplPath)) {
  const tpl = readFileSync(tplPath, 'utf8');
  const html = tpl.replace('<!-- INLINE_TEARDOWN_SVG -->', svg);
  writeFileSync(resolve(root, 'site', 'index.html'), html, 'utf8');
  console.log(`Built site/index.html with inline 3D optical teardown diagram (${html.length} chars)`);
} else {
  console.log(`Generated site/assets/optical-teardown.svg (${svg.length} chars)`);
}
