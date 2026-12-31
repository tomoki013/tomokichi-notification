# セルフホスト

## Cloudflare に配置する

1. Node.js 26.15.1（`.node-version`）と pnpm 11 で `pnpm install --frozen-lockfile` を実行する。Cloudflare の対象アカウントで `pnpm exec cf auth login` を行う。自動処理では対象アカウントとリソースに絞った API トークンを `CLOUDFLARE_API_TOKEN` に設定する。
2. `pnpm exec cf d1 create --name notification-hub` と `pnpm exec cf queues create --queue-name notification-hub-jobs` で専用リソースを作成する。リソース名は任意で変更できる。
3. 運用値を環境変数で渡す（`cloudflare.config.ts` は編集しない）。ステージングと本番にはそれぞれ別の値、D1、Queue、Bot を使う。たとえば `.env.production`（無視対象）に次を書き、以降のコマンドの前に `set -a; . ./.env.production; set +a` で読み込む。公開 URL は workers.dev またはカスタムドメインを選ぶ。

   ```sh
   NOTIFICATION_WORKER_NAME=notification-hub
   NOTIFICATION_D1_NAME=notification-hub
   NOTIFICATION_D1_ID=<cf d1 create が返した ID>
   NOTIFICATION_QUEUE=notification-hub-jobs
   NOTIFICATION_HOST=notify.example.com   # カスタムドメインを使うときだけ
   ```

   `NOTIFICATION_HOST` を設定しても workers.dev の URL は残る。Telegram の Webhook は、通知基盤が 1 分以内に新しいホストへ登録し直す。送信元をすべて新しいホストに移してから、`NOTIFICATION_WORKERS_DEV=false` を設定して閉じる。

   監視に使うなら `NOTIFICATION_METRICS_DATASET=<Analytics Engine の名前>` も書く。5 分ごとに、最古の遅れ（秒）・待ちの件数・24 時間以内にあきらめた件数だけを記録する。宛先と本文は記録しない。

4. `pnpm admin --remote migrate` を実行し、`pnpm exec cf deploy` で Worker を配置する。Worker の HTTPS オリジンを控える。
5. `pnpm admin --remote status https://your-worker.example.com` で D1 と HTTP を確認する。

## Telegram を接続する

1. Telegram の公式 @BotFather で専用 Bot を作成する。Bot Token と、ランダムな Webhook 用シークレットを手元の安全な環境変数に読み込む。Webhook 用には `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))'` などで発行できる。
2. Bot の個人チャットで最初の Owner が `/start` を送る。Webhook 登録前に `pnpm admin telegram-discover` を実行し、本人の Telegram 数値 ID を確認する。複数の候補がある場合は本人を照合してから登録する。既存 Webhook のある Bot では getUpdates は使えない。
3. 次のコマンドで Owner を登録し、Worker 側に Token と Webhook シークレットを登録する。各 `cf workers secrets update` のプロンプトで値を入力する。

   ```sh
   pnpm admin --remote bootstrap ops-owner telegram 123456789
   pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --worker "$NOTIFICATION_WORKER_NAME" --type secret_text
   pnpm exec cf workers secrets update TELEGRAM_WEBHOOK_SECRET --worker "$NOTIFICATION_WORKER_NAME" --type secret_text
   pnpm admin telegram-setup https://your-worker.example.com
   pnpm admin telegram-check
   ```

4. 本人が Bot の個人チャットで `/menu` を開き、配信先・連携サービス・ルーティングを設定する。最初の配信先は CLI でも登録できる。

   ```sh
   printf '%s\n' '{"label":"運用","provider":"telegram","address":"123456789"}' |
     pnpm admin --remote config-put providers ops -
   ```

5. Telegram の `/test` で配信先を選び、確定する。`/history` で結果を確認する。グループへ配信する場合は Bot を追加し、用途を確認したうえで数値 Chat ID を登録する。

Bot 設定の実機確認では、本人が登録した個人チャットからメニュー、返信入力、取消、配信履歴を確認する。動作確認が終わったら一時的な Token 環境変数を解除する。

## メールで受け取る

[Resend](https://resend.com) で送信元ドメインを検証し、そのドメインに限定した送信専用キーを作る。宛先は配信先ごとに持つ。

```sh
pnpm exec cf workers secrets update EMAIL_API_KEY --worker "$NOTIFICATION_WORKER_NAME" --type secret_text
pnpm exec cf workers secrets update EMAIL_FROM --worker "$NOTIFICATION_WORKER_NAME" --type secret_text   # Notifications <notification@example.com>
printf '%s\n' '{"label":"Sample のメール","provider":"email","address":"sample-ops@example.com"}' |
  pnpm admin --remote config-put providers sample-mail -
```

差出人を増やすには、キーと差出人の両方に同じ接尾辞を付けて登録する。`EMAIL_API_KEY_SHOP` と `EMAIL_FROM_SHOP` を登録すると、配信先の `provider` に `email-shop` を指定できる。

サービスやイベントごとに宛先を分けるには、それぞれの配信先へのルールを作る。通知のタイトルが件名、本文がメール本文になる。カードの表とボタンはメールには出ない。

シークレットの設定方法は [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) を参照。Telegram の仕様は [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook) を参照。
