# Discord Bot（任意）

ハブは Discord の Bot を 1 つ持てます。Bot でできることは 3 つです。

| 機能 | 何をするか | 設定 |
| --- | --- | --- |
| 配信先 `discord` | ルーティングされた通知を、チャンネルへ送る。`card` があれば埋め込み、なければテキスト | 配信先（`providers`）の `address` |
| リッチメッセージ | 許可した Publisher が `DiscordMessages.send(payload, key)` で埋め込み（embed）を送る | `DISCORD_CONFIG.publishers` |
| スラッシュコマンド | 署名を確かめ、コマンドをそれを持つ Worker へそのまま中継する | `DISCORD_CONFIG.guilds` |

Bot Token はハブの Worker から出ません。コマンドを受ける Worker は、エントリポイントに `interaction(value)` を用意すれば、ハブが検証済みの内容をバインディング経由で受け取ります（Discord の鍵は不要で、Bot を作り直しても影響しません）。`interaction` がなければ、署名付きのリクエストをそのまま `fetch` に渡します。

## 宛先の書き方

- チャンネル ID（`1554136292181278720`）
- `<ギルド ID>/<チャンネル名>`（`1554135150508511292/問い合わせ通知`）

名前で指定すると、送信のたびに解決します。同名のチャンネルが 1 つだけで、テキストチャンネルであり、`@everyone` から閲覧を外した非公開チャンネルでなければ送りません。名前を変えたり公開にしたりすると、通知は漏れずに止まります。

## DISCORD_CONFIG

```json
{
  "endpoint": "https://<hub>/v1/discord/interactions",
  "guilds": {
    "<guild id>": {
      "nickname": "通知 Bot",
      "commands": [
        { "name": "analytics", "description": "…", "type": 1, "default_member_permissions": "8", "options": [], "route": "ANALYTICS" }
      ]
    }
  },
  "publishers": { "<publisher>": "<guild id>/<channel name>" }
}
```

- `route` は、そのコマンドを受けるサービスバインディングの名前です。`route` 以外はそのまま Discord に登録します。
- `publishers` のキーは、`DiscordMessages` バインディングの props `{ "publisher": "…" }` と一致させます。

## 同期

Cron（毎分）が設定と Token のハッシュを見て、変わったときだけ Discord に反映します。

1. `GET /applications/@me` で Application ID と公開鍵を取得し、`notification_hub_state` に保存する
2. ギルドのコマンドを一括で上書きする（設定にないコマンドは消える）
3. Bot のニックネームを設定する
4. Interactions Endpoint URL を `endpoint` に変える（Discord は署名付き PING で確かめる）

失敗したときは 10 分後に再試行します。

## デプロイ

```bash
NOTIFICATION_DISCORD_CONFIG=path/to/discord.json \
NOTIFICATION_SERVICES='{"ANALYTICS":"my-analytics-worker"}' \
pnpm exec cf deploy
pnpm exec cf workers secrets update DISCORD_BOT_TOKEN --worker "$NOTIFICATION_WORKER_NAME" --type secret_text
```

`pnpm admin --remote migrate` で `0003_state.sql` も適用します。
