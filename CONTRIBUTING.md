# コントリビューション

Node.js と pnpm は `mise.toml` で固定しています（`mise install`）。`pnpm install --frozen-lockfile` の後、`pnpm types`、`pnpm check`、`pnpm test` を実行してください。公開の Issue や Pull Request では再現に架空データを使ってください。脆弱性は [SECURITY.md](SECURITY.md) の手順で報告してください。

Provider や Adapter を変更するときは Mock とローカルの D1 で既存経路を確認します。新しい D1 マイグレーションは連番ファイルを追加し、空の DB と適用済みの DB で検証します。接続先、秘密情報、個人データは運用環境で設定します。
