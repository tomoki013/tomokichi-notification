# セキュリティ

運営者は `owner`、`admin`、`operator`、`viewer` の順に権限を持つ。Telegram 管理は登録済み個人チャットに限定し、グループは配信先として使える。Owner の初期登録、権限昇格、アカウント連携・失効は Cloudflare 認証済み CLI で管理する。Bot からは Owner と Admin を変更できない。

API キーや Bot Token は運用環境で発行する。Bot Token、Webhook 認証情報、業務操作用の送信キーは Workers Secrets に置く。イベント受付キーは照合用ハッシュを D1 に保存する。強いランダム値を使い、実データ・設定や CLI 出力は公開リポジトリに含めない。通知イベントには配信用に加工済みの情報だけを含める。監査ログに認証情報、イベント本文、対話の入力本文を記録しない。

共有バックエンドには Cloudflare の Service Binding で接続元 ID を付与する。通知 Worker はデプロイ設定の ID とサービス登録を照合する。共有接続を編集できる Cloudflare の権限は、信頼するバックエンドの管理者に付与する。

Telegram Bot API の URL には Token が入るため、送信先 URL を記録する Workers の自動トレースを無効にしている。定型の構造化エラーだけを記録する。 [Workers のトレース属性](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/)

業務操作の URL と接続情報はインフラ管理者が管理する。接続先は専用の認証と冪等性を実装し、サービス側でも操作内容と権限方針を検証する。D1 および Cloudflare の管理権限には最小権限と多要素認証を適用する。

## 脆弱性の報告

対象リポジトリで GitHub で、Security → Report a vulnerability から非公開で報告してください。セルフホスト環境の情報はその環境の管理者に非公開で共有してください。公開 Issue に認証情報、再現に必要な個人情報または内部 URL を記載しないでください。

公開前に現在のファイルと Git 履歴をシークレットスキャナーで検査します。現行の運用設定や DB はデプロイ環境に保持します。
