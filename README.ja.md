# via0

[English](./README.md) | **日本語**

**パソコンの画面の光で、スマートフォンへファイルを送る。**

[![PC画面の光で、スマートフォンへファイルを送る。画面のカラーコードをスマホのカメラで受け取る図](./site/assets/og-image.png)](https://via0.lolipop-now.app/)

via0 はPC画面に映した動くカラーコードで、写真、PDF、音声などの中身をスマートフォンへ直接送るWebアプリです。最初の白黒QRは受信ページを開くために使います。

**iPhone 16eで3 MBを約3秒**で受け取れます（908 KiB/s。MacBook Airから大きく映した15回の中央値）。ほかの条件の結果は[実機ベンチマーク](#実機ベンチマーク2026年12月実測)にあります。

## 公開サイト（デモ）

- **本体サイト（PC 送信・仕組み・開発記録）**：https://via0.lolipop-now.app/
  - スマートフォンから `/` を開いた場合も、記事と送信画面のプレビューを閲覧できます（上部の案内からカメラ受信画面 `#r` へ切り替え可能）。
- **スマートフォン受信専用画面**：https://via0.lolipop-now.app/#r

---

## 特長

- **ファイルのアップロード 0 B**。送るファイルとカメラ映像は端末内で処理します。初回は両端末でページとプログラムの読み込みが必要です。ファイル選択後やカメラ起動時にも追加のプログラム取得や更新があります。
- **専用アプリ・ログイン・同じWi-Fiは不要**。ブラウザのキャッシュが準備され、保持されていればオフラインでの起動も可能です。機内モードでの再起動は実機での確認が十分ではありません。
- **Gen-5 光学転送エンジン**。四隅の追跡と噴水符号で読み落としに対応します。Webアプリは保存前にファイル別と全体のSHA-256を照合します。コードは暗号化されません。周囲から撮影される場所では使用を避け、知らない相手から届いたファイルは開かないでください。
- **ビルド済みの静的サイトとソースコード**。[Rustソース](./src/opticallink/lib.rs)と[ビルドスクリプト](./scripts/build-wasm.mjs)を同梱しています。Wasm本体は約381 KiB、Base64で埋め込んだJSは約508 KiBです。

---

## 使い方

1. PCでファイルを選ぶか、ドロップや画像の貼り付けで追加します。最大64ファイル、ファイル名と照合情報を含む合計40 MiBまでです。
2. 「02 スマホで開く」の白黒QRをスマホの標準カメラで読み取り、受信ページで「カメラを起動して受け取る」を押します。
3. PCで「カメラを起動できたら映す」を押し、コードの四隅が入る範囲で、なるべく大きくスマホに映します。ワイドでは横持ちがおすすめです。所要時間の目安はiPhone 16eが基準です。
4. 受信が 100% になり二重 SHA-256 照合が完了すると、端末内からそのまま保存できます。

---

## 実機ベンチマーク（2026年12月実測）

### 31.5インチのモニター → iPhone 16e・Redmi Note 11

開発用Gen-5計測ページで、31.5型4K 60Hz非光沢IPSモニターから受信しました。受信完了通知131件のうち、通常ファイル114件（iPhone 109件、Redmi 5件）を集計し、イラスト専用転送17件を除きました。全試行の成功率や各回のSHA-256照合結果は当時のログから確認できません。

| 受信端末・条件 | モード・サイズ | 完走回数 | 中央値 | 最大（最短時間） |
| --- | --- | ---: | ---: | ---: |
| iPhone 16e（iOS 26 Safari / 60fps NV12） | ワイド · 3.0 MB | 19 回 | **749 KiB/s**（約 6.1 Mbps） | **1,090 KiB/s**（2.69 秒 / 約 8.9 Mbps） |
| iPhone 16e（iOS 26 Safari / 60fps NV12） | ワイド · 1.0 MB | 29 回 | **706 KiB/s** | **941 KiB/s**（1.04 秒） |
| iPhone 16e（iOS 26 Safari / 60fps NV12） | 正方形 · 1.0 MB | 52 回 | **398 KiB/s** | **499 KiB/s**（1.96 秒） |
| iPhone 16e（iOS 26 Safari / 60fps NV12） | 正方形 · 3.0 MB | 9 回 | **383 KiB/s** | **481 KiB/s**（6.09 秒） |
| Redmi Note 11（Android Chrome / 30fps I420） | 正方形 · 1.0 MB | 4 回 | **78 KiB/s** | **110 KiB/s**（8.91 秒） |
| Redmi Note 11（同上） | ワイド · 1.0 MB | 1 回 | — | 38 KiB/s（25.65 秒、単発） |

1 MB＝1,000,000バイト、速度の1 KiB＝1,024バイト。復元データ量（ヘッダー込み）をセッション認識から復元までの秒数で割りました。位置合わせと照合・保存の時間は含みません。iPhone 16eのワイド1 MBで横向きと判定した19件はすべて2秒以内（中央値797 KiB/s）。縦向き10件は中央値573 KiB/sでした。向きは受信時のコードの角度から判定しました。Redmiの5件は720p・露光時間7.5 msでの記録です。正方形の4回はどれも色を読み取れず、明るさだけで復元しました。

### MacBook Air → iPhone 16e

上の表とは別に、MacBook Air（M2・2022年）の光沢のある内蔵画面（60Hz・Chrome 159）から、iPhone 16e（Safari 26.5）で受信しました。記録したワイド3.0 MBの転送は32回で、すべて復元とSHA-256照合に成功しています。スマホはすべて横持ちです。距離と角度は手で変えたため、小さく映した回や斜めから映した回も含みます。

| カメラに映ったコードの大きさ | 回数 | 中央値 | 範囲 |
| --- | ---: | ---: | ---: |
| 70%以上 | 6 回 | **836 KiB/s**（3.5 秒） | 500〜865 KiB/s |
| 60〜70% | 14 回 | **613 KiB/s**（4.8 秒） | 302〜855 KiB/s |
| 60%未満 | 12 回 | **430 KiB/s**（6.8 秒） | 208〜691 KiB/s |
| 全体 | 32 回 | **611 KiB/s**（4.8 秒） | 208〜865 KiB/s |

大きさは、四隅の目印の間で測ったコードの長辺を、カメラ映像の長辺で割った値です。**四隅が切れない範囲で大きく映すほど、速く届く傾向がはっきり出ました。** 条件の順番は無作為ではなく、小さく映した回ほど斜めが多いため、大きさと角度の影響は分けきれていません。同じくらいの大きさでも、回ごとに速さの差があります。速度はファイル本体のバイト数で計算しているので、上の表とは合算しないでください。自分の環境で記録する方法は[ローカル実機計測の手順](./MEASUREMENTS.md)にあります。

同じ環境で、毎回カメラいっぱい（75〜96%）に映して測り直した28回も、すべてSHA-256照合に成功しました。

| カメラの設定 | 回数 | 中央値 | 範囲 |
| --- | ---: | ---: | ---: |
| 1920×1440・60fps | 15 回 | **908 KiB/s**（3.2 秒） | 472〜994 KiB/s |
| 1920×1080・60fps | 13 回 | **853 KiB/s**（3.4 秒） | 431〜923 KiB/s |

2つの設定の差は回ごとのばらつきより小さいため、1920×1440のほうが速いとは言えません。受信ページは1920×1440・60fpsを先に試し、使えなければ自動で切り替えるので、ふだん設定を選ぶ必要はありません。大きく映しても431〜536 KiB/sに落ちた回が4回あり、原因は分かっていません。このiPhoneのSafariでは、4Kなどの大きい設定は30fpsになりました。4Kでの受信は、42秒で48%まで進んだところで中断しています。

**未検証の環境（今後の課題）**：
- 上のMacBook Air以外の光沢画面、映り込みが強い場所での実測
- 60fps 撮影対応 Android 端末でのワイド実測
- 3 MB 超（〜上限 40 MiB）での実機完走、複数台同時受信、機内モード再起動の実機網羅

### これから試すこと

iPhone 16eで大きく映しても、1コマの模様の6割ほどしか読めていません。残りの4割も読めれば、ファイルの大きさに関係なく速くなるはずです。Safariでは変えられないカメラの設定を使うため、iPhoneアプリを作って次の3つを試す予定です。

1. **光を取り込む時間を短く固定する**：1枚に前後の模様が混ざりにくくなる見込みです。短くしすぎると暗くて読めなくなるかもしれません。
2. **4Kを1秒に60枚で撮る**：模様が細かく写るぶん、読み落としが減る見込みです。
3. **1秒に120枚で撮る**：画面の1コマに2枚撮れるので、片方に前後の模様が混ざっても、もう片方で読めるかもしれません。

どれもまだ試していません。ブラウザ版の改善も続けます。

---

## SDK の最小組み込み例

送受信コアは `site/sdk/optical-wasm.js` と `site/sdk/opticallink.js` の 2 ファイルだけで独立動作します（外部依存 0・MIT License）。

```html
<canvas></canvas>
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

  // 画面の速さにかかわらず、毎秒60コマを目安に進める
  let next = 0;
  function render(now) {
    requestAnimationFrame(render);
    if (now < next - 4) return;
    next = Math.max(next + 1000 / 60, now);
    ctx.putImageData(encoder.nextFrame(), 0, 0);
  }
  requestAnimationFrame(render);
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

## Rustからの再ビルドと計測

配布済みの `site/` はそのまま使えます。Rustソースの変更時は、リポジトリ直下で以下を実行してください。検証環境はWindows x64、rustc 1.99.1、Node.js 24です。外部クレートは不要です。コンパイラやホストが違うとバイト列が変わることがあります。

```sh
rustup target add wasm32-unknown-unknown
npm run test:rust
npm run check:wasm
# Rustを変更したときだけ再生成します
npm run build:wasm
npm run test:sdk
```

`check:wasm` は配布版を上書きせず、再コンパイル結果を照合します。`build:wasm` は配布用JSを更新します。アプリでファイルを送る場合はSDKに渡す前に `measureBundle(entries)` でメタデータ込みのサイズを確認できます。

[ローカル実機計測の手順](./MEASUREMENTS.md)も参照してください。実験用の映像、実機ログ、シミュレータはこの配布物には含めていません。

## ローカルで動かす

基本機能とSDKテストはNode.js 22以降で外部パッケージなしで動きます。ブラウザ監査と計測テストにはPlaywrightとChromiumが必要です。既存のインストールは `PLAYWRIGHT_MODULE` と `CHROMIUM_EXECUTABLE` で指定できます。

比較画像の再生成にもPlaywrightとChromiumを使います。未導入の場合は、リポジトリ直下で次のコマンドを実行します。通常のサイト利用には不要です。

```bash
npm install --no-save --package-lock=false playwright
npx playwright install chromium
```


```bash
# ローカル HTTP サーバーを起動 (http://127.0.0.1:4173/)
npm run dev

# スマホ実機テスト用の LAN HTTPS サーバーを起動（自己署名証明書を自動生成）
npm run dev:lan

# 実機計測用のサーバーを起動（手順は MEASUREMENTS.md）
npm run dev:measure

# テンプレート（src/index.template.html）から site/index.html を再生成
npm run diagrams

# ファビコン・PWA アイコン（site/assets/icon-*.png）を再生成
npm run icons

# 比較表の 5 方式プレビュー画像（site/assets/compare-*.png, compare-via0.webp）を再生成
npm run previews

# SDK 単体テストを実行
npm run test:sdk

# ブラウザ総合監査（CSP / コントラスト / 仮想カメラ E2E / レスポンシブ）を実行
npm run audit
npm run test:measure
npm run check:site
```

静的ホスティング（ロリポップ！デプロイナウ、Cloudflare Pages、GitHub Pages など）へ公開する場合は、`site/` ディレクトリをそのままデプロイしてください。カメラ API（`getUserMedia`）と Service Worker の動作には HTTPS が必要です。

---

## ディレクトリ構成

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
│   ├── opticallink/         # Rust optical codec and unit tests
│   └── index.template.html  # index.html のテンプレートソース
├── MEASUREMENTS.md          # 実機計測の手順と集計条件
├── scripts/                 # ローカルサーバー・計測・Wasmビルド・図版/アイコン/比較画像生成スクリプト
└── tests/                   # SDK 単体テスト・ブラウザ総合監査テスト
```

---

## 関連リポジトリ

- **[uncanon](https://github.com/shirakawaritsu/uncanon)**：AI が教科書どおりの無難な案に流れないよう、手がかりを伏せて問題を出し、別の AI に反論させ、行き詰まったら視点を変えさせて、実測で確かめる検証スキル（MIT License）

---

## 公開前の確認

公開するのは、内容を確認した `site/` のみです。`npm run check:site` で配布ファイル一覧とWasm内のパスを検査します。Gitへ追加する前に差分を確認し、実機のログ、証明書、送受信したファイル、個人情報を含むスクリーンショットは共有しないでください。

## ライセンス

[MIT License](./LICENSE) — Copyright (c) 2026 白川 律 (shirakawaritsu)

同梱フォントはSIL Open Font License 1.1です。[DotGothic16](./site/assets/fonts/dotgothic16-OFL.txt) · [Geist](./site/assets/fonts/geist-OFL.txt) · [Geist Mono](./site/assets/fonts/geistmono-OFL.txt)
