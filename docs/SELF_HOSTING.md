# セルフホスト

## Cloudflare に配置する

1. Node.js 24 と pnpm 11 で `pnpm install --frozen-lockfile` を実行する。Cloudflare の対象アカウントで `pnpm exec wrangler login` を行う。自動処理では対象アカウントとリソースに絞った API トークンを設定する。
2. `pnpm exec wrangler d1 create notification-hub` と `pnpm exec wrangler queues create notification-hub-jobs` で専用リソースを作成する。リソース名は任意で変更できる。
3. `cp wrangler.jsonc wrangler.local.jsonc` で運用構成を作る。D1 の `database_id` と `database_name`、プロデューサーとコンシューマー両方の Queue 名、Worker 名を実環境の値にする。公開 URL は workers.dev またはカスタムドメインを選ぶ。ステージングと本番にはそれぞれ別のファイル、D1、Queue、Bot を使う。
4. `pnpm admin --remote --config wrangler.local.jsonc migrate` を実行し、`pnpm exec wrangler deploy --config wrangler.local.jsonc` で Worker を配置する。Worker の HTTPS オリジンを控える。
5. `pnpm admin --remote --config wrangler.local.jsonc status https://your-worker.example.com` で D1 と HTTP を確認する。

## Telegram を接続する

1. Telegram の公式 @BotFather で専用 Bot を作成する。Bot Token と、ランダムな Webhook 用シークレットを手元の安全な環境変数に読み込む。Webhook 用には `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))'` などで発行できる。
2. Bot の個人チャットで最初の Owner が `/start` を送る。Webhook 登録前に `pnpm admin telegram-discover` を実行し、本人の Telegram 数値 ID を確認する。複数の候補がある場合は本人を照合してから登録する。既存 Webhook のある Bot では getUpdates は使えない。
3. 次のコマンドで Owner を登録し、Worker 側に Token と Webhook シークレットを登録する。各 secret put のプロンプトで値を入力する。

   ```sh
   pnpm admin --remote --config wrangler.local.jsonc bootstrap ops-owner telegram 123456789
   pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --config wrangler.local.jsonc
   pnpm exec wrangler secret put TELEGRAM_WEBHOOK_SECRET --config wrangler.local.jsonc
   pnpm admin telegram-setup https://your-worker.example.com
   pnpm admin telegram-check
   ```

4. 本人が Bot の個人チャットで `/menu` を開き、配信先・連携サービス・ルーティングを設定する。最初の配信先は CLI でも登録できる。

   ```sh
   printf '%s\n' '{"label":"運用","provider":"telegram","address":"123456789"}' |
     pnpm admin --remote --config wrangler.local.jsonc config-put providers ops -
   ```

5. Telegram の `/test` で配信先を選び、確定する。`/history` で結果を確認する。グループへ配信する場合は Bot を追加し、用途を確認したうえで数値 Chat ID を登録する。

Bot 設定の実機確認では、本人が登録した個人チャットからメニュー、返信入力、取消、配信履歴を確認する。動作確認が終わったら一時的な Token 環境変数を解除する。

シークレットの設定方法は [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) を参照。Telegram の仕様は [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook) を参照。
