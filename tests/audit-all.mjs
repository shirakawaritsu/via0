import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchChromium } from '../scripts/browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shotDir = process.env.VIA0_SHOT_DIR || resolve(root, '.audit-shots');
mkdirSync(shotDir, { recursive: true });

const port = 4189;
const server = spawn(process.execPath, [resolve(root, 'scripts', 'dev-server.mjs')], {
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

async function auditContrast(page) {
  return page.evaluate(() => {
    const parseRgba = str => {
      const m = str && str.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    };
    const composite = (fg, bg) => {
      const a = fg[3] + bg[3] * (1 - fg[3]);
      if (a === 0) return bg;
      return [
        (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
        (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
        (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
        a,
      ];
    };
    const relLum = rgb => {
      const ch = rgb.slice(0, 3).map(v => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const apcaLc = (fg, bg) => {
      const sY = rgb => 0.2126729 * ((rgb[0] / 255) ** 2.4)
                      + 0.7151522 * ((rgb[1] / 255) ** 2.4)
                      + 0.0721750 * ((rgb[2] / 255) ** 2.4);
      let yt = sY(fg), yb = sY(bg);
      if (yt < 0.022) yt += (0.022 - yt) ** 1.414;
      if (yb < 0.022) yb += (0.022 - yb) ** 1.414;
      if (Math.abs(yb - yt) < 0.0005) return 0;
      let sapc, out;
      if (yb > yt) {
        sapc = (yb ** 0.56 - yt ** 0.57) * 1.14;
        out = sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
      } else {
        sapc = (yb ** 0.65 - yt ** 0.62) * 1.14;
        out = sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
      }
      return Math.abs(out);
    };
    const rootBg = parseRgba(getComputedStyle(document.body).backgroundColor)
      || parseRgba(getComputedStyle(document.documentElement).backgroundColor)
      || [255, 255, 255, 1];
    // For transparent text sitting over the gradient sky backdrop, use the sky's worst-case color
    const skyBase = [164, 200, 214, 1];

    const bgOf = el => {
      const chain = [];
      for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
        const c = parseRgba(getComputedStyle(cur).backgroundColor);
        if (c && c[3] > 0) chain.unshift(c);
      }
      const inSky = Boolean(el.closest('.act-hero, .rx-head'));
      let base = inSky ? skyBase : rootBg;
      for (const c of chain) base = composite(c, base);
      return base;
    };

    const failures = [];
    let checked = 0;
    const seen = new WeakSet();
    const scanBand = root => {
      if (!root) return;
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (seen.has(el)) continue;
        seen.add(el);
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        if (el.closest('[hidden]') || el.closest('svg') || el.classList.contains('skip-link') || el.classList.contains('sr-only')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        let ownText = '';
        for (const n of el.childNodes) if (n.nodeType === 3) ownText += n.textContent;
        ownText = ownText.trim();
        if (!ownText) continue;

        const fgRaw = parseRgba(cs.color);
        if (!fgRaw) continue;
        const bg = bgOf(el);
        const fg = composite(fgRaw, bg);
        const l1 = Math.max(relLum(fg), relLum(bg));
        const l2 = Math.min(relLum(fg), relLum(bg));
        const ratio = (l1 + 0.05) / (l2 + 0.05);
        const lc = apcaLc(fg, bg);
        const px = parseFloat(cs.fontSize);
        const bold = parseInt(cs.fontWeight, 10) >= 700;
        const isLarge = px >= 24 || (px >= 18.66 && bold);
        const minRatio = isLarge ? 3.0 : 4.5;
        const minLc = isLarge ? 45 : 60;
        checked++;
        if (ratio < minRatio || lc < minLc) {
          failures.push({
            tag: el.tagName.toLowerCase(),
            cls: el.className?.toString?.().slice(0, 40) || '',
            text: ownText.slice(0, 36),
            ratio: Number(ratio.toFixed(2)),
            minRatio,
            lc: Number(lc.toFixed(1)),
            minLc,
            color: cs.color,
            bg: bg.map(n => Math.round(n)),
          });
        }
      }
    };

    const prevY = window.scrollY;
    if (document.documentElement.dataset.view === 'site') {
      for (const sel of ['.act-hero', '#tool', '#principle', '#oss', '#faq', '#notes', '.site-footer']) {
        const band = document.querySelector(sel);
        if (band) {
          band.scrollIntoView({ behavior: 'instant', block: 'start' });
          scanBand(band);
        }
      }
      window.scrollTo(0, prevY);
    } else {
      scanBand(document.body);
    }
    return { theme: document.documentElement.dataset.theme, checked, failures };
  });
}

try {
  // ==========================================================================
  // 1. Desktop 1440x900: CSP, Landmarks, Local Fonts, Canvases, Grid, Contrast, Send/TX/QR, Loopback, Virtual Camera E2E, SW
  // ==========================================================================
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  const cspViolations = [];
  const externalReqs = [];
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`); });
  page.on('request', r => {
    const u = r.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('blob:') && !u.startsWith('data:')) {
      externalReqs.push(u);
    }
  });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push(`${e.violatedDirective}: ${e.blockedURI}`);
    });
  });

  // Load with a >300-byte ?utm_... query string to prove [H-7] long-URL QR normalization works without crash!
  const longQuery = `?utm_source=contest_review&utm_medium=${'x'.repeat(280)}`;
  await page.goto(`${baseUrl}/${longQuery}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(450);

  await page.screenshot({ path: resolve(shotDir, '01_light_hero.png') });

  // [1] Local fonts (DotGothic16 + Geist), zero loopback/tabs, aligned 1px-split Classic-PC window, landmarks, canvases, zero sticky/forbidden
  const bootMetrics = await page.evaluate(async () => {
    await document.fonts.ready;
    const loaded = [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family);
    const tabCount = document.querySelectorAll('#tool [role="tab"]').length;
    const stepRailCount = document.querySelectorAll('#tx-step-rail .step-rail-btn').length;
    const stepFilesVisible = !document.querySelector('#send-step-files').hidden;
    const stepPhoneHidden = document.querySelector('#send-step-phone').hidden;
    const txStageHidden = document.querySelector('#tx-active-stage').hidden;
    const winState = document.querySelector('#win-state-bar')?.textContent || '';
    const mobileCardHidden = getComputedStyle(document.querySelector('.mobile-preview-banner')).display === 'none'
      && getComputedStyle(document.querySelector('.mobile-step2-note')).display === 'none';
    const footerInMain = Boolean(document.querySelector('main footer'));
    const wsTabIndex = document.querySelector('#workspace')?.getAttribute('tabindex');
    const stickyCount = [...document.querySelectorAll('*')].filter(el => getComputedStyle(el).position === 'sticky').length;
    const scrollRulerCount = document.querySelectorAll('.scroll-ruler').length;

    const canvasHasInk = id => {
      const cv = document.getElementById(id);
      if (!cv || cv.width === 0 || cv.height === 0) return false;
      const d = cv.getContext('2d').getImageData(0, 0, Math.min(cv.width, 64), Math.min(cv.height, 64)).data;
      let nonZero = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] > 0 && (d[i] !== 0 || d[i + 1] !== 0 || d[i + 2] !== 0)) nonZero++;
      }
      return nonZero > 0;
    };

    const bodyText = document.body.innerText;
    const forbiddenMatches = bodyText.match(/1台で試す|1台シミュレーション|64×64|8192px|32MP|OLG2|\/notes\.html|小さく表示|縦持ち・30fps Android向け|60fps目安|ブルーライトカットON/gi) || [];
    const hasLoopbackDom = Boolean(document.querySelector('#loopback-demo, #loopback-canvas, link[href*="loopback"]'));
    const removedDomCount = document.querySelectorAll('.site-header, #btn-theme-toggle, .traffic-box, .stage-mat, #btn-tx-pause, #btn-tx-size').length;
    const pasteHintVisible = getComputedStyle(document.querySelector('.desktop-paste-hint')).display !== 'none';
    const glassTrayTop = document.querySelector('#glass-tray').getBoundingClientRect().top;
    const routeDiagramText = document.querySelector('#route-diagram')?.textContent || '';
    const fountainText = document.querySelector('#fountain-diagram')?.textContent || '';
    const fountainOk = fountainText.includes('復元用のデータ') && fountainText.includes('⊕') && Boolean(document.querySelector('#xor-demo'));
    const ossTableRows = document.querySelectorAll('#oss .oss-table tbody tr').length;
    const footerBg = getComputedStyle(document.querySelector('.site-footer')).backgroundColor;

    const heroRxRemoved = !document.querySelector('#btn-open-rx-hero, .hero-mobile-only-cta');
    return {
      loadedFonts: [...new Set(loaded)],
      tabCount,
      stepRailCount,
      stepFilesVisible,
      stepPhoneHidden,
      txStageHidden,
      winState,
      hasLoopbackDom,
      removedDomCount,
      pasteHintVisible,
      glassTrayTop,
      routeDiagramOk: routeDiagramText.includes('ファイルのアップロード 0 B') && routeDiagramText.includes('外部サーバー'),
      fountainOk,
      ossTableRows,
      footerBg,
      mobileCardHidden,
      heroRxRemoved,
      selHidden: document.querySelector('#send-selected').hidden,
      footerInMain,
      wsTabIndex,
      stickyCount,
      scrollRulerCount,
      canvasesOk: canvasHasInk('sky-grain')
        && canvasHasInk('hero-visual')
        && canvasHasInk('night-emblem')
        && canvasHasInk('meadow')
        && [...document.querySelectorAll('canvas.dither-seam')].every(cv => cv.width > 0 && cv.height > 0),
      forbiddenMatches,
    };
  });
  assert.ok(bootMetrics.loadedFonts.some(f => f.includes('Via0Pixel')), `Via0Pixel not loaded: ${JSON.stringify(bootMetrics.loadedFonts)}`);
  assert.ok(bootMetrics.loadedFonts.some(f => f.includes('Via0Geist')), `Via0Geist not loaded: ${JSON.stringify(bootMetrics.loadedFonts)}`);
  assert.equal(bootMetrics.tabCount, 0, 'Desktop #tool must have ZERO mode tabs');
  assert.equal(bootMetrics.stepRailCount, 3, 'PC #tool must show 3-step rail (01 Files -> 02 Phone -> 03 Stream)');
  assert.equal(bootMetrics.stepFilesVisible, true, 'Step 01 (#send-step-files) must start visible');
  assert.equal(bootMetrics.stepPhoneHidden, true, 'Step 02 (#send-step-phone) must start hidden');
  assert.equal(bootMetrics.txStageHidden, true, 'Step 03 (#tx-active-stage) must start hidden');
  assert.equal(bootMetrics.winState, 'READY · 0 B UPLOAD');
  assert.equal(bootMetrics.hasLoopbackDom, false, '1-device loopback DOM/preload must be completely removed');
  assert.equal(bootMetrics.removedDomCount, 0, 'Removed header, theme toggle, traffic-box, stage-mat, and extra TX buttons must not exist');
  assert.equal(bootMetrics.pasteHintVisible, true, 'Desktop drop zone must show Ctrl+V / Cmd+V paste hint');
  assert.ok(bootMetrics.glassTrayTop < 720, `Main PC Sender window (#glass-tray) must appear prominently in first viewport (top=${bootMetrics.glassTrayTop})`);
  assert.equal(bootMetrics.routeDiagramOk, true, '#route-diagram must clearly show server vs 0 B direct optical route');
  assert.equal(bootMetrics.fountainOk, true, '#fountain-diagram must render out-of-order fountain recovery diagram');
  assert.equal(bootMetrics.ossTableRows, 5, '#oss comparison table must contain 5 rows');
  assert.equal(bootMetrics.footerBg, 'rgb(255, 255, 255)', 'Footer must continue the white end of the epilogue sky');
  assert.equal(bootMetrics.mobileCardHidden, true, 'Mobile preview banner & Step 02 note must stay hidden on desktop');
  assert.equal(bootMetrics.heroRxRemoved, true, 'Duplicate hero mobile receive CTA must be removed');
  assert.equal(bootMetrics.selHidden, true, 'Progressive disclosure failed: #send-selected should start hidden');
  assert.equal(bootMetrics.footerInMain, false, '<footer> must sit outside <main> for contentinfo landmark');
  assert.equal(bootMetrics.wsTabIndex, '-1', '#workspace must have tabindex="-1" for skip-link focus');
  assert.equal(bootMetrics.stickyCount, 0, 'position: sticky must not be used');
  assert.equal(bootMetrics.scrollRulerCount, 0, '.scroll-ruler must not exist');
  assert.equal(bootMetrics.canvasesOk, true, 'Sky, hero, emblem, epilogue picture and dither seams must render real pixels');
  assert.equal(bootMetrics.forbiddenMatches.length, 0, `Forbidden/stale strings in DOM: ${JSON.stringify(bootMetrics.forbiddenMatches)}`);
  console.log(`PASS [1/11] Local fonts (${bootMetrics.loadedFonts.join(', ')}), clean unframed sender (top=${Math.round(bootMetrics.glassTrayTop)}px), canvases, OSS table, footer & hygiene verified`);

  // [1b] Semantic Grid Contract (derive-layout-grids: frame-start, frame-end, narrative-start, split-seam)
  const gridAudit = await page.evaluate(() => {
    const rectOf = el => {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      return el.getBoundingClientRect();
    };
    const wraps = ['.act-hero .wrap', '#tool .wrap', '#principle .wrap', '#oss .wrap', '#faq .wrap', '#notes .wrap', '.site-footer .wrap'].map(s => {
      const r = rectOf(document.querySelector(s));
      return { s, left: r.left, right: r.right };
    });
    const narrativeNodes = [
      { s: '#principle .principle-bridge .narrative-col', el: document.querySelector('#principle .principle-bridge .narrative-col') },
      { s: '#principle .fountain-spread .narrative-col', el: document.querySelector('#principle .fountain-spread .narrative-col') },
      { s: '#principle .unfit-spread .narrative-col', el: document.querySelector('#principle .unfit-spread .narrative-col') },
      { s: '#oss .spec-ledger .narrative-col', el: document.querySelector('#oss .spec-ledger .narrative-col') },
      { s: '#faq .faq-split .narrative-col', el: document.querySelector('#faq .faq-split .narrative-col') },
      ...[...document.querySelectorAll('#notes .story-chapter > .story-body')].map((el, i) => ({ s: `#notes .story-body[${i}]`, el })),
    ].map(item => ({ s: item.s, left: rectOf(item.el).left }));

    const midpoint = (a, b) => {
      a.scrollIntoView({ behavior: 'instant', block: 'center' });
      return (a.getBoundingClientRect().right + b.getBoundingClientRect().left) / 2;
    };
    const twoCols = [...document.querySelector('#principle .ticket-vs-payload').querySelectorAll(':scope > .prose-col')];
    const stepCols = [...document.querySelectorAll('.steps-grid > .step-card')];
    const usecaseCols = [...document.querySelectorAll('#principle .usecase-grid > .usecase-card')];

    const out = {
      wraps,
      narrativeNodes,
      seams: [
        { s: 'ticket-vs-payload', x: midpoint(twoCols[0], twoCols[1]) },
        { s: 'steps-grid', x: midpoint(stepCols[1], stepCols[2]) },
        { s: 'usecase-grid', x: midpoint(usecaseCols[0], usecaseCols[1]) },
      ],
    };
    window.scrollTo(0, 0);
    return out;
  });
  const frameStart = gridAudit.wraps[0].left;
  const frameEnd = gridAudit.wraps[0].right;
  for (const w of gridAudit.wraps) {
    assert.ok(Math.abs(w.left - frameStart) <= 1, `frame-start mismatch on ${w.s}: ${w.left} vs ${frameStart}`);
    assert.ok(Math.abs(w.right - frameEnd) <= 1, `frame-end mismatch on ${w.s}: ${w.right} vs ${frameEnd}`);
  }
  const expectedNarrativeStart = frameStart + 268;
  for (const n of gridAudit.narrativeNodes) {
    assert.ok(Math.abs(n.left - expectedNarrativeStart) <= 1, `narrative-start mismatch on ${n.s}: ${n.left} vs ${expectedNarrativeStart}`);
  }
  const expectedSplitSeam = (frameStart + frameEnd) / 2;
  for (const seam of gridAudit.seams) {
    assert.ok(Math.abs(seam.x - expectedSplitSeam) <= 1, `split-seam mismatch on ${seam.s}: ${seam.x} vs ${expectedSplitSeam}`);
  }
  console.log(`PASS [1b] Semantic Grid Contract verified (frame=${Math.round(frameStart)}..${Math.round(frameEnd)}px, narrative-start=${Math.round(expectedNarrativeStart)}px across ${gridAudit.narrativeNodes.length} regions, split-seam=${Math.round(expectedSplitSeam)}px across ${gridAudit.seams.length} grids)`);

  // [2] WCAG 2.2 AA & APCA |Lc|>=60 across all bands (including pale blue #E6EEF6, warm paper #F4F1EA & dark #0B0D12 footer)
  const lightContrast = await auditContrast(page);
  assert.equal(lightContrast.failures.length, 0, `Contrast failures: ${JSON.stringify(lightContrast.failures)}`);

  await page.evaluate(() => document.querySelector('#route-diagram').scrollIntoView({ behavior: 'instant', block: 'center' }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shotDir, '03b_light_route_diagram.png') });

  await page.evaluate(() => document.querySelector('#fountain-diagram').scrollIntoView({ behavior: 'instant', block: 'center' }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shotDir, '03c_light_fountain_diagram.png') });

  await page.evaluate(() => document.querySelector('#oss').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shotDir, '03d_light_oss_compare.png') });

  await page.evaluate(() => document.querySelector('#oss .oss-table-wrap').scrollIntoView({ behavior: 'instant', block: 'center' }));
  await page.waitForTimeout(300);
  const compareImgs = await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll('#oss .oss-code-thumb img')];
    for (const img of imgs) {
      if (!img.complete) {
        await new Promise(res => { img.addEventListener('load', res, { once: true }); img.addEventListener('error', res, { once: true }); });
      }
    }
    return imgs.map(img => {
      const fr = img.closest('figure').getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      return {
        src: img.getAttribute('src'),
        complete: img.complete,
        w: img.naturalWidth,
        h: img.naturalHeight,
        ratio: ir.width / ir.height,
        padLeft: ir.left - fr.left,
        padRight: fr.right - ir.right,
        padTop: ir.top - fr.top,
        padBottom: fr.bottom - ir.bottom,
      };
    });
  });
  assert.equal(compareImgs.length, 5, 'Expected 5 method preview images in #oss table');
  for (const ci of compareImgs) {
    assert.equal(ci.complete && ci.w === 240 && ci.h === 160, true, `Compare preview image invalid: ${JSON.stringify(ci)}`);
    assert.ok(Math.abs(ci.ratio - 1.5) <= 0.015, `Desktop .oss-code-thumb must keep 3:2 ratio without crop: ${JSON.stringify(ci)}`);
    assert.ok(ci.padLeft >= 3.5 && ci.padRight >= 3.5 && ci.padTop >= 3.5 && ci.padBottom >= 3.5, `Desktop .oss-code-thumb frame must enclose all 4 sides evenly: ${JSON.stringify(ci)}`);
  }
  await page.screenshot({ path: resolve(shotDir, '03e_light_oss_table_rows.png') });

  await page.evaluate(() => document.querySelector('#notes').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shotDir, '06_open_story_notes.png') });

  await page.evaluate(() => document.querySelector('#notes .story-chapter:nth-of-type(2)').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(160);
  await page.screenshot({ path: resolve(shotDir, '06b_story_ch1_blueprint.png') });

  await page.evaluate(() => document.querySelector('#notes .story-chapter:nth-of-type(3)').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(160);
  await page.screenshot({ path: resolve(shotDir, '06c_story_ch2_wasm_viz.png') });

  await page.evaluate(() => document.querySelector('#notes .story-chapter:nth-of-type(4)').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(160);
  await page.screenshot({ path: resolve(shotDir, '06d_story_ch3_night_workbench.png') });

  await page.evaluate(() => document.querySelector('#notes .story-chapter:nth-of-type(5)').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(160);
  await page.screenshot({ path: resolve(shotDir, '06e_story_epilogue_future.png') });

  await page.evaluate(() => document.querySelector('.site-footer').scrollIntoView({ behavior: 'instant', block: 'end' }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shotDir, '07_dark_footer_horizon.png') });

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(160);
  console.log(`PASS [2/11] WCAG 2.2 AA & APCA |Lc|>=60 contrast verified across all bands incl. footer (${lightContrast.checked} nodes) — 0 failures`);

  // [3] Accessible names + [M-3] Note Composer focus under View Transitions
  const unnamedControls = await page.evaluate(() => {
    const bad = [];
    for (const el of document.querySelectorAll('button, a[href], input:not([type="file"]), textarea')) {
      if (el.closest('[hidden]')) continue;
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      const forLabel = el.id ? document.querySelector(`label[for="${el.id}"]`)?.textContent?.trim() : '';
      if (!name && !labelledBy && !forLabel) bad.push(el.outerHTML.slice(0, 80));
    }
    return bad;
  });
  assert.equal(unnamedControls.length, 0, `Unnamed controls: ${JSON.stringify(unnamedControls)}`);

  await page.click('#btn-open-note');
  await page.waitForTimeout(280);
  const noteFocusedId = await page.evaluate(() => document.activeElement?.id);
  assert.equal(noteFocusedId, 'note-textarea', `[M-3] Opening note composer must focus #note-textarea (got ${noteFocusedId})`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);
  console.log('PASS [3/11] Accessible names & View-Transition note focus verified');

  // [4] Send Flow: Calm 1-col Step 01 -> Pre-selection Step 02 QR peek -> Sample Photos -> Lite -> Step 02 QR Stage (contrast + Space) -> Step 03 TX + Repeat CTA flip
  await page.evaluate(() => document.querySelector('#workspace').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(shotDir, '04a_light_send_empty.png') });

  // Pre-selection QR peek via Step Rail 02 (localhost warn + canonical URL stripping + LAN meta auto-render)
  await page.click('#btn-step-phone');
  await page.waitForSelector('#send-step-phone:not([hidden])');
  const prepQrLocalCheck = await page.evaluate(() => ({
    urlText: document.querySelector('#prep-qr-url').textContent,
    noQrClass: document.querySelector('#prep-qr-card').classList.contains('is-no-qr'),
    warnVisible: !document.querySelector('#prep-qr-local-warn').hidden,
    startBtnHidden: document.querySelector('#btn-start-tx').hidden,
    pickFirstVisible: !document.querySelector('#btn-phone-pick-first').hidden,
  }));
  assert.ok(!prepQrLocalCheck.urlText.includes('utm_source') && prepQrLocalCheck.urlText.endsWith('#r'), `Canonical short QR URL expected, got: ${prepQrLocalCheck.urlText}`);
  assert.equal(prepQrLocalCheck.warnVisible, true, 'localhost warning should appear on 127.0.0.1 without LAN override');
  assert.equal(prepQrLocalCheck.noQrClass, true, 'Un-openable 127.0.0.1 QR must be suppressed unless LAN override is present');
  assert.equal(prepQrLocalCheck.startBtnHidden, true, 'Step 02 start button must hide when no files are selected');
  assert.equal(prepQrLocalCheck.pickFirstVisible, true, 'Step 02 must offer return-to-01 CTA when no files are selected');

  // Inject LAN meta tag (simulating dev:lan) and verify Step 02 QR SVG renders automatically
  await page.evaluate(() => {
    const m = document.createElement('meta');
    m.name = 'via0-lan-rx-url';
    m.content = 'https://192.168.0.10:8443/#r';
    document.head.appendChild(m);
  });
  await page.waitForTimeout(120);
  const prepQrLanCheck = await page.evaluate(() => ({
    urlText: document.querySelector('#prep-qr-url').textContent,
    hasSvgPath: Boolean(document.querySelector('#prep-qr-svg svg path')),
    lanInfoVisible: !document.querySelector('#prep-qr-lan-info').hidden,
    warnHidden: document.querySelector('#prep-qr-local-warn').hidden,
  }));
  assert.equal(prepQrLanCheck.urlText, 'https://192.168.0.10:8443/#r');
  assert.equal(prepQrLanCheck.hasSvgPath, true, 'Step 02 QR must render scannable SVG automatically');
  assert.equal(prepQrLanCheck.lanInfoVisible, true);
  assert.equal(prepQrLanCheck.warnHidden, true);

  await page.click('#btn-phone-pick-first');
  await page.waitForSelector('#send-step-files:not([hidden])');

  await page.click('#sample-photos');
  await page.waitForSelector('#send-selected:not([hidden])');
  const sumBefore = await page.textContent('#sel-summary-text');

  const step1Controls = await page.evaluate(() => ({
    toPhonePrimary: document.querySelector('#btn-to-phone-step').classList.contains('btn--primary'),
    toPhoneText: document.querySelector('#btn-to-phone-step').textContent.trim(),
    hasQuickBtn: Boolean(document.querySelector('#btn-quick-start-tx')),
    hasLiteBtn: Boolean(document.querySelector('#btn-img-lite')),
    hasStep1Shape: Boolean(document.querySelector('#send-step-files [data-tx-shape]')),
    hasKbdHint: Boolean(document.querySelector('#phone-kbd-hint')),
  }));
  assert.equal(step1Controls.toPhonePrimary, true, 'Step 01 must present single primary CTA to Step 02');
  assert.equal(step1Controls.toPhoneText, '次へ：スマホで開く');
  assert.equal(step1Controls.hasQuickBtn, false, 'Quick-start button must be removed from Step 01');
  assert.equal(step1Controls.hasLiteBtn, false, 'Image lite button must be removed from Step 01');
  assert.equal(step1Controls.hasStep1Shape, false, 'Wide/Square selector must be removed from Step 01');
  assert.equal(step1Controls.hasKbdHint, false, 'Space/Enter hint must be removed from Step 02');

  await page.evaluate(() => document.querySelector('#workspace').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.screenshot({ path: resolve(shotDir, '04_light_send_ready.png') });

  // Advance to Step 02 (Dedicated Smartphone QR Stage) & audit contrast
  await page.click('#btn-to-phone-step');
  await page.waitForSelector('#send-step-phone:not([hidden])');
  await page.waitForTimeout(200);
  const phoneStepState = await page.evaluate(() => ({
    filesHidden: document.querySelector('#send-step-files').hidden,
    summaryText: document.querySelector('#phone-summary-text').textContent,
    hasSvgPath: Boolean(document.querySelector('#prep-qr-svg svg path')),
    startVisible: !document.querySelector('#btn-start-tx').hidden,
    startText: document.querySelector('#btn-start-tx').textContent.trim(),
  }));
  assert.equal(phoneStepState.filesHidden, true, 'Step 01 must hide when Step 02 is active');
  assert.ok(phoneStepState.summaryText.includes('写真3枚'), `Step 02 summary should show selected files: ${phoneStepState.summaryText}`);
  assert.equal(phoneStepState.hasSvgPath, true);
  assert.equal(phoneStepState.startVisible, true);
  assert.equal(phoneStepState.startText, 'カメラを起動できたら映す');

  assert.match(await page.innerText('#phone-eta-badge'), /iPhone 16e/);
  const step2Notes = (await page.locator('.prep-qr-sub').allInnerTexts()).join('\n');
  assert.match(step2Notes, /暗号化されません/);
  assert.match(step2Notes, /光の点滅/);
  assert.match(await page.textContent('#rx-page'), /カメラを起動できたら映す/);
  assert.equal(await page.getByRole('button', { name: /計測ログを保存/ }).count(), 0);
  const step2Contrast = await auditContrast(page);
  assert.equal(step2Contrast.failures.length, 0, `Step 02 contrast failures: ${JSON.stringify(step2Contrast.failures)}`);
  await page.evaluate(() => document.querySelector('#workspace').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(120);
  await page.screenshot({ path: resolve(shotDir, '04b_light_phone_qr.png') });

  const scrollYBeforeTx = await page.evaluate(() => window.scrollY);
  await page.click('#btn-start-tx');
  await page.waitForSelector('#tx-active-stage:not([hidden])');
  await page.waitForTimeout(450);
  const scrollYAfterTx = await page.evaluate(() => window.scrollY);
  assert.ok(Math.abs(scrollYAfterTx - scrollYBeforeTx) <= 2, `Starting TX must not cause scroll jump (before=${scrollYBeforeTx}, after=${scrollYAfterTx})`);

  const txMetrics = await page.evaluate(() => {
    const ws = document.querySelector('#workspace');
    const wrap = document.querySelector('#tool .wrap').getBoundingClientRect();
    const wsRect = ws.getBoundingClientRect();
    const canvas = document.querySelector('#tx-canvas');
    const cRect = canvas.getBoundingClientRect();
    const cStyle = getComputedStyle(canvas);
    const frameEl = document.querySelector('#tx-canvas-frame');
    const frameRect = frameEl.getBoundingClientRect();
    const frameBg = getComputedStyle(frameEl).backgroundColor;
    const headingRect = document.querySelector('.tx-heading-col').getBoundingClientRect();
    const controlsRect = document.querySelector('.tx-controls').getBoundingClientRect();
    const stopBtn = document.querySelector('#btn-tx-back');
    const fsBtn = document.querySelector('#btn-tx-fullscreen');
    return {
      expanded: ws.classList.contains('is-expanded'),
      wrapWidth: wrap.width,
      prepStepsHidden: document.querySelector('#send-step-files').hidden && document.querySelector('#send-step-phone').hidden,
      winState: document.querySelector('#win-state-bar')?.textContent || '',
      hasMidTxQrBtn: Boolean(document.querySelector('#btn-toggle-qr, #qr-collapse')),
      leftDiff: Math.abs(wsRect.left - wrap.left),
      rightDiff: Math.abs(wsRect.right - wrap.right),
      canvasW: canvas.width,
      canvasH: canvas.height,
      canvasCssW: cRect.width,
      letterboxWasteX: frameRect.width - cRect.width,
      imageRendering: cStyle.imageRendering,
      frameBg,
      singleRowTopBar: Math.abs(headingRect.top - controlsRect.top) < 28,
      stopBtnText: stopBtn.textContent.trim(),
      stopBtnClass: stopBtn.classList.contains('btn--stop'),
      fsBtnVisible: Boolean(fsBtn && !fsBtn.hidden),
    };
  });
  assert.equal(txMetrics.expanded, true);
  assert.equal(txMetrics.prepStepsHidden, true, 'Steps 01 & 02 must hide while live optical color matrix streams');
  assert.equal(txMetrics.winState, 'STREAMING · 0 B UPLOAD');
  assert.ok(Math.abs(txMetrics.wrapWidth - 1000) <= 1, `1000px shared grid contract must hold during TX (got ${txMetrics.wrapWidth})`);
  assert.equal(txMetrics.canvasW, 1632);
  assert.equal(txMetrics.canvasH, 1080);
  assert.ok(txMetrics.canvasCssW >= 820, `Wide TX canvas must render >=820 CSS px inside 1000px window (got ${txMetrics.canvasCssW})`);
  assert.ok(txMetrics.letterboxWasteX <= 24, `TX frame must tightly hug canvas without giant black letterbox sidebars (waste=${txMetrics.letterboxWasteX})`);
  assert.notEqual(txMetrics.imageRendering, 'pixelated', 'TX canvas must NOT use image-rendering: pixelated (prevents downscale Moire)');
  assert.equal(txMetrics.frameBg, 'rgb(18, 20, 24)', 'TX canvas frame must use tight dark bezel #121418');
  assert.equal(txMetrics.hasMidTxQrBtn, false, 'Redundant mid-TX QR button/drawer must be removed (Step 02 rail handles QR)');
  assert.ok(txMetrics.leftDiff <= 1 && txMetrics.rightDiff <= 1);
  assert.equal(txMetrics.singleRowTopBar, true, '[P1-4] TX top bar must fit on a single row at desktop width');
  assert.equal(txMetrics.stopBtnText, '送信をとめる', 'Stop button must say 送信をとめる');
  assert.equal(txMetrics.stopBtnClass, true, 'Stop button must use high-contrast inverse .btn--stop');
  assert.equal(txMetrics.fsBtnVisible, true, 'Desktop TX top bar must reveal optional #btn-tx-fullscreen');
  const wideTip = await page.evaluate(() => ({
    tip: document.querySelector('#tx-shape-tip').textContent,
    fallbackHidden: document.querySelector('#tx-square-fallback').hidden,
  }));
  assert.ok(wideTip.tip.includes('横向き'), `Wide TX must ask for a landscape phone: ${wideTip.tip}`);
  assert.equal(wideTip.fallbackHidden, false, 'Wide TX must show square fallback hint');
  await page.screenshot({ path: resolve(shotDir, '05_light_tx_streaming.png') });

  // Live Mid-TX Wide <-> Square switching without stopping TX (and zero letterbox bars in Square too!)
  await page.click('#tx-active-stage [data-tx-shape="standard"]');
  await page.waitForTimeout(160);
  const sqLive = await page.evaluate(() => {
    const c = document.querySelector('#tx-canvas');
    const cr = c.getBoundingClientRect();
    const fr = document.querySelector('#tx-canvas-frame').getBoundingClientRect();
    return {
      w: c.width,
      h: c.height,
      wasteX: fr.width - cr.width,
      sub: document.querySelector('#tx-summary-sub').textContent,
      pressed: document.querySelector('#tx-active-stage [data-tx-shape="standard"]').getAttribute('aria-pressed'),
    };
  });
  assert.equal(sqLive.w, 824, `Mid-TX switch to Square must resize canvas to 824x824 (got ${sqLive.w}x${sqLive.h})`);
  assert.equal(sqLive.h, 824);
  assert.ok(sqLive.wasteX <= 24, `Square TX frame must hug square canvas without letterbox sidebars (waste=${sqLive.wasteX})`);
  assert.equal(sqLive.pressed, 'true');
  assert.ok(sqLive.sub.includes('正方形'));
  const sqTip = await page.evaluate(() => ({
    tip: document.querySelector('#tx-shape-tip').textContent,
    fallbackHidden: document.querySelector('#tx-square-fallback').hidden,
  }));
  assert.ok(sqTip.tip.includes('四隅') && !sqTip.tip.includes('横向き'), `Square TX must explain framing without a landscape hint: ${sqTip.tip}`);
  assert.equal(sqTip.fallbackHidden, true, 'Square TX must hide redundant square fallback hint');
  await page.screenshot({ path: resolve(shotDir, '05b_light_tx_square.png') });
  await page.click('#tx-active-stage [data-tx-shape="turbo"]');
  await page.waitForTimeout(160);
  assert.equal(await page.evaluate(() => document.querySelector('#tx-canvas').width), 1632);

  // Clicking Step 02 rail during streaming stops TX and returns to Step 02 QR; Space must NOT auto-start TX
  await page.click('#btn-step-phone');
  await page.waitForSelector('#send-step-phone:not([hidden])');
  assert.equal(await page.textContent('#win-state-bar'), 'READY · 0 B UPLOAD');
  await page.keyboard.press('Space');
  await page.waitForTimeout(180);
  assert.equal(await page.evaluate(() => document.querySelector('#tx-active-stage').hidden), true, 'Space key must NOT auto-start TX on Step 02');
  await page.click('#btn-start-tx');
  await page.waitForSelector('#tx-active-stage:not([hidden])', { timeout: 5000 });
  assert.equal(await page.textContent('#win-state-bar'), 'STREAMING · 0 B UPLOAD');

  await page.click('#btn-tx-back');
  await page.waitForTimeout(260);
  const afterTxCta = await page.evaluate(() => ({
    toPhonePrimary: document.querySelector('#btn-to-phone-step').classList.contains('btn--primary'),
    toPhoneText: document.querySelector('#btn-to-phone-step').textContent.trim(),
    hasQuickBtn: Boolean(document.querySelector('#btn-quick-start-tx')),
  }));
  assert.equal(afterTxCta.toPhonePrimary, true, 'After TX, Step 01 CTA must remain primary 次へ：スマホで開く');
  assert.equal(afterTxCta.toPhoneText, '次へ：スマホで開く');
  assert.equal(afterTxCta.hasQuickBtn, false);

  await page.click('#btn-clear-files');
  await page.waitForTimeout(220);
  await page.click('#sample-pdf');
  await page.waitForSelector('#send-selected:not([hidden])');
  const pdfSummary = await page.textContent('#sel-summary-text');
  assert.ok((await page.textContent('#send-file-list')).includes('via0-sample-sheet.pdf'), 'Sample PDF must add via0-sample-sheet.pdf');

  await page.click('#btn-clear-files');
  await page.waitForTimeout(200);
  await page.click('#sample-audio');
  await page.waitForSelector('#send-selected:not([hidden])');
  const wavSummary = await page.textContent('#sel-summary-text');
  assert.ok((await page.textContent('#send-file-list')).includes('sample-chime.wav'), 'Sample audio must add sample-chime.wav');
  await page.click('#btn-clear-files');
  await page.waitForTimeout(200);
  console.log(`PASS [4/11] Simplified 3-step Send (${sumBefore}), Step 02 QR (no Space start), PDF (${pdfSummary}), Audio (${wavSummary}) & mid-TX Wide/Square + Step 02 return verified`);

  // Verify XOR demo + FAQ zero-jump smooth accordion + Open Long-Form Story chapters
  await page.locator('#how').scrollIntoViewIfNeeded();
  await page.waitForTimeout(180);
  await page.click('#xor-demo');
  assert.equal(await page.locator('.xor-overlay svg').count(), 2, 'XOR demo must superimpose the two input patterns');
  await page.click('#xor-demo');
  assert.equal(await page.locator('.xor-overlay').count(), 0, 'XOR demo must reset on the second click');

  await page.evaluate(() => document.querySelector('#faq').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await page.waitForTimeout(150);
  const faqBefore = await page.evaluate(() => {
    const d = document.querySelectorAll('.faq-list details')[2];
    return { top: d.getBoundingClientRect().top, scrollY: window.scrollY };
  });
  await page.locator('.faq-list details summary').nth(2).click();
  await page.waitForTimeout(320);
  const faqAfter = await page.evaluate(() => {
    const d = document.querySelectorAll('.faq-list details')[2];
    const ans = d.querySelector('.faq-ans');
    return {
      top: d.getBoundingClientRect().top,
      scrollY: window.scrollY,
      open: d.open,
      ansMarginTop: parseFloat(getComputedStyle(ans).marginTop),
    };
  });
  assert.equal(faqAfter.open, true, 'FAQ item #3 must open cleanly');
  assert.equal(faqAfter.ansMarginTop, 0, '.faq-ans must have margin-top: 0 to avoid 12px snap stutter');
  assert.ok(Math.abs(faqAfter.top - faqBefore.top) <= 1.5, `FAQ click must NOT cause upward jump (before=${faqBefore.top}, after=${faqAfter.top})`);
  assert.ok(Math.abs(faqAfter.scrollY - faqBefore.scrollY) <= 1.5, `FAQ click must NOT shift scrollY`);

  // Also test smooth close + zero jump
  await page.locator('.faq-list details summary').nth(2).click();
  await page.waitForTimeout(280);
  const faqClosed = await page.evaluate(() => {
    const d = document.querySelectorAll('.faq-list details')[2];
    return {
      top: d.getBoundingClientRect().top,
      scrollY: window.scrollY,
      open: d.open,
      closing: d.classList.contains('is-closing'),
    };
  });
  assert.equal(faqClosed.open, false, 'FAQ item #3 must close cleanly');
  assert.equal(faqClosed.closing, false, '.is-closing class must clear after close finishes');
  assert.ok(Math.abs(faqClosed.top - faqBefore.top) <= 1.5, `FAQ close must NOT jump`);

  const sectionOrderAndStory = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('main section[id]')].map(s => s.id);
    const faqY = document.querySelector('#faq').getBoundingClientRect().top;
    const notesY = document.querySelector('#notes').getBoundingClientRect().top;
    const notesDetailsCount = document.querySelectorAll('#notes details').length;
    const storyChapters = [...document.querySelectorAll('#notes article.story-chapter')];
    const allOpenVisible = storyChapters.every(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 80);
    return { ids, faqBeforeNotes: faqY < notesY, notesDetailsCount, chapterCount: storyChapters.length, allOpenVisible };
  });
  assert.deepEqual(sectionOrderAndStory.ids, ['tool', 'principle', 'oss', 'faq', 'notes']);
  assert.equal(sectionOrderAndStory.faqBeforeNotes, true, 'FAQ must come before Open Story Notes');
  assert.equal(sectionOrderAndStory.notesDetailsCount, 0, 'Open Story Notes must have 0 collapsed <details>');
  assert.equal(sectionOrderAndStory.chapterCount, 7, 'Open Story Notes must display the prologue, 5 chapters and the next steps');
  assert.deepEqual(await page.locator('#notes .story-tag').allTextContents().then(tags => tags.map(t => t.trim()).slice(-3)), ['CHAPTER 04', 'CHAPTER 05', 'NEXT']);
  assert.equal(sectionOrderAndStory.allOpenVisible, true, 'All 7 story sections must be openly visible');
  console.log('PASS [5/11] XOR demo, FAQ zero-jump accordion, section order, and 5-part open story verified');

  // [6] DEDICATED RECEIVE VIEW (#r) 3-STATE FULLSCREEN CAMERA + VIRTUAL CAMERA END-TO-END RECEIVE TEST
  await page.evaluate(() => { window.location.hash = '#r'; });
  await page.waitForFunction(() => document.documentElement.dataset.view === 'receive', null, { timeout: 5000 });
  await page.waitForTimeout(200);
  const rxViewCheck = await page.evaluate(() => ({
    view: document.documentElement.dataset.view,
    heroDisplay: getComputedStyle(document.querySelector('.act-hero')).display,
    toolDisplay: getComputedStyle(document.querySelector('#tool')).display,
    footerDisplay: getComputedStyle(document.querySelector('.site-footer')).display,
    rxDisplay: getComputedStyle(document.querySelector('#rx-page')).display,
    camObjectFit: getComputedStyle(document.querySelector('#cam-video')).objectFit,
  }));
  assert.equal(rxViewCheck.view, 'receive');
  assert.equal(rxViewCheck.heroDisplay, 'none', 'Marketing hero must be hidden in Dedicated Receive View');
  assert.equal(rxViewCheck.toolDisplay, 'none', 'PC tool section must be hidden in Dedicated Receive View');
  assert.equal(rxViewCheck.footerDisplay, 'none', 'Desktop footer must hide in Dedicated Receive View for 1-screen idle fit');
  assert.notEqual(rxViewCheck.rxDisplay, 'none');
  assert.equal(rxViewCheck.camObjectFit, 'contain', 'Camera video must use object-fit: contain (zero sensor crop)');

  const rxLightContrast = await auditContrast(page);
  assert.equal(rxLightContrast.failures.length, 0, `Receive Light contrast failures: ${JSON.stringify(rxLightContrast.failures)}`);

  await page.evaluate(async () => {
    await globalThis.__via0EnsureOpticalLink();
    const { packBundle, createSamplePdfBytes } = await import('./sdk/bundle.js');
    const noteBytes = new TextEncoder().encode('via0 virtual camera E2E verified payload!');
    const { packet } = await packBundle([
      { name: 'e2e-pass.pdf', type: 'application/pdf', bytes: createSamplePdfBytes() },
      { name: 'e2e-note.txt', type: 'text/plain', bytes: noteBytes },
    ]);
    const enc = new globalThis.OpticalLink.BinaryEncoder(packet, { mode: 'standard', displayFps: 30 });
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
  const rxE2e = await page.evaluate(() => ({
    banner: document.querySelector('#rx-result-host .verified-banner').textContent,
    hasResultCard: document.querySelector('#rx-result-host .verified-banner').classList.contains('rx-result-card'),
    metrics: [...document.querySelectorAll('#rx-result-host .rx-metric-cell')].map(c => ({
      label: c.querySelector('.rx-metric-label')?.textContent || '',
      val: c.querySelector('.rx-metric-val')?.textContent || '',
      sub: c.querySelector('.rx-metric-sub')?.textContent || '',
    })),
    liveStatus: document.querySelector('#rx-live-status').textContent,
    errText: document.querySelector('#rx-error').textContent,
    camHiddenOnDone: document.querySelector('#cam-viewport').hidden,
    rxCameraLockReleased: !document.documentElement.classList.contains('is-rx-camera'),
    againBtnPresent: Boolean(document.querySelector('#btn-rx-again')),
    files: [...document.querySelectorAll('#rx-result-host .file-name')].map(n => n.textContent),
  }));
  assert.equal(rxE2e.errText, '', `[C-1/C-2] Receive error must be empty, got: ${rxE2e.errText}`);
  assert.equal(rxE2e.hasResultCard, true, 'Verified banner must render 3-column metrics card');
  assert.ok(rxE2e.banner.includes('欠けなし確認済み'), `Unexpected receive banner: ${rxE2e.banner}`);
  assert.equal(rxE2e.metrics.length, 3, `Expected 3 metric cells, got ${rxE2e.metrics.length}`);
  assert.deepEqual(rxE2e.metrics.map(m => m.label), ['容量', '時間', '実効速度']);
  assert.ok(rxE2e.metrics.every(m => m.val.length > 0), `All metric values must be non-empty: ${JSON.stringify(rxE2e.metrics)}`);
  assert.ok(rxE2e.metrics[2].val.includes('KiB/s'), `Effective speed metric must show KiB/s: ${rxE2e.metrics[2].val}`);
  assert.ok(/Mbps|kbps/.test(rxE2e.metrics[2].sub), `Speed sub-metric must show Mbps/kbps: ${rxE2e.metrics[2].sub}`);
  assert.ok(rxE2e.liveStatus.includes('受け取りが完了しました'), `[H-1] Always-visible SR live status must announce completion: "${rxE2e.liveStatus}"`);
  assert.equal(rxE2e.camHiddenOnDone, true, 'Fullscreen camera viewfinder must auto-close upon completion');
  assert.equal(rxE2e.rxCameraLockReleased, true, 'is-rx-camera scroll lock must be released upon completion');
  assert.equal(rxE2e.againBtnPresent, true, 'Receive-again button must render after completion');
  assert.deepEqual(rxE2e.files, ['e2e-pass.pdf', 'e2e-note.txt']);
  const rxDoneContrast = await auditContrast(page);
  assert.equal(rxDoneContrast.failures.length, 0, `Receive Result Card contrast failures: ${JSON.stringify(rxDoneContrast.failures)}`);
  await page.screenshot({ path: resolve(shotDir, '08b_light_rx_verified.png') });

  // Return from Dedicated Receive View back to Full Site View
  await page.click('#btn-rx-to-site');
  await page.waitForFunction(() => document.documentElement.dataset.view === 'site', null, { timeout: 5000 });
  console.log(`PASS [6/11] Dedicated Receive View (#r) contrast + Virtual Camera E2E verified (0 errors, ${rxE2e.metrics.map(m => `${m.label}:${m.val}`).join(' · ')})`);

  // [6a] A crashed decoder restarts once by itself; repeated crashes stop with a message
  for (const crashes of [1, 99]) {
    const crashCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const crashPage = await crashCtx.newPage();
    crashPage.on('pageerror', e => errors.push(`crash pageerror: ${e.message}`));
    let workers = 0;
    await crashCtx.route('**/sdk/camera-worker.js*', async route => {
      const response = await route.fetch();
      const crash = "\nOpticalLink.BinaryDecoder.prototype.pushLuma = () => { throw new WebAssembly.RuntimeError('unreachable'); };";
      await route.fulfill({ response, body: await response.text() + (++workers <= crashes ? crash : '') });
    });
    await crashPage.goto(`${baseUrl}/#r`, { waitUntil: 'networkidle' });
    await crashPage.evaluate(async () => {
      await globalThis.__via0EnsureOpticalLink();
      const { packBundle } = await import('./sdk/bundle.js');
      const { packet } = await packBundle([{ name: 'after-crash.txt', type: 'text/plain', bytes: new TextEncoder().encode('recovered') }]);
      const enc = new globalThis.OpticalLink.BinaryEncoder(packet, { mode: 'standard', displayFps: 30 });
      const src = Object.assign(document.createElement('canvas'), { width: enc.width, height: enc.height });
      const cam = Object.assign(document.createElement('canvas'), { width: 960, height: 960 });
      const draw = () => {
        src.getContext('2d').putImageData(enc.nextFrame(), 0, 0);
        const c = cam.getContext('2d');
        c.fillStyle = '#f3f6fa';
        c.fillRect(0, 0, 960, 960);
        c.drawImage(src, 68, 68, 824, 824);
      };
      draw();
      setInterval(draw, 33);
      const stream = cam.captureStream(30);
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => stream } });
    });
    await crashPage.click('#btn-start-cam');
    if (crashes === 1) {
      await crashPage.waitForSelector('#rx-result-host .verified-banner', { timeout: 15000 });
      assert.deepEqual(await crashPage.locator('#rx-result-host .file-name').allTextContents(), ['after-crash.txt']);
      assert.equal(workers, 2, 'One crash must start exactly one replacement worker');
      assert.equal(await crashPage.textContent('#rx-error'), '');
    } else {
      await crashPage.waitForFunction(() => document.querySelector('#rx-error').textContent.includes('読み取り処理でエラー'), null, { timeout: 15000 });
      assert.equal(workers, 3, 'Repeated crashes must stop after two restarts');
      assert.equal(await crashPage.locator('#cam-viewport').isHidden(), true, 'Camera must close after repeated crashes');
      assert.equal(await crashPage.locator('#btn-start-cam').isVisible(), true, 'Start button must return after repeated crashes');
    }
    await crashCtx.close();
  }
  console.log('PASS [6a] Decoder crash recovery and repeated-crash message verified');

  // [6b] Epilogue: the paint window sends untitled.png, and /?view=art#r shows it whole as a picture
  {
    const artCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    const art = await artCtx.newPage();
    art.on('pageerror', e => errors.push(`art pageerror: ${e.message}`));
    await art.goto(baseUrl, { waitUntil: 'networkidle' });
    await art.locator('#last-send').scrollIntoViewIfNeeded();
    await art.click('#last-save');
    const [saved] = await Promise.all([art.waitForEvent('download'), art.click('#save-confirm')]);
    const original = readFileSync(await saved.path());
    await art.click('#last-send');
    await art.waitForSelector('#send-dialog[open]');
    await art.evaluate(async () => {
      await globalThis.__via0EnsureOpticalLink();
      const Original = globalThis.OpticalLink.BinaryEncoder;
      globalThis.OpticalLink.BinaryEncoder = class extends Original {
        constructor(...args) {
          super(...args);
          window.__artEncoder = this;
          this.close = () => {};
        }
      };
    });
    await art.click('#send-start');
    await art.waitForSelector('#send-pane-stream:not([hidden])');
    await art.click('#send-stop');
    await art.setViewportSize({ width: 390, height: 844 });
    await art.evaluate(() => {
      history.replaceState(null, '', '/?view=art');
      window.location.hash = '#r';
      const enc = window.__artEncoder;
      const src = document.createElement('canvas');
      src.width = enc.width;
      src.height = enc.height;
      const cam = document.createElement('canvas');
      cam.width = cam.height = 960;
      const draw = () => {
        src.getContext('2d').putImageData(enc.nextFrame(), 0, 0);
        const c = cam.getContext('2d');
        c.fillStyle = '#f3f6fa';
        c.fillRect(0, 0, 960, 960);
        c.drawImage(src, 68, 68, 824, 824);
      };
      draw();
      setInterval(draw, 33);
      const stream = cam.captureStream(30);
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => stream } });
    });
    await art.waitForFunction(() => document.documentElement.dataset.rx === 'art');
    await art.click('#btn-start-cam');
    await art.waitForSelector('.rx-art-sheet img', { timeout: 15000 });
    await art.waitForTimeout(900);
    const shown = await art.evaluate(() => {
      const img = document.querySelector('.rx-art-sheet img');
      const r = img.getBoundingClientRect();
      return {
        ratio: r.width / r.height / (img.naturalWidth / img.naturalHeight),
        thanks: getComputedStyle(document.querySelector('.rx-art-thanks')).opacity,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.ok(Math.abs(shown.ratio - 1) < 0.02, `Received picture must not be cropped: ${JSON.stringify(shown)}`);
    assert.equal(shown.thanks, '1', 'Thank-you line must be visible after the picture');
    assert.equal(shown.overflow, false);
    const artContrast = await auditContrast(art);
    assert.equal(artContrast.failures.length, 0, `Picture view contrast failures: ${JSON.stringify(artContrast.failures)}`);
    await art.screenshot({ path: resolve(shotDir, '08c_art_received.png') });
    const [kept] = await Promise.all([art.waitForEvent('download'), art.click('.rx-art-actions a[download]')]);
    assert.equal(Buffer.compare(original, readFileSync(await kept.path())), 0, 'Received picture must match untitled.png byte for byte');
    await art.click('#rx-art-close');
    assert.equal(await art.evaluate(() => document.documentElement.dataset.view), 'site');
    assert.ok(!art.url().includes('view=art'), 'Closing the picture must drop ?view=art');
    await artCtx.close();
  }
  console.log('PASS [6b] Epilogue send, whole-picture receive view and thank-you line verified');

  // [7] prefers-reduced-motion check (cloud drift & smooth scroll suppressed)
  {
    const rmCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const rmPage = await rmCtx.newPage();
    await rmPage.goto(baseUrl, { waitUntil: 'networkidle' });
    const rmState = await rmPage.evaluate(() => ({
      cloudAnim: getComputedStyle(document.querySelector('.cloud-strip-a')).animationName,
      thanksAnim: getComputedStyle(document.querySelector('.rx-art-thanks')).animationName,
      scrollBeh: getComputedStyle(document.documentElement).scrollBehavior,
    }));
    assert.equal(rmState.cloudAnim, 'none', 'prefers-reduced-motion must disable cloud drift animation');
    assert.equal(rmState.thanksAnim, 'none', 'prefers-reduced-motion must disable the thank-you fade');
    assert.equal(rmState.scrollBeh, 'auto');
    await rmCtx.close();
  }
  console.log('PASS [7/10] prefers-reduced-motion disables ambient animations cleanly');

  // [8] Service Worker ready status + Offline Reload
  await page.waitForFunction(() => document.documentElement.dataset.swReady === '1', null, { timeout: 8000 });
  await ctx.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const offlineBrand = await page.textContent('.masthead-name');
  const offlineH1 = await page.textContent('.hero-h1');
  assert.ok(offlineBrand.includes('via0') && offlineH1.includes('PC画面の光で') && offlineH1.includes('スマホにファイルを送る'), `Offline reload mismatch: ${offlineBrand} / ${offlineH1}`);
  await ctx.setOffline(false);
  console.log('PASS [8/11] Service Worker ready status + Network-First HTML offline fallback verified');

  // [9] Zero errors, zero CSP violations, zero external requests
  const pageCsp = await page.evaluate(() => window.__cspViolations || []);
  cspViolations.push(...pageCsp);
  assert.equal(errors.length, 0, `Errors detected: ${errors.join('; ')}`);
  assert.equal(cspViolations.length, 0, `CSP violations detected: ${cspViolations.join('; ')}`);
  assert.equal(externalReqs.length, 0, `External requests detected: ${externalReqs.join('; ')}`);
  console.log('PASS [9/11] Zero console errors, zero page errors, zero CSP violations, zero external requests');
  await ctx.close();

  // ==========================================================================
  // 2. Responsive Sweep (1024, 768, 390 touch mobile, 320 narrow, 200% font zoom)
  // ==========================================================================
  const viewports = [
    { name: 'tablet_landscape', width: 1024, height: 768, touch: true,  phone: false },
    { name: 'tablet_pro_834',   width: 834,  height: 1194, touch: true, phone: false },
    { name: 'tablet_portrait',  width: 768,  height: 1024, touch: true, phone: false },
    { name: 'mobile_390',       width: 390,  height: 844,  touch: true, phone: true },
    { name: 'narrow_320',       width: 320,  height: 568,  touch: true, phone: true },
  ];

  for (const vp of viewports) {
    const vCtx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 2,
      hasTouch: vp.touch,
      isMobile: vp.phone,
    });
    const vPage = await vCtx.newPage();
    await vPage.goto(baseUrl, { waitUntil: 'networkidle' });
    await vPage.waitForTimeout(240);

    const metrics = await vPage.evaluate(() => {
      const ossScroll = document.querySelector('#oss .oss-table-scroll');
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        viewMode: document.documentElement.dataset.view,
        textareaPx: parseFloat(getComputedStyle(document.querySelector('#note-textarea')).fontSize),
        emptyRxDisplay: getComputedStyle(document.querySelector('#rx-result-host')).display,
        ossClip: ossScroll ? (ossScroll.scrollWidth > ossScroll.clientWidth + 1) : false,
      };
    });
    assert.ok(metrics.scrollW <= metrics.innerW, `Horizontal overflow at ${vp.name}: ${metrics.scrollW} > ${metrics.innerW}`);
    assert.ok(metrics.textareaPx >= 16, `Mobile input font-size < 16px (${metrics.textareaPx}px)`);
    if (vp.phone) {
      assert.equal(metrics.viewMode, 'site', `Touch smartphone root URL must open full site view at ${vp.name}`);
      assert.equal(metrics.emptyRxDisplay, 'none', '[P0-3] Empty .received-output must collapse with display: none');
    } else {
      assert.equal(metrics.viewMode, 'site', `Tablet/desktop viewport must open full site view at ${vp.name}`);
      assert.equal(metrics.ossClip, false, `OSS table must not clip horizontally at ${vp.name}`);
    }

    if (vp.name === 'tablet_landscape') {
      const grid1024 = await vPage.evaluate(() => {
        const rectOf = el => {
          el.scrollIntoView({ behavior: 'instant', block: 'center' });
          return el.getBoundingClientRect();
        };
        const frameStart = rectOf(document.querySelector('.act-hero .wrap')).left;
        const nodes = [
          { s: 'principle-bridge', el: document.querySelector('#principle .principle-bridge .narrative-col') },
          { s: 'fountain-spread', el: document.querySelector('#principle .fountain-spread .narrative-col') },
          { s: 'spec-ledger', el: document.querySelector('#oss .spec-ledger .narrative-col') },
          { s: 'faq-split', el: document.querySelector('#faq .faq-split .narrative-col') },
          { s: 'story-body[0]', el: document.querySelector('#notes .story-chapter .story-body') },
        ].map(n => ({ s: n.s, dx: rectOf(n.el).left - frameStart }));
        const fd = document.querySelector('#fountain-diagram');
        fd.scrollIntoView({ behavior: 'instant', block: 'center' });
        const fOverflow = fd.scrollWidth > fd.clientWidth + 1;
        return { nodes, fOverflow };
      });
      for (const n of grid1024.nodes) {
        assert.ok(Math.abs(n.dx - 268) <= 1, `1024px narrative-start mismatch on ${n.s}: dx=${n.dx}`);
      }
      assert.equal(grid1024.fOverflow, false, '#fountain-diagram must not overflow horizontally at 1024px');
      await vPage.screenshot({ path: resolve(shotDir, '10_tablet_1024_fountain.png') });
    }

    if (vp.name === 'tablet_portrait') {
      await vPage.locator('#oss .oss-table-wrap').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(180);
      const tabThumbs = await vPage.evaluate(() => [...document.querySelectorAll('#oss .oss-code-thumb img')].map(img => {
        const fr = img.closest('figure').getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        return {
          ratio: ir.width / ir.height,
          padLeft: ir.left - fr.left,
          padRight: fr.right - ir.right,
          padTop: ir.top - fr.top,
          padBottom: fr.bottom - ir.bottom,
        };
      }));
      assert.equal(tabThumbs.length, 5);
      for (const tt of tabThumbs) {
        assert.ok(Math.abs(tt.ratio - 1.5) <= 0.015, `Tablet 768px .oss-code-thumb must keep 3:2 ratio: ${JSON.stringify(tt)}`);
        assert.ok(tt.padLeft >= 3.5 && tt.padRight >= 3.5 && tt.padTop >= 3.5 && tt.padBottom >= 3.5, `Tablet 768px .oss-code-thumb frame must enclose all 4 sides: ${JSON.stringify(tt)}`);
      }
      await vPage.screenshot({ path: resolve(shotDir, '10b_tablet_768_oss_table.png') });
    }

    if (vp.name === 'mobile_390') {
      // Root / on touch phone opens Full Site View and shows the PC Sender window with mobile preview banner + interactive flow
      const mobSite = await vPage.evaluate(() => ({
        view: document.documentElement.dataset.view,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        hasHeroRxBtn: Boolean(document.querySelector('#btn-open-rx-hero, .hero-mobile-only-cta')),
        pcSenderVisible: getComputedStyle(document.querySelector('.pc-send-only')).display !== 'none',
        mobileBannerVisible: getComputedStyle(document.querySelector('.mobile-preview-banner')).display !== 'none',
        trayRxBtnVisible: getComputedStyle(document.querySelector('#btn-tray-open-rx')).display !== 'none',
        pasteHintHidden: getComputedStyle(document.querySelector('.desktop-paste-hint')).display === 'none',
      }));
      assert.equal(mobSite.view, 'site');
      assert.equal(mobSite.overflow, false, 'Smartphone Site View must have zero overflow at 390px');
      assert.equal(mobSite.hasHeroRxBtn, false, 'Hero must not render duplicate mobile receive CTA');
      assert.equal(mobSite.pcSenderVisible, true, 'PC file sender preview must display on touch smartphone');
      assert.equal(mobSite.mobileBannerVisible, true, 'Touch smartphone #tool must show mobile preview banner');
      assert.equal(mobSite.trayRxBtnVisible, true, 'Mobile preview banner must show camera receiver link');
      assert.equal(mobSite.pasteHintHidden, true, 'Mobile drop zone must hide desktop Ctrl+V paste hint');
      await vPage.screenshot({ path: resolve(shotDir, '09_mobile_390_hero.png') });
      const mobSiteContrast = await auditContrast(vPage);
      assert.equal(mobSiteContrast.failures.length, 0, `Mobile Site contrast failures: ${JSON.stringify(mobSiteContrast.failures)}`);
      await vPage.locator('#tool').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(180);
      await vPage.screenshot({ path: resolve(shotDir, '09b_mobile_390_tool.png') });

      await vPage.locator('#oss .oss-table tbody tr:first-child').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(180);
      const mobThumbs = await vPage.evaluate(() => [...document.querySelectorAll('#oss .oss-code-thumb img')].map(img => {
        const fr = img.closest('figure').getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        return {
          ratio: ir.width / ir.height,
          padLeft: ir.left - fr.left,
          padRight: fr.right - ir.right,
          padTop: ir.top - fr.top,
          padBottom: fr.bottom - ir.bottom,
        };
      }));
      assert.equal(mobThumbs.length, 5);
      for (const mt of mobThumbs) {
        assert.ok(Math.abs(mt.ratio - 1.5) <= 0.015, `Mobile 390px .oss-code-thumb must keep 3:2 ratio: ${JSON.stringify(mt)}`);
        assert.ok(mt.padLeft >= 3.5 && mt.padRight >= 3.5 && mt.padTop >= 3.5 && mt.padBottom >= 3.5, `Mobile 390px .oss-code-thumb frame must enclose all 4 sides: ${JSON.stringify(mt)}`);
      }
      await vPage.screenshot({ path: resolve(shotDir, '09d_mobile_390_oss_table.png') });
      await vPage.locator('#oss tr.oss-row--via0').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(180);
      await vPage.screenshot({ path: resolve(shotDir, '09e_mobile_390_oss_via0.png') });
      await vPage.locator('#tool').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(120);

      // Mobile interactive preview flow: Sample Photos -> Step 02 note & CTA -> Step 03 Square optical code
      await vPage.click('#sample-photos');
      await vPage.waitForSelector('#send-selected:not([hidden])');
      await vPage.click('#btn-to-phone-step');
      await vPage.waitForSelector('#send-step-phone:not([hidden])');
      await vPage.waitForTimeout(180);
      const mobStep2 = await vPage.evaluate(() => ({
        noteVisible: getComputedStyle(document.querySelector('.mobile-step2-note')).display !== 'none',
        startBtnText: document.querySelector('#btn-start-tx').textContent.trim(),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }));
      assert.equal(mobStep2.noteVisible, true, 'Mobile Step 02 note must be visible on touch smartphone');
      assert.equal(mobStep2.startBtnText, 'カラーコードを映して確認する');
      assert.equal(mobStep2.overflow, false, 'Mobile Step 02 must have zero horizontal overflow');

      await vPage.click('#btn-start-tx');
      await vPage.waitForSelector('#tx-active-stage:not([hidden])');
      await vPage.waitForTimeout(360);
      const mobTx = await vPage.evaluate(() => {
        const c = document.querySelector('#tx-canvas');
        return {
          w: c.width,
          h: c.height,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          fsBtnHidden: document.querySelector('#btn-tx-fullscreen').hidden,
        };
      });
      assert.equal(mobTx.w, 824, `Mobile default TX must use Square 824x824 (got ${mobTx.w}x${mobTx.h})`);
      assert.equal(mobTx.h, 824);
      assert.equal(mobTx.overflow, false, 'Mobile Step 03 TX must have zero horizontal overflow');
      assert.equal(mobTx.fsBtnHidden, true, 'Mobile TX must keep #btn-tx-fullscreen hidden');
      const mobTxContrast = await auditContrast(vPage);
      assert.equal(mobTxContrast.failures.length, 0, `Mobile TX contrast failures: ${JSON.stringify(mobTxContrast.failures)}`);
      await vPage.locator('#workspace').scrollIntoViewIfNeeded();
      await vPage.waitForTimeout(140);
      await vPage.screenshot({ path: resolve(shotDir, '09c_mobile_390_tx_square.png') });

      await vPage.click('#btn-tx-back');
      await vPage.waitForSelector('#send-step-files:not([hidden])');
      await vPage.click('#btn-clear-files');
      await vPage.waitForTimeout(160);

      // Tapping tray banner CTA "カメラ受信画面を開く" switches to Smartphone Receiver View (#r)
      await vPage.locator('#btn-tray-open-rx').scrollIntoViewIfNeeded();
      await vPage.click('#btn-tray-open-rx');
      await vPage.waitForFunction(() => document.documentElement.dataset.view === 'receive', null, { timeout: 5000 });
      await vPage.waitForTimeout(180);

      const rxMob = await vPage.evaluate(() => ({
        view: document.documentElement.dataset.view,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        stepsCount: document.querySelectorAll('#cam-idle-prompt .rx-steps li').length,
        startBtnTop: document.querySelector('#btn-start-cam').getBoundingClientRect().top,
      }));
      assert.equal(rxMob.view, 'receive');
      assert.equal(rxMob.overflow, false, 'Smartphone Receiver View must have zero overflow at 390px');
      assert.equal(rxMob.stepsCount, 2, 'Smartphone Receiver View must display 2 crisp hairline instructions');
      assert.ok(rxMob.startBtnTop < 620, `Start camera CTA must sit comfortably above the fold on 390x844 (top=${rxMob.startBtnTop})`);
      await vPage.screenshot({ path: resolve(shotDir, '10_mobile_390_receive.png') });

      // Test Fullscreen Camera Viewfinder HUD at 390x844 using a synthetic mock stream
      await vPage.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 720; c.height = 1280;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#181c24'; ctx.fillRect(0, 0, 720, 1280);
        ctx.fillStyle = '#2d3748'; ctx.fillRect(60, 260, 600, 760);
        const s = c.captureStream(15);
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: { getUserMedia: async () => s },
        });
      });
      await vPage.click('#btn-start-cam');
      await vPage.waitForSelector('#cam-viewport:not([hidden])');
      await vPage.waitForTimeout(220);
      const mobCam = await vPage.evaluate(() => {
        const r = document.querySelector('#cam-viewport').getBoundingClientRect();
        return {
          isRxCamera: document.documentElement.classList.contains('is-rx-camera'),
          w: Math.round(r.width),
          h: Math.round(r.height),
          innerW: window.innerWidth,
          innerH: window.innerHeight,
        };
      });
      assert.equal(mobCam.isRxCamera, true, 'Mobile active camera must lock page scroll via is-rx-camera');
      assert.ok(Math.abs(mobCam.w - mobCam.innerW) <= 2 && Math.abs(mobCam.h - mobCam.innerH) <= 2, `Fullscreen viewfinder must cover entire mobile viewport: ${JSON.stringify(mobCam)}`);
      const mobCamContrast = await auditContrast(vPage);
      assert.equal(mobCamContrast.failures.length, 0, `Fullscreen Camera HUD contrast failures: ${JSON.stringify(mobCamContrast.failures)}`);
      await vPage.screenshot({ path: resolve(shotDir, '10c_mobile_390_cam_fullscreen.png') });

      // Simulate active receiving HUD state on 390x844 (42%, 1,197 / 2,806 KB, 742 KB/s, 残り約2秒) and verify contrast & layout
      await vPage.evaluate(() => {
        const wrap = document.querySelector('#rx-progress-wrap');
        wrap.classList.add('is-receiving');
        document.querySelector('#rx-guide').hidden = true;
        const sizeEl = document.querySelector('#rx-size');
        sizeEl.hidden = false;
        sizeEl.textContent = '1,197 / 2,806 KB';
        document.querySelector('#rx-live-metrics').hidden = false;
        document.querySelector('#rx-status-label').textContent = '読み取り中';
        document.querySelector('#rx-pct').textContent = '42%';
        document.querySelector('#rx-bar-fill').style.width = '42%';
        document.querySelector('#rx-speed').textContent = '742 KB/s';
        document.querySelector('#rx-eta').textContent = '残り約2秒';
      });
      await vPage.waitForTimeout(120);
      const mobReceivingHud = await vPage.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        isReceiving: document.querySelector('#rx-progress-wrap').classList.contains('is-receiving'),
        guideHidden: document.querySelector('#rx-guide').hidden,
        sizeVisible: !document.querySelector('#rx-size').hidden,
        footVisible: !document.querySelector('#rx-live-metrics').hidden,
      }));
      assert.equal(mobReceivingHud.overflow, false, 'Receiving HUD must not overflow 390px viewport');
      assert.equal(mobReceivingHud.isReceiving, true);
      assert.equal(mobReceivingHud.guideHidden, true);
      assert.equal(mobReceivingHud.sizeVisible, true);
      assert.equal(mobReceivingHud.footVisible, true);
      const mobReceivingContrast = await auditContrast(vPage);
      assert.equal(mobReceivingContrast.failures.length, 0, `Receiving HUD contrast failures: ${JSON.stringify(mobReceivingContrast.failures)}`);
      await vPage.screenshot({ path: resolve(shotDir, '10d_mobile_390_cam_receiving.png') });

      // Upright screens show the picture at full width under two slim bars. The clear part must still
      // hold a code at its fastest size (74% of the camera's long side). Sideways, nothing overlaps.
      for (const [w, h] of [[390, 664], [320, 568], [844, 340], [390, 844]]) {
        await vPage.setViewportSize({ width: w, height: h });
        for (const receiving of [false, true]) {
          const covered = await vPage.evaluate(on => {
            document.querySelector('#rx-progress-wrap').classList.toggle('is-receiving', on);
            document.querySelector('#rx-guide').hidden = on;
            document.querySelector('#rx-live-metrics').hidden = !on;
            document.querySelector('#rx-size').hidden = !on;
            const el = document.querySelector('#cam-video');
            const video = el.getBoundingClientRect();
            const clear = document.querySelector('#cam-overlay').getBoundingClientRect();
            const pictureH = Math.min(video.height, video.width * el.videoHeight / el.videoWidth);
            const pictureW = pictureH * el.videoWidth / el.videoHeight;
            const hits = ['.cam-hud-top', '.cam-hud-panel'].filter(q => {
              const b = document.querySelector(q).getBoundingClientRect();
              return Math.min(b.right, clear.right) - Math.max(b.left, clear.left) > 1
                && Math.min(b.bottom, clear.bottom) - Math.max(b.top, clear.top) > 1;
            });
            return { hits, w: pictureW, share: Math.min(1, clear.height / pictureH) };
          }, receiving);
          assert.deepEqual(covered.hits, [], `Aiming area covered at ${w}x${h} (receiving=${receiving}): ${covered.hits}`);
          assert.ok(covered.share >= 0.76, `Aiming area too short at ${w}x${h}: ${JSON.stringify(covered)}`);
          if (h > w) assert.ok(covered.w >= w - 1, `Picture must span the screen width at ${w}x${h}: ${JSON.stringify(covered)}`);
        }
      }

      await vPage.click('#btn-stop-cam');
      await vPage.waitForTimeout(160);
      assert.equal(await vPage.evaluate(() => document.documentElement.classList.contains('is-rx-camera')), false);

      // The 4:3 size is asked for first. A phone that only offers it at 30 fps must drop to 1080p at 60 fps
      for (const [fps, expected] of [[60, [1440]], [30, [1440, 1080]]]) {
        const asked = await vPage.evaluate(async rate => {
          const heights = [];
          const streams = [];
          Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
              getUserMedia: async ({ video }) => {
                const height = video.height.ideal;
                heights.push(height);
                const c = document.createElement('canvas');
                c.width = 192; c.height = height / 10;
                c.getContext('2d').fillRect(0, 0, c.width, c.height);
                const stream = c.captureStream(15);
                stream.getVideoTracks()[0].getSettings = () => ({ width: 1920, height, frameRate: height > 1080 ? rate : 60 });
                streams.push(stream);
                return stream;
              },
            },
          });
          document.querySelector('#btn-start-cam').click();
          await new Promise(done => setTimeout(done, 400));
          const live = streams.map(stream => stream.getVideoTracks()[0].readyState);
          document.querySelector('#btn-stop-cam').click();
          return { heights, live };
        }, fps);
        assert.deepEqual(asked.heights, expected, `Camera sizes asked at ${fps} fps`);
        assert.equal(asked.live.at(-1), 'live');
        assert.ok(asked.live.slice(0, -1).every(state => state === 'ended'), 'The slow camera stream must be closed');
        await vPage.waitForTimeout(160);
      }

      // Mobile 390x844 virtual camera E2E completion -> 3-column result metrics card check
      await vPage.evaluate(async () => {
        await globalThis.__via0EnsureOpticalLink();
        const { packBundle, createSamplePdfBytes } = await import('./sdk/bundle.js');
        const noteBytes = new TextEncoder().encode('via0 mobile 390 E2E verified payload!');
        const noise = new Uint8Array(200_000);
        for (let i = 0; i < noise.length; i += 50_000) crypto.getRandomValues(noise.subarray(i, i + 50_000));
        const { packet } = await packBundle([
          { name: 'mobile-pass.pdf', type: 'application/pdf', bytes: createSamplePdfBytes() },
          { name: 'mobile-note.txt', type: 'text/plain', bytes: noteBytes },
          // Large enough to need many camera frames, so the frame overlay is on screen for a while
          { name: 'mobile-noise.bin', type: 'application/octet-stream', bytes: noise },
        ]);
        const enc = new globalThis.OpticalLink.BinaryEncoder(packet, { mode: 'standard', displayFps: 30 });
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
          value: { getUserMedia: async () => stream },
        });
      });
      // The blue frame must match the code's shape even on a screen taller than the overlay's 1280px cap
      await vPage.setViewportSize({ width: 390, height: 1600 });
      await vPage.evaluate(() => {
        globalThis.__frameBox = null;
        const sample = () => {
          const o = document.querySelector('#cam-overlay');
          if (!globalThis.__frameBox && o?.width > 1 && o.getBoundingClientRect().width > 1) {
            const { data } = o.getContext('2d').getImageData(0, 0, o.width, o.height);
            let l = 1e9, t = 1e9, r = -1, b = -1;
            for (let i = 0, p = 0; i < data.length; i += 4, p++) {
              if (data[i] < 90 && data[i + 1] > 160 && data[i + 2] > 220 && data[i + 3] > 200) {
                const x = p % o.width, y = Math.floor(p / o.width);
                l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
              }
            }
            if (r > l) {
              const c = o.getBoundingClientRect();
              globalThis.__frameBox = { w: (r - l) * c.width / o.width, h: (b - t) * c.height / o.height, screenW: c.width };
            }
          }
          if (!globalThis.__frameBox) requestAnimationFrame(sample);
        };
        sample();
      });
      await vPage.click('#btn-start-cam');
      await vPage.waitForSelector('#rx-result-host .verified-banner.rx-result-card', { timeout: 15000 });
      const frameBox = await vPage.evaluate(() => globalThis.__frameBox);
      assert.ok(frameBox, 'The blue frame must appear while reading');
      assert.ok(Math.abs(frameBox.w / frameBox.h - 1) < 0.03, `Frame around a square code must be square: ${JSON.stringify(frameBox)}`);
      const frameShare = frameBox.w / frameBox.screenW;
      assert.ok(frameShare > 0.75 && frameShare < 0.88, `Frame must hug the code (0.86 of the picture): ${JSON.stringify(frameBox)}`);
      await vPage.setViewportSize({ width: 390, height: 844 });
      await vPage.waitForTimeout(160);
      const mobResultCard = await vPage.evaluate(() => {
        const cells = [...document.querySelectorAll('#rx-result-host .rx-metric-cell')];
        const tops = cells.map(c => Math.round(c.getBoundingClientRect().top));
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          cellCount: cells.length,
          maxTopDiff: Math.max(...tops) - Math.min(...tops),
          labels: cells.map(c => c.querySelector('.rx-metric-label')?.textContent || ''),
        };
      });
      assert.equal(mobResultCard.overflow, false, 'Mobile 390 result metrics card must have zero overflow');
      assert.equal(mobResultCard.cellCount, 3);
      assert.ok(mobResultCard.maxTopDiff <= 2, `Mobile 390 result metrics must align on 1 row (topDiff=${mobResultCard.maxTopDiff})`);
      assert.deepEqual(mobResultCard.labels, ['容量', '時間', '実効速度']);
      const mobResultContrast = await auditContrast(vPage);
      assert.equal(mobResultContrast.failures.length, 0, `Mobile 390 result card contrast failures: ${JSON.stringify(mobResultContrast.failures)}`);
      await vPage.screenshot({ path: resolve(shotDir, '10e_mobile_390_rx_verified.png') });

      // Tapping "via0について読む" returns to clean root URL in site view (no #r hash remaining)
      await vPage.click('#btn-rx-to-site');
      await vPage.waitForFunction(() => document.documentElement.dataset.view === 'site', null, { timeout: 5000 });
      assert.equal(await vPage.evaluate(() => window.location.hash), '', 'Returning to site view should clear #r hash');

      // Cold-boot via QR scan URL /#r
      const vRx = await vCtx.newPage();
      await vRx.goto(`${baseUrl}/#r`, { waitUntil: 'networkidle' });
      await vRx.waitForTimeout(180);
      assert.equal(await vRx.evaluate(() => document.documentElement.dataset.view), 'receive');
      await vRx.close();
    }
    await vCtx.close();
  }
  console.log('PASS [10/11] Responsive sweep verified at 1024/768/390/320px (zero overflow, collapsed empty rx-host, hidden mobile Ctrl+V, hash precedence)');

  // [11] 200% root font-size zoom check
  {
    const zCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const zPage = await zCtx.newPage();
    await zPage.goto(baseUrl, { waitUntil: 'networkidle' });
    await zPage.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    await zPage.waitForTimeout(180);
    const overflow200 = await zPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow200, false, 'Horizontal overflow under 200% text scaling');
    await zCtx.close();
  }
  console.log('PASS [11/11] 200% text scaling verified (zero horizontal overflow)');
} finally {
  await browser.close();
  server.kill();
}
