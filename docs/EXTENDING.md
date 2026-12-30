# 連携と拡張

## イベントと SDK

`POST /v1/events/:service` または `POST /v1/webhooks/:service` に JSON を送り、サービス用キーを `Authorization: Bearer …` で渡します。外部製品独自の署名・ペイロードは連携サービス側で検証・変換します。

```ts
import { NotificationClient } from "./packages/sdk/index.ts";

await new NotificationClient(workerOrigin, "sample", process.env.NOTIFICATION_KEY!).publish({
  id: "incident-123",
  kind: "incident",
  title: "障害通知",
  body: "サービスの状態を確認してください。",
  requiresAction: true
});
```

イベント種別は連携側で決め、`kind` として送ります。ルールのイベント名を一致させて配信先を設定します。`id` はサービスごとに一意で、再送時に同じ内容と ID を使います。正常受付は `202` と通知 ID、同じ ID と異なる内容は `409`。同じ認証キーで別サービスへ送信することはできません。受付処理と配信処理は非同期です。通知のタイトル・本文はチャットで読める情報に加工してから渡します。

### カード

`card` を付けると、対応する配信先では見出し・表・リンクボタンで表示します（Telegram のリッチメッセージ、Discord の埋め込み）。

```ts
card: {
  title: "🟡 Sample",
  subtitle: "アクセスが急増",
  sections: [{ heading: "直近1時間", rows: [{ label: "リクエスト", value: "780 件" }], note: "普段は 31 件" }],
  links: [{ label: "状態を見る", url: "https://status.example.test/" }]
}
```

値は文字だけで、HTML は書けません。カードに対応しない配信先、配信先がカードを拒否したとき、Discord の上限（1 見出し 1,024 文字、全体 6,000 文字）を超えるとき、ルールに独自テンプレートがあるときは `title` と `body` を送ります。どちらも単独で読める内容にしてください。

## Provider と Interaction Adapter

配信先を拡張するには `packages/contracts/index.ts` の `Provider` を実装して Worker の Provider マップに登録します。名前、宛先の検証、接続確認、エラー分類を定義します。配信が独自の冪等キーを受け付ける場合は `send` の第 3 引数を利用してください。Mock は `inbox` のような宛先を成功として扱い、`fail` は失敗を再現します。

管理操作を拡張するには `packages/interactions/index.ts` の `InteractionAdapter` を実装し、アプリ側で署名を検証してから `Management.handle` に渡します。外部ユーザー ID、会話 ID、個人会話の判定、プラットフォーム更新 ID を正規化します。更新 ID で重複を抑止し、`renderView` で対応可能なボタン、リンク、入力方式へ変換します。ボタンのない Adapter は `/select` と `/input` をテキストに変換できます。Discord 実装を追加するときは Discord 側の署名、応答期限、Component の制約を Adapter 内で扱います。

## 独自業務操作

サービス自身が管理 API を提供します。Worker の `ACTION_CONNECTIONS` にサービス単位の HTTPS エンドポイント、専用キー、許可した操作ごとの最低権限、必要に応じて既存の管理画面 URL を JSON で登録します。

```json
{
  "sample": {
    "endpoint": "https://api.example.test/operations",
    "token": "<random-service-specific-key>",
    "operations": { "check": "operator" },
    "adminUrl": "https://admin.example.test/reviews"
  }
}
```

`/actions` で `check {"label":"確認","mode":"api","service":"sample","operation":"check","referenceRequired":true}` のように定義します。実行時には `operation`、入力された `reference`（省略可能の場合は null）、内部の `operator` を JSON で送ります。サービス側で Bearer 認証、操作の許可、対象 ID の型と権限を検証し、`Idempotency-Key` 単位で結果を記録します。5xx・408・429・通信失敗の再試行には同じキーが使用されます。Worker は外部レスポンスの本文を取り込みません。

重要な操作は `mode: "link"` の定義を作り、既存の管理画面で本人認証と審査を行います。

## 共有の受付サービスをつなぐ

同じ Cloudflare アカウントの共有バックエンドでイベントを生成できる場合は、通知 Worker の `EventPublisher` に Service Binding を一度設定します。例では接続元 ID を `support-core` とします。

```jsonc
{
  "services": [{
    "binding": "NOTIFICATION_HUB",
    "service": "notification-hub",
    "entrypoint": "EventPublisher",
    "props": { "publisher": "support-core" }
  }]
}
```

共有バックエンドは `env.NOTIFICATION_HUB.publish(projectSlug, event)` を呼びます。イベント形式と冪等性は HTTP API と共通です。信頼する接続元は Worker の管理者が設定し、受け付けるサービスと配信先は通知基盤で登録します。以下は既存配信先 `ops` へ、接続元 `support-core` の `sample-project` のイベントを配信する例です。

```sh
pnpm admin --remote \
  service-register sample-project "Sample Project" ops support-core
```

このコマンドはサービス登録とルール作成を同時に行います。追加するサービスが同じ受付を使っている場合、アプリ側のコードやシークレットの追加は不要です。新しい種類のイベントを送る場合は共有バックエンドにイベントの生成処理を追加します。

共有問い合わせ基盤からは `contact.received` と `report.received` が届きます。通知は受付番号と既存の管理画面へのリンクを使います。接続元とスラッグの組み合わせが未登録または無効なら `ignored` が返り、通知基盤には保存されません。登録の有効化は以降に発生するイベントに適用されます。公開 HTTP API の連携にはこれまで通りサービス用キーを使います。

## 共有 D1 を使う構成

公開 Worker は `cloudflare.config.ts` の gateway モード（`cf deploy --mode gateway`、内部 Worker 名は `NOTIFICATION_CORE_SERVICE`）を基に構成します。内部の D1 保有 Worker にだけ `tomokichi-notifications/runtime` を組み込みます。通知の受付、Telegram Webhook、Queue 処理と Cron の実行だけを内部 Worker の専用 EntryPoint に委任します。Queue のプロデューサーと Telegram の Secrets は内部 Worker、Queue のコンシューマーは公開 Worker に設定します。通知の回収と再試行は、内部 Worker の既存 Cron から `maintainNotifications` を呼び出します。

共有 D1 の新規導入には `shared-migrations` を使い、移行記録テーブルを `notification_hub_migrations` にします。管理 CLI では `pnpm admin --remote --shared <command>` がこの設定です。単独の通知 Worker とその既存 DB は `migrations` を使います。移行は通知テーブルの既存データを保持して `notification_hub_*` に移します。

共有 D1 のバックアップと復元は他の機能のテーブルを含めて実施します。既存の問い合わせデータを持つ D1 に広い SQL 実行権を公開 Worker から付与する必要はありません。

## 読み手ごとに中身を変える

同じ知らせを、社内の数字を除いて別の人にも送りたいときは、`variants` に名前を付けて添えます。

```ts
variants: { zakkary: { title: "🟡 Zakkary｜アクセスが急増", body: "…", card: { … } } }
```

配信ルール（`routing`）に `"variant": "zakkary"` を書くと、その配信先には `variants.zakkary` だけを送ります。イベントにその名前が無ければ、元の内容には戻さず、何も送りません。`variant` の無いルールは今までどおり元の内容を送ります。
