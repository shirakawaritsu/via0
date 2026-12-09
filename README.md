# via0

**PC画面の光で、スマートフォンへファイルを送る。**  
*Zero-server optical file transfer from a PC screen to a smartphone camera.*

`via0` は、動くカラーコードに URL ではなく**ファイルの中身そのもの**を載せて送る、サーバー不要・外部通信 0 B の静的 Web アプリです。専用アプリもログインも Wi-Fi の繋ぎ直しも不要で、PC 画面に映した光コードをスマートフォンの標準ブラウザのカメラで写すだけで、写真・PDF・音声・任意ファイルが届きます。

## 公開サイト（デモ） / Live Demo

- **本体サイト（PC 送信・仕組み・開発記録）**：https://via0.lolipop-now.app/
  - スマートフォンから `/` を開いた場合も、記事と送信画面のインタラクティブ・プレビューを閲覧できます（上部の案内からカメラ受信画面 `#r` へ切り替え可能）。
- **スマートフォン受信専用画面**：https://via0.lolipop-now.app/#r

---

## 特長 / Highlights

- **転送時の外部通信 0 B**：初回読み込み後のファイル転送では、外部サーバーを 1 バイトも通りません（厳格な CSP `connect-src 'none'` で保証）。
- **ログイン不要・ケーブル不要・同一 Wi-Fi 不要**：PC とスマホが別ネットワークでも、PC がオフラインでも送れます。
- **オフラインキャッシュ対応（PWA / Service Worker）**：通常モードで一度開いてホーム画面に追加しておけば、2 回目以降はオフラインでも起動できる設計です（※プライベートブラウズやサイトデータ削除時を除く。機内モード再起動の実機網羅は未検証）。
- **高速・堅牢な光学転送エンジン（via0 Gen-5）**：
  - 4 隅独立ファインダーによる斜め補正・自動追尾
  - Fountain 符号（噴水符号）により途中から写しても、手ブレや照明反射で抜け落ちても欠片から復元
  - 受信完了時にファイル別と全体の二重 SHA-256 で破損ゼロを検証
  - 純 Rust + WebAssembly（外部依存 0、Base64 埋め込み JS `optical-wasm.js` 約 510 KB / Wasm バイナリ本体 約 382 KB）
- **ビルド不要・難読化ゼロ**：`site/` 以下はそのままブラウザで読める透明な静的ファイルで構成されています。

---

## 使い方 / How to use

1. PC ブラウザで `via0` を開き、送りたいファイルを選ぶ（ドロップ・ファイル選択・画像/スクショの `Ctrl+V` / `⌘+V` 貼り付け対応。最大 40 MiB / 最大 64 ファイル）。
2. ステップ `02 スマホで開く` の白黒 QR コードをスマートフォンの標準カメラで読み取り、受信画面（`#r`）で「カメラを起動して受け取る」を押す。
3. PC 側で「カメラを起動できたら映す」を押し、スマートフォンのカメラで白い四隅すべてを映す（必要に応じて送信中バーから「ワイド / 正方形」の切替や「全画面」表示ができます）。
4. 受信が 100% になり二重 SHA-256 照合が完了すると、端末内からそのまま保存できます。

---

## 実機ベンチマーク（2026年12月実測） / Real-Device Benchmarks

31.5 インチ 4K 60Hz 非光沢 IPS モニター × 手持ちスマートフォン標準ブラウザでの非圧縮実測です（`1 KB/s = 1,024 B/s`、4 隅ロック〜復元完了までの実効値）。**2 機種合計 131 回の完走すべてで SHA-256 一致**を確認しています。

| 受信端末・条件 | モード・サイズ | 完走回数 | 中央値 | 最大（最短時間） | SHA-256 一致 |
| --- | --- | ---: | ---: | ---: | --- |
| iPhone 16e（iOS 18.7 Safari / 60fps NV12） | ワイド · 3.0 MB | 19 回 | **749 KB/s**（約 6.1 Mbps） | **1,090 KB/s**（2.69 秒 / 約 8.9 Mbps） | 19 / 19 |
| iPhone 16e（iOS 18.7 Safari / 60fps NV12） | ワイド · 1.0 MB | 29 回 | **706 KB/s** | **941 KB/s**（1.04 秒） | 29 / 29 |
| iPhone 16e（iOS 18.7 Safari / 60fps NV12） | 正方形 · 1.0 MB | 52 回 | **398 KB/s** | **499 KB/s**（1.96 秒） | 52 / 52 |
| iPhone 16e（iOS 18.7 Safari / 60fps NV12） | 正方形 · 3.0 MB | 9 回 | **383 KB/s** | **481 KB/s**（6.09 秒） | 9 / 9 |
| Redmi Note 11（Android Chrome / 30fps I420） | 正方形 · 1.0 MB | 5 回 | **70 KB/s** | **110 KB/s**（8.91 秒） | 5 / 5 |

