# Bot の管理コマンド

`/menu` のボタンから権限に応じた項目を開けます。画面を開き直すと、以前のボタンと返信用コードは期限前でも失効します。設定入力は Bot の専用プロンプトに返信してください。入力と確定の画面はそれぞれ 10 分で期限切れになり、取消ボタンまたは `/cancel` で中止できます。

| コマンド | 操作 | 最低権限 |
| --- | --- | --- |
| `/menu`、`/help` | メニュー・使い方 | Viewer |
| `/notifications`、`/pending` | 通知の閲覧。確認・対応済みへの変更は Operator 以上 | Viewer |
| `/history`、`/failed` | 配信履歴。配信失敗からの再送は Operator 以上 | Viewer |
| `/status` | D1・Provider 接続と配信件数 | Viewer |
| `/actions` | 業務操作の実行・履歴。定義の編集は Admin 以上 | Operator |
| `/test` | 配信先を選んでテスト通知 | Operator |
| `/routing`、`/providers`、`/services`、`/templates` | ルール・配信先・サービス・テンプレートの作成と変更 | Admin |
| `/operators` | 運営者の閲覧、Viewer と Operator の有効化・無効化、Operator から Viewer への変更 | Admin |
| `/audit` | 設定変更や操作の記録 | Admin |
| `/settings` | 全体の通知停止・再開・1 時間スヌーズ | Admin |

## 設定例

新規作成では設定 ID と JSON を空白で区切ります。編集では変更する項目だけの JSON を入力します。いずれも Bot から返信を求められたときに入力します。

| 画面 | 新規作成時の入力 |
| --- | --- |
| 配信先 | `ops {"label":"運用","provider":"telegram","address":"123456789"}` |
| 連携サービス | `sample {"label":"サンプルサービス"}` |
| テンプレート | `plain {"label":"基本","text":"{{title}}\n{{body}}"}` |
| 配信ルール | `incident {"label":"障害","service":"sample","event":"incident","destination":"ops","template":"plain"}` |
| 業務操作 | `review {"label":"審査画面","mode":"link","service":"sample"}` |

ボタンでも無効化と再有効化ができます。配信先では個別スヌーズも使えます。ルールのサービス・イベントには `*` を指定できます。同一配信先に複数ルールが一致する場合は設定 ID の昇順で最初の有効ルールが選ばれます。1 イベント当たりの最大配信先は 25 件です。ルールの `template` を `null` に変更すると既定フォーマットに戻ります。

共有受付を使うサービスには `publisher` に接続元 ID を指定できます。同じサービスについて複数の基盤が知らせる場合は `["support-core","moderation"]` のように配列で並べます。編集で `publisher` を `null` にすると共有受付との連携を解除できます。公開 HTTP API のサービス用キーは CLI で発行します。権限昇格、Owner の変更、アカウント連携・失効も CLI を利用します。
