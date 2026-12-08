# via0

**PC画面の光で、スマートフォンへファイルを送る。**  
*Zero-server optical file transfer from a PC screen to a smartphone camera.*

`via0` は、動くカラーコードにURLではなく**ファイルの中身そのもの**を載せて送る、サーバー不要・外部通信 0 B の静的 Web アプリです。専用アプリもログインも Wi-Fi の繋ぎ直しも不要で、PC画面に映した光コードをスマートフォンのカメラで写すだけで写真・PDF・音声・任意ファイルが届きます。

## 公開サイト（デモ） / Live Demo

- **PC 送信・本体ページ**：https://via0.lolipop-now.app/
- **スマートフォン受信専用画面**：https://via0.lolipop-now.app/#r

---

## 特長 / Highlights

- **転送時の外部通信 0 B**：ファイル本体は外部サーバーを1バイトも通りません（厳格な CSP `connect-src 'none'` で保証）。
- **ログイン不要・ケーブル不要・Wi-Fi 同一ネットワーク不要**：PCとスマホが別ネットワークでも、PCがオフラインでも送れます。
- **オフライン動作対応（PWA / Service Worker）**：一度開けば2回目以降は機内モード・圏外でも受信できます。
- **高速・堅牢な光学転送エンジン（OpticalLink Gen-5）**：
  - 4隅のファインダーによる斜め補正・自動追尾
  - Fountain 符号（噴水符号）により途中から写しても、手ブレで抜け落ちても欠片から復元
  - 受信完了時に SHA-256 で破損ゼロを検証
  - 純 Rust + WebAssembly（外部依存 0、約 506 KB）
- **ビルド不要・難読化ゼロ**：`site/` 以下はそのままブラウザで読める透明な静的ファイルで構成されています。

---

## 使い方 / How to use

1. PCブラウザで `via0` を開き、送りたいファイルを選ぶ（最大 40 MiB / 最大 64 ファイル）。
2. ステップ `02 スマホで開く` の QR コードをスマートフォンで読み取り、受信画面（`#r`）でカメラを起動する。
3. PC側で `カメラを起動できたら映す`（または `Space` キー）を押し、スマートフォンを画面にかざす。
4. 受信が 100% になり SHA-256 照合が完了すると、そのまま保存できます。

---

## ローカルで動かす / Local Development

Node.js（v18+）があれば外部パッケージのインストール不要でそのまま動きます。

```bash
# ローカル HTTP サーバーを起動 (http://127.0.0.1:4173/)
npm run dev

# スマホ実機テスト用の LAN HTTPS サーバーを起動（自己署名証明書を自動生成）
npm run dev:lan

# SDK 単体テストを実行
npm run test:sdk
```

静的ホスティング（ロリポップ！デプロイナウ、Cloudflare Pages、GitHub Pages など）へ公開する場合は、`site/` ディレクトリをそのままデプロイしてください。カメラ API（`getUserMedia`）と Service Worker の動作には HTTPS が必要です。

---

## ディレクトリ構成 / Structure

```text
via0/
├── site/                  # そのまま公開できる静的サイト本体
│   ├── index.html         # 生成済みトップページ＆受信画面 (#r)
│   ├── sw.js              # オフラインキャッシュ用 Service Worker
│   ├── manifest.webmanifest
│   ├── app/               # 画面ロジック（送信・受信・背景描画）
│   ├── sdk/               # OpticalLink Gen-5 光学転送コア (WASM + Worker)
│   ├── styles/            # デザイントークン & レイアウト CSS
│   └── assets/            # フォントサブセット・サンプルファイル・アイコン
├── src/
│   └── index.template.html # index.html のテンプレートソース
├── scripts/               # ローカルサーバー・図版ビルドスクリプト
└── tests/                 # SDK テスト・ブラウザ総合監査テスト
```

---

## 関連リポジトリ / Related

- **uncanon**（https://github.com/shirakawaritsu/uncanon ）：OpticalLink Gen-5 のボトルネック突破のために開発中に自作・投入した、AI の平均解を破るための検証スキル（MIT License）

---

## ライセンス / License

[MIT License](./LICENSE) — Copyright (c) 2026 白川 律 (shirakawaritsu)
