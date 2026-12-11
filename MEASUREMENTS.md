# Local device measurements / ローカル実機計測

## 使い方

1. 信頼できるテスト用ネットワークと公開しても問題のないサンプルを用意します。カメラ映像やファイルの中身をサーバーへ送らずに、両端末で別々に記録します。
2. Node.js と OpenSSL が使えるPCで `npm run dev:measure` を実行します。PCで `http://127.0.0.1:4174/__lan` を開き、1 MB（1,000,000バイト）または3 MBのテストファイルを選びます。スマホからはPCのLANアドレスのHTTPSポート8444に接続します。テスト用証明書と接続先を確認してください。
3. PCの送信画面でファイルを選びます。スマホでQRを読み、両画面に「計測ログを保存」があることを確認します。スマホのカメラを起動してからPCで表示を開始します。受信結果を確認したら送信を止めます。
4. ページを閉じたり更新したりする前に、各端末の「計測ログを保存」でJSONを保存します。途中でやめた場合も記録を残してください。ログはタブのメモリ上にあり、自動送信や自動保存はありません。
5. 両ファイルを同じPCへ移し、下のコマンドに渡します。機種・ブラウザ・モニター・撮影条件ごとに分けて集計してください。ハッシュから既知のファイルと照合できるため、ログは公開しないでください。終了時はサーバーを停止します。

```sh
node scripts/summarize-measurements.mjs sender.json receiver.json
```

## How to run

Use test data on a trusted LAN. With Node.js and OpenSSL available, run `npm run dev:measure` and open `http://127.0.0.1:4174/__lan`. Verify the local HTTPS receiver address and test certificate (port 8444). Download a decimal 1 MB or 3 MB sample. Open the sender, select the sample, scan the QR on the phone, start its camera and then start the PC display. Stop sending after reception. Save a JSON file from each tab with 「計測ログを保存」 before refreshing or closing it. Move both exports to the same computer and run the command above. Keep hashes private. Group experiments by device and setup before running the summary. Stop the local server after testing.

## Interpretation / 集計条件

- The optional development server adds the meter in memory. Normal builds and the deployed `site/` contain no recorder. The two clocks are independent. Do not subtract timestamps across devices.
- `startedAt` marks the sender start or receiver camera request. `firstLockAt` is the first observed progress update with corners and at least 14 inliers. This may follow session detection or be absent. `orientation` describes the browser viewport, which can differ from physical orientation.
- `sessionAt`, `restoredAt` and `verifiedAt` distinguish session detection, reconstruction and successful bundle plus per-file verification. A session that never reaches verification contributes no speed sample. Exporting an active session does not mark it as failed.
- Match both exports on session, Wasm SHA-256, bundle digest, file hashes and total bytes. Deduplicate identical record IDs. Exclude ambiguous, partial or conflicting matches. Speed uses original file bytes divided by 1,024 and by seconds between session detection and reconstruction. The historical benchmark counted the legacy envelope as well. Do not pool those datasets.
- `npm run test:measure` uses a virtual camera. It checks local export, matching, duplicate handling and exclusion of incomplete data. It cannot establish physical device performance.

過去の実測は旧計測ページの復元バイト数（ヘッダー込み）が基準です。新しい集計は両側の照合結果を突き合わせた上で、ファイル本体のバイト数をセッション認識から復元までの秒数で割ります。画面の縦横はブラウザの表示領域を基準に記録します。端末間の時刻差や初回ロックを転送時間に含めません。旧記録とは分けて扱ってください。
