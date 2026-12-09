# via0

**English** | [日本語](./README.ja.md)

**Transfer files to a smartphone using the light from a computer screen.**

`via0` is a Web application that transfers files to a smartphone using the light from a computer screen. By displaying moving color codes on a computer screen and simply capturing them with the camera of a browser built into a smartphone, any file can be delivered, including photos, PDFs, and audio. While the QR code on a restaurant menu carries only a URL (an address on the web), the color code of via0 carries **the content of the file itself**. When sending, files do not pass through servers on the Internet by even 1 byte. No dedicated app, login, or Wi-Fi reconnection is required.

## Live Site (Demo)

- **Main Site (Japanese UI — PC Sender / How It Works / Development Log)**: https://via0.lolipop-now.app/
  - Even when opening `/` from a smartphone, you can browse articles and previews of the sending screen (switchable to the camera receiving screen `#r` from the top guidance).
- **Smartphone Dedicated Receiving Screen**: https://via0.lolipop-now.app/#r

---

## Features

- **0 B External Communication During Transfer**: During file transfer after the initial load, not a single byte passes through external servers (guaranteed by strict CSP `connect-src 'none'`).
- **No Login, No Cables, No Same Wi-Fi Required**: Files can be sent even if the computer and smartphone are on different networks, or even if the computer is offline.
- **Offline Cache Support (PWA / Service Worker)**: Designed so that once opened in normal mode and added to the home screen, it can be launched offline from the second time onward (*excluding private browsing or when site data is cleared. Coverage of real-device restarts in airplane mode is unverified).
- **High-Speed & Robust Optical Transfer Engine (via0 Gen-5)**:
  - Skew correction and automatic tracking using independent 4-corner finders
  - Restores data from fragments using Fountain codes, even if captured halfway, or if pieces are dropped due to camera shake or lighting reflections
  - Verifies zero corruption upon completion of reception using double SHA-256 for individual files and overall content
  - Pure Rust + WebAssembly (0 external dependencies, Base64-embedded JS `optical-wasm.js` approx. 510 KB / Wasm binary core approx. 382 KB)
- **No Build Required, Zero Obfuscation**: The contents under `site/` consist of transparent static files that can be read directly in a browser as they are.

---

## How to Use

1. Open `via0` in a computer browser and select the files you want to send (supports drag & drop, file selection, and image/screenshot `Ctrl+V` / `⌘+V` pasting. Max 40 MiB / Max 64 files).
2. Scan the black and white QR code in step `02 Open on smartphone` with the smartphone's standard camera, and tap "Start camera to receive" on the receiving screen (`#r`).
3. On the computer side, press "Display when camera is ready", and capture all four white corners with the smartphone camera (when in wide mode, orienting the smartphone horizontally will make it arrive faster. You can switch between "Wide / Square" or enter "Fullscreen" display from the top bar while streaming as needed).
4. Once reception reaches 100% and double SHA-256 verification is complete, you can save the files directly from within the device.

---

## Real-Device Benchmarks (Actual Measurements in Dec 2026)

Uncompressed actual measurements using a 31.5-inch 4K 60Hz non-glare IPS monitor × hand-held smartphone standard browsers (`1 KB/s = 1,024 B/s`, effective value from 4-corner lock to completion of restoration). **SHA-256 matches confirmed for all 131 completed runs across 2 models**.

| Receiving Device / Conditions | Mode / Size | Completed Runs | Median | Max (Shortest Time) | SHA-256 Match |
| --- | --- | ---: | ---: | ---: | --- |
| iPhone 16e (iOS 18.7 Safari / 60fps NV12) | Wide · 3.0 MB | 19 | **749 KB/s** (approx. 6.1 Mbps) | **1,090 KB/s** (2.69 s / approx. 8.9 Mbps) | 19 / 19 |
| iPhone 16e (iOS 18.7 Safari / 60fps NV12) | Wide · 1.0 MB | 29 | **706 KB/s** | **941 KB/s** (1.04 s) | 29 / 29 |
| iPhone 16e (iOS 18.7 Safari / 60fps NV12) | Square · 1.0 MB | 52 | **398 KB/s** | **499 KB/s** (1.96 s) | 52 / 52 |
| iPhone 16e (iOS 18.7 Safari / 60fps NV12) | Square · 3.0 MB | 9 | **383 KB/s** | **481 KB/s** (6.09 s) | 9 / 9 |
| Redmi Note 11 (Android Chrome / 30fps I420) | Square · 1.0 MB | 5 | **70 KB/s** | **110 KB/s** (8.91 s) | 5 / 5 |

