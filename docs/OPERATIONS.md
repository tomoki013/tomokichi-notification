# CLI と障害復旧

`pnpm admin --help` で引数を確認できます。対象は既定でローカル D1 です。セルフホスト先を保守するときは、対象リソースを確認して `NOTIFICATION_D1_ID` に対象 D1 の ID を設定して `pnpm admin --remote <command>` を使います（共有 D1 は `--shared` を付ける）。Telegram の接続コマンドは D1 を使わず、環境変数から Token を読みます。

| コマンド | 用途 |
| --- | --- |
| `migrate`、`status [worker-origin]` | DB マイグレーション、D1 と HTTP の確認 |
| `bootstrap <operator> <provider> <account>` | 最初の Owner を作成して外部アカウントを連携 |
| `operator-put <operator> <role>`、`account-link <operator> <provider> <account>` | 運営者の追加・昇格、確認済みアカウントの連携 |
| `account-revoke <provider> <account>` | 外部アカウントの失効 |
| `config-put <kind> <id> <json-file\|-> [expected-version]`、`config-list <kind>` | 設定の全置換と一覧。バージョン 0 は新規作成、現在のバージョン指定は競合検知 |
| `destination-disable <id>` | 配信先を緊急停止 |
| `service-register <service> <label> <destination> <publisher>` | 共有接続元から受け付けるサービスと初期配信ルールをまとめて作成 |
| `service-key <service>`、`service-key-revoke <service>` | API キーの生成・更新・失効。生成値は標準出力に一度だけ出力 |
| `failures`、`retry <delivery-id>` | 最近の失敗確認と配信の再送 |
| `action-reconcile <job-id> <sent\|failed>` | 外部サービスで確認済みの操作結果を記録 |
| `telegram-discover`、`telegram-setup <worker-origin>`、`telegram-check` | 個人アカウント ID の確認、Webhook とメニューの登録、接続確認 |

## Bot が応答しない

まず `status` で D1 と HTTP、`telegram-check` で Bot と Webhook の状態を調べます。誤った配信先は `destination-disable` で止めます。テンプレートや配信ルールは `config-list templates` と `config-list routing` でバージョンを確認し、保存してある設定を `config-put` で戻します。CLI の出力には運用設定が含まれるため、出力を公開しないでください。

全体停止やスヌーズでは配信待ちを保持します。無効化やアドレス変更のあった配信先への既存予定はキャンセルします。アドレスを変更した場合は、新しい宛先に送ることを確認して元サービスから新しいイベント ID で再発行してください。失敗の理由を解消してから再送すると、新しい試行が元の配信記録と関連付けられます。CLI の再送は次の Cron 起動以降に Queue に入ります。配信成否が不明なときは、実際に届いていないか先に確認します。

Queue に渡せなかった作業は Cron が D1 から回収します。期限切れの作業リースは成否不明として記録します。外部業務操作の成否が不明な場合は、サービス側の冪等キーで処理結果を調べてから `action-reconcile` で反映します。失敗が確認され、再実行が必要な場合は Bot から改めて対象を選択します。

## Token、外部アカウント、データの保守

Token の失効時は BotFather で再発行し、`pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --worker "$NOTIFICATION_WORKER_NAME" --type secret_text` で入れ替えます。Webhook シークレットも更新した場合は `TELEGRAM_WEBHOOK_SECRET` を入れ替え、新しい値で `telegram-setup` と `telegram-check` を行います。移行時に最終 Owner の連携を外すには、先に新 Owner のアカウントを連携します。

対話の保留入力は新しい画面への遷移や取消で消去され、放置されたセッションは期限後に Cron が削除します。通知・監査・バックアップの保持期間は利用環境のデータ保護要件に合わせて管理してください。Cloudflare で D1 を復旧するときは、Queue と Worker バージョンを含めた復旧点を確認します。

公開前は `gitleaks git --redact --log-opts='--all'` でコミット履歴を検査します。未コミットの公開予定ファイルはステージした上で `gitleaks git --staged --redact` で検査してください。実運用中の SQL ダンプや設定は公開ツリーから外してください。
