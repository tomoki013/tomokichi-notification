# Tomokichi Notifications

Cloudflare Workers 上でセルフホストする通知基盤です。サービスのイベントを Telegram へ配信し、Bot のコマンドとボタンで通知、設定、業務操作を管理できます。初期設定と障害復旧は CLI から行えます。

## Quick Start

`mise install` で Node.js と pnpm（`mise.toml`）を用意します。以下はローカル D1、Queue、Mock Provider で動作します。

```sh
pnpm install --frozen-lockfile
sh examples/seed-local.sh
pnpm dev
```

別のターミナルでサンプルサービスからイベントを送信します。

```sh
node --env-file=.env.sample.local examples/publish.ts example-1
pnpm exec cf d1 raw 00000000-0000-4000-8000-000000000000 --local --sql \
  "SELECT destination,status,attempts FROM notification_hub_deliveries ORDER BY created_at DESC LIMIT 5"
```

ポート 8787 を使用中の場合は `pnpm dev --port 18787` で起動し、送信時の `NOTIFICATION_URL` を `http://127.0.0.1:18787` に指定します。

Queue が処理を終えると `inbox` の状態が `sent` になります。同じイベント ID と内容で再実行すると同じ通知 ID が返ります。サンプルのキーは無視対象の `.env.sample.local` に保存されます。

## ドキュメント

- [セルフホスト・Telegram Bot のセットアップ](docs/SELF_HOSTING.md)
- [Bot の管理コマンドと設定例](docs/MANAGEMENT.md)
- [CLI リファレンスと障害復旧](docs/OPERATIONS.md)
- [共有受付との連携、SDK・イベント・Provider・Adapter の拡張](docs/EXTENDING.md)
- [設計](ARCHITECTURE.md)、[コントリビューション](CONTRIBUTING.md)、[セキュリティと脆弱性報告](SECURITY.md)

ライセンスは [MIT](LICENSE) です。