* In addition to the above table, including 0.1 MB / 0.3 MB wide (9 runs total) and small square sizes (8 runs total) on iPhone 16e, all matched for a total of 126 runs on iPhone 16e + 5 runs on Android = 131 runs total.

**Unverified Environments (Future Challenges)**:
- Actual measurements on glossy (glare) LCDs (MacBook, etc.)
- Wide mode actual measurements on Android devices supporting 60fps recording
- Real-device completion over 3 MB (up to the 40 MiB limit), simultaneous reception on multiple devices, and real-device coverage of restarts in airplane mode

---

## Minimal SDK Integration Example

The transfer and reception core operates independently with just two files: `site/sdk/optical-wasm.js` and `site/sdk/opticallink.js` (0 external dependencies, MIT License).

```html
<script src="./sdk/optical-wasm.js"></script>
<script src="./sdk/opticallink.js"></script>
<script>
  // 1. Sender: Convert Uint8Array to 60fps color code frames and render to Canvas
  const payload = new TextEncoder().encode('hello via0 optical transfer');
  const encoder = new OpticalLink.BinaryEncoder(payload, {
    mode: 'turbo',   // 'turbo' (1632x1080 wide) or 'standard' (824x824 square)
    displayFps: 60,
  });

  const canvas = document.querySelector('canvas');
  canvas.width = encoder.width;
  canvas.height = encoder.height;
  const ctx = canvas.getContext('2d');

  function render() {
    ctx.putImageData(encoder.nextFrame(), 0, 0);
    requestAnimationFrame(render);
  }
  render();
  // On finish: encoder.close();

  // 2. Receiver: Pass Y (luminance) + UV (chrominance) planes of the camera every frame
  const decoder = new OpticalLink.BinaryDecoder(ev => {
    if (ev.type === 'final') {
      console.log('Reception complete:', ev.bytes.length, 'bytes');
      decoder.close();
    }
  });
  // Example: Input NV12 (Y plane + interleaved UV plane)
  // decoder.pushLuma({ data: yPlane, width, height, uv: uvPlane, uvStride: width }, performance.now() * 1000);
</script>
```

For packing multiple files, double SHA-256 verification, and filename sanitization, refer to `site/sdk/bundle.js` (`packBundle` / `unpackBundle`). For the browser camera Worker implementation, see `site/sdk/camera-worker.js`.

---

## Running Locally

If Node.js (v18+) is installed, basic features and SDK tests run without installing external packages (only comprehensive browser auditing uses Playwright).

```bash
# Start local HTTP server (http://127.0.0.1:4173/)
npm run dev

# Start LAN HTTPS server for real smartphone device testing (automatically generates self-signed certificates)
npm run dev:lan

# Regenerate site/index.html from template (src/index.template.html)
npm run diagrams

# Regenerate favicon and PWA icons (site/assets/icon-*.png)
npm run icons

# Regenerate preview images for the 5 comparison methods (site/assets/compare-*.png)
npm run previews

# Run SDK unit tests
npm run test:sdk

# Run comprehensive browser audit (CSP / contrast / virtual camera E2E / responsive)
npm run audit
```

When publishing to static hosting (Lolipop! Deploy Now, Cloudflare Pages, GitHub Pages, etc.), deploy the `site/` directory as it is. HTTPS is required for camera API (`getUserMedia`) and Service Worker operations.

---

## Directory Structure

```text
via0/
├── site/                    # Static site core ready for direct deployment
│   ├── index.html           # Generated top page & receiving screen (#r)
│   ├── sw.js                # Service Worker for offline caching
│   ├── manifest.webmanifest
│   ├── app/                 # UI logic (sending, receiving, background rendering, cache management)
│   ├── sdk/                 # via0 Gen-5 optical transfer core (WASM + SDK + Bundle + Worker)
│   ├── styles/              # Design tokens & layout CSS
│   └── assets/              # Font subsets, comparison method preview images, icons, OGP
├── src/
│   └── index.template.html  # Template source for index.html
├── scripts/                 # Scripts for local server, diagrams/icons/comparison image generation
└── tests/                   # SDK unit tests & comprehensive browser audit tests
```

---

## Related Repository

- **[uncanon](https://github.com/shirakawaritsu/uncanon)**: A verification skill for AI to avoid settling on textbook-safe ideas by presenting problems with clues hidden, having another AI refute them, shifting perspectives when stuck, and verifying through actual measurements (MIT License)

---

## License

[MIT License](./LICENSE) — Copyright (c) 2026 Ritsu Shirakawa (shirakawaritsu)
