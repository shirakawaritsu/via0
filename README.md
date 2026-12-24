# via0

**English** | [日本語](./README.ja.md)

**Transfer files to a smartphone using the light from a computer screen.**

[![via0 preview: a moving color code on a computer screen is received by a phone camera](./site/assets/og-image.png)](https://via0.lolipop-now.app/)

via0 sends files from a computer screen to a phone camera. A QR code opens the receiver page. The moving color tiles carry the file itself.

**An iPhone 16e receives 3 MB in about 3 seconds** (908 KiB/s, the median of 15 runs from a MacBook Air with the code filling the camera view). See [the benchmarks](#real-device-benchmarks-actual-measurements-in-dec-2026) for other setups.

## Live Site (Demo)

- **Main Site (Japanese UI — PC Sender / How It Works / Development Log)**: https://via0.lolipop-now.app/
  - Even when opening `/` from a smartphone, you can browse articles and previews of the sending screen (switchable to the camera receiving screen `#r` from the top guidance).
- **Smartphone Dedicated Receiving Screen**: https://via0.lolipop-now.app/#r

---

## Features

- **0 B of file uploads.** Files and camera frames stay on the devices. Both devices initially load the site and its programs. Selecting a file or starting the camera may trigger additional script requests or updates.
- **No login, dedicated app or shared Wi-Fi required.** Offline startup depends on a complete, retained browser cache. Airplane-mode restarts have limited device coverage.
- **Gen-5 optical transfer.** Four-corner tracking and fountain coding handle missed frames. The web app checks SHA-256 for the bundle and each file before saving. The display is unencrypted. Anyone who can film it may receive the file. Avoid sensitive content and untrusted downloads.
- **Static site and source code.** The [Rust codec](./src/opticallink/lib.rs) and [build script](./scripts/build-wasm.mjs) are included. The binary is about 381 KiB, or 508 KiB in its Base64 JavaScript wrapper.

---

## How to Use

1. Select or drop files, or paste an image. The limit is 64 files and 40 MiB including filenames, metadata and digests.
2. Scan the QR in step 02 and tap 「カメラを起動して受け取る」 on the phone to start the camera.
3. On the PC, click 「カメラを起動できたら映す」 to display the code. Fill the camera view with the code while keeping all four corners of the code in view. Try landscape for wide mode. Time estimates use iPhone 16e as a reference.
4. Once reception reaches 100% and double SHA-256 verification is complete, you can save the files directly from within the device.

---

## Real-Device Benchmarks (Actual Measurements in Dec 2026)

### 31.5-inch monitor → iPhone 16e and Redmi Note 11

The Gen-5 development harness used a 31.5-inch 4K 60 Hz matte IPS display. Of 131 final events, 114 were ordinary file transfers (109 iPhone, 5 Redmi). We excluded 17 transfers using a separate illustration codec. These logs cannot establish an overall success rate or SHA-256 verification for each run.

| Receiving Device / Conditions | Mode / Size | Completed Runs | Median | Max (Shortest Time) |
| --- | --- | ---: | ---: | ---: |
| iPhone 16e (iOS 26 Safari / 60fps NV12) | Wide · 3.0 MB | 19 | **749 KiB/s** (approx. 6.1 Mbps) | **1,090 KiB/s** (2.69 s / approx. 8.9 Mbps) |
| iPhone 16e (iOS 26 Safari / 60fps NV12) | Wide · 1.0 MB | 29 | **706 KiB/s** | **941 KiB/s** (1.04 s) |
| iPhone 16e (iOS 26 Safari / 60fps NV12) | Square · 1.0 MB | 52 | **398 KiB/s** | **499 KiB/s** (1.96 s) |
| iPhone 16e (iOS 26 Safari / 60fps NV12) | Square · 3.0 MB | 9 | **383 KiB/s** | **481 KiB/s** (6.09 s) |
| Redmi Note 11 (Android Chrome / 30fps I420) | Square · 1.0 MB | 4 | **78 KiB/s** | **110 KiB/s** (8.91 s) |
| Redmi Note 11 (same setup) | Wide · 1.0 MB | 1 | — | 38 KiB/s (25.65 s, single observation) |

1 MB = 1,000,000 bytes. Rates use 1 KiB = 1,024 bytes and count restored bytes including the header, from session recognition to reconstruction. Alignment, verification and saving are excluded. Of the 29 wide 1 MB iPhone runs, all 19 classified as landscape finished within two seconds (median 797 KiB/s). The ten portrait runs had a median of 573 KiB/s. Orientation was inferred from code angle. Redmi used 720p and 7.5 ms exposure. None of its four square runs could read color, so they were restored from brightness alone.

### MacBook Air → iPhone 16e

A separate series used the glossy built-in display of a MacBook Air (M2, 2022) at 60 Hz with Chrome 159, and an iPhone 16e with Safari 26.5. All 32 recorded wide 3.0 MB transfers finished and passed the SHA-256 checks. The phone was held sideways throughout. Distance and angle were varied by hand, so the set includes small and tilted views.

| Code size in the camera frame | Runs | Median | Range |
| --- | ---: | ---: | ---: |
| 70% or more | 6 | **836 KiB/s** (3.5 s) | 500–865 KiB/s |
| 60–70% | 14 | **613 KiB/s** (4.8 s) | 302–855 KiB/s |
| Under 60% | 12 | **430 KiB/s** (6.8 s) | 208–691 KiB/s |
| All | 32 | **611 KiB/s** (4.8 s) | 208–865 KiB/s |

Code size is the longer side of the code, between its corner markers, divided by the longer side of the camera frame. **Filling the frame with the code was the clearest way to go faster**, as long as all four corners stay in view. The runs were not randomized, and small codes were tilted more often, so size and angle are not fully separated. Speed also varied at similar sizes. These rates count original file bytes, so do not pool them with the table above. See [local device measurements](./MEASUREMENTS.md) to record your own.

In a second session on the same setup, every run filled the camera view (75–96%). All 28 transfers passed the SHA-256 checks.

| Camera size | Runs | Median | Range |
| --- | ---: | ---: | ---: |
| 1920×1440 at 60 fps | 15 | **908 KiB/s** (3.2 s) | 472–994 KiB/s |
| 1920×1080 at 60 fps | 13 | **853 KiB/s** (3.4 s) | 431–923 KiB/s |

The gap between the two sizes is smaller than the spread between runs, so it does not show that 1920×1440 is faster. The receiver page tries 1920×1440 at 60 fps first and falls back automatically, so there is normally nothing to set. Four runs dropped to 431–536 KiB/s despite a large code, for reasons still unknown. On this iPhone, Safari delivered larger sizes such as 4K at only 30 fps, and a 4K attempt was stopped at 48% after 42 seconds.

**Unverified Environments (Future Challenges)**:
- Glossy screens other than the MacBook Air above, and strong reflections
- Wide mode actual measurements on Android devices supporting 60fps recording
- Real-device completion over 3 MB (up to the 40 MiB limit), simultaneous reception on multiple devices, and real-device coverage of restarts in airplane mode

### What's next

Even with the code filling the view, an iPhone 16e reads only about 60% of the tiles in each frame. Reading the remaining 40% should speed up transfers of any size. The plan is to build an iPhone app, which can control camera settings that Safari does not expose, and try three things:

1. **Lock a short exposure.** Fewer frames should blend two codes. Too short an exposure may be too dark to read.
2. **Capture 4K at 60 fps.** Finer detail should mean fewer missed tiles.
3. **Capture at 120 fps.** With two captures per displayed code, one may stay readable when the other blends two codes.

None of these has been tested yet. Work on the browser version will continue too.

---

## Minimal SDK Integration Example

The transfer and reception core operates independently with just two files: `site/sdk/optical-wasm.js` and `site/sdk/opticallink.js` (0 external dependencies, MIT License).

```html
<canvas></canvas>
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

  // Advance at about 60 frames per second on any display
  let next = 0;
  function render(now) {
    requestAnimationFrame(render);
    if (now < next - 4) return;
    next = Math.max(next + 1000 / 60, now);
    ctx.putImageData(encoder.nextFrame(), 0, 0);
  }
  requestAnimationFrame(render);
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

## Building the Rust codec and measuring transfers

Serve the checked-in `site/` directly, or rebuild from the repository root. Tested with rustc 1.99.1 and Node.js 24 on Windows x64. No external crates are needed. Toolchain and host differences may affect byte-for-byte checks.

```sh
rustup target add wasm32-unknown-unknown
npm run test:rust
npm run check:wasm
# Rebuild only after editing the Rust source
npm run build:wasm
npm run test:sdk
```

`check:wasm` compares a fresh build with the shipped wrapper without modifying it. `build:wasm` replaces the wrapper. Applications can call `measureBundle(entries)` before packing to check the exact size including metadata.

See [local device measurements](./MEASUREMENTS.md). Camera samples, raw logs and the research simulator are outside this distribution.

## Running Locally

Use Node.js 22+ for the local server and dependency-free SDK tests. Browser audits and measurement tests require Playwright and Chromium. Use `PLAYWRIGHT_MODULE` and `CHROMIUM_EXECUTABLE` to point to existing installations.

Regenerating comparison images also uses Playwright and Chromium. To set them up locally, run the following from the repository root. The deployed app needs neither.

```bash
npm install --no-save --package-lock=false playwright
npx playwright install chromium
```


```bash
# Start local HTTP server (http://127.0.0.1:4173/)
npm run dev

# Start LAN HTTPS server for real smartphone device testing (automatically generates self-signed certificates)
npm run dev:lan

# Start the measurement server for real devices (see MEASUREMENTS.md)
npm run dev:measure

# Regenerate site/index.html from template (src/index.template.html)
npm run diagrams

# Regenerate favicon and PWA icons (site/assets/icon-*.png)
npm run icons

# Regenerate preview images for the 5 comparison methods (site/assets/compare-*.png, compare-via0.webp)
npm run previews

# Run SDK unit tests
npm run test:sdk

# Run comprehensive browser audit (CSP / contrast / virtual camera E2E / responsive)
npm run audit
npm run test:measure
npm run check:site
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
│   ├── opticallink/         # Rust optical codec and unit tests
│   └── index.template.html  # Template source for index.html
├── MEASUREMENTS.md          # How to measure on real devices
├── scripts/                 # Scripts for local server, measurements, Wasm build, diagrams/icons/comparison image generation
└── tests/                   # SDK unit tests & comprehensive browser audit tests
```

---

## Related Repository

- **[uncanon](https://github.com/shirakawaritsu/uncanon)**: A verification skill for AI to avoid settling on textbook-safe ideas by presenting problems with clues hidden, having another AI refute them, shifting perspectives when stuck, and verifying through actual measurements (MIT License)

---

## Before publishing

Deploy only the reviewed `site/` directory. Run `npm run check:site` to check the file inventory and embedded Wasm paths. Review the Git diff and keep device logs, certificates, transferred files and personal screenshots out of commits and issues.

## License

[MIT License](./LICENSE) — Copyright (c) 2026 Ritsu Shirakawa (shirakawaritsu)

Bundled fonts use the SIL Open Font License 1.1. [DotGothic16](./site/assets/fonts/dotgothic16-OFL.txt) · [Geist](./site/assets/fonts/geist-OFL.txt) · [Geist Mono](./site/assets/fonts/geistmono-OFL.txt)