※ 上表のほか iPhone 16e での 0.1 MB / 0.3 MB ワイド（計 9 回）および正方形小サイズ（計 8 回）を含め、iPhone 16e 合計 126 回・Android 5 回＝計 131 回で全回一致。

**未検証の環境（今後の課題）**：
- 光沢（グレア）液晶（MacBook 等）での実測
- 60fps 撮影対応 Android 端末でのワイド実測
- 3 MB 超（〜上限 40 MiB）での実機完走、複数台同時受信、機内モード再起動の実機網羅

---

## SDK の最小組み込み例 / Minimal SDK Usage

送受信コアは `site/sdk/optical-wasm.js` と `site/sdk/opticallink.js` の 2 ファイルだけで独立動作します（外部依存 0・MIT License）。

```html
<script src="./sdk/optical-wasm.js"></script>
<script src="./sdk/opticallink.js"></script>
<script>
  // 1. 送信側：Uint8Array を 60fps カラーコードフレームへ変換して Canvas へ描画
  const payload = new TextEncoder().encode('hello via0 optical transfer');
  const encoder = new OpticalLink.BinaryEncoder(payload, {
    mode: 'turbo',   // 'turbo' (1632x1080 ワイド) または 'standard' (824x824 正方形)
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
  // 終了時: encoder.close();

  // 2. 受信側：カメラの Y（輝度）＋ UV（色差）平面を毎フレーム渡す
  const decoder = new OpticalLink.BinaryDecoder(ev => {
    if (ev.type === 'final') {
      console.log('受信完了:', ev.bytes.length, 'bytes');
      decoder.close();
    }
  });
  // 例: NV12（Y 平面 + インターリーブ UV 平面）投入
  // decoder.pushLuma({ data: yPlane, width, height, uv: uvPlane, uvStride: width }, performance.now() * 1000);
</script>
```

複数ファイルのパック・二重 SHA-256 照合・ファイル名サニタイズを使う場合は `site/sdk/bundle.js`（`packBundle` / `unpackBundle`）、ブラウザのカメラ Worker 実装は `site/sdk/camera-worker.js` を参照してください。

---

## ローカルで動かす / Local Development

Node.js（v18+）があれば外部パッケージのインストール不要で基本機能と SDK テストが動きます（ブラウザ総合監査のみ Playwright を使用）。

```bash
# ローカル HTTP サーバーを起動 (http://127.0.0.1:4173/)
npm run dev

# スマホ実機テスト用の LAN HTTPS サーバーを起動（自己署名証明書を自動生成）
npm run dev:lan

# テンプレート（src/index.template.html）から site/index.html を再生成
npm run diagrams

# 比較表の 5 方式プレビュー画像（site/assets/compare-*.png）を再生成
npm run previews

# SDK 単体テストを実行
npm run test:sdk

# ブラウザ総合監査（CSP / コントラスト / 仮想カメラ E2E / レスポンシブ）を実行
npm run audit
```

静的ホスティング（ロリポップ！デプロイナウ、Cloudflare Pages、GitHub Pages など）へ公開する場合は、`site/` ディレクトリをそのままデプロイしてください。カメラ API（`getUserMedia`）と Service Worker の動作には HTTPS が必要です。

---

## ディレクトリ構成 / Structure

```text
via0/
├── site/                    # そのまま公開できる静的サイト本体
│   ├── index.html           # 生成済みトップページ＆受信画面 (#r)
│   ├── sw.js                # オフラインキャッシュ用 Service Worker
│   ├── manifest.webmanifest
│   ├── app/                 # 画面ロジック（送信・受信・背景描画・キャッシュ管理）
│   ├── sdk/                 # via0 Gen-5 光学転送コア (WASM + SDK + Bundle + Worker)
│   ├── styles/              # デザイントークン & レイアウト CSS
│   └── assets/              # フォントサブセット・比較方式プレビュー画像・アイコン・OGP
├── src/
│   └── index.template.html  # index.html のテンプレートソース
├── scripts/                 # ローカルサーバー・図版/比較画像生成スクリプト
└── tests/                   # SDK 単体テスト・ブラウザ総合監査テスト
```

---

## 関連リポジトリ / Related

- **uncanon**（https://github.com/shirakawaritsu/uncanon ）：via0 Gen-5 のボトルネック突破のために開発中に自作・投入した、AI の平均解を破るための検証スキル（MIT License）

---

## ライセンス / License

[MIT License](./LICENSE) — Copyright (c) 2026 白川 律 (shirakawaritsu)
