import { NotificationClient } from "../packages/sdk/index.ts";

const { NOTIFICATION_URL, NOTIFICATION_KEY } = process.env;
if (!NOTIFICATION_URL || !NOTIFICATION_KEY) throw new Error("Load the sample environment first.");

const client = new NotificationClient(NOTIFICATION_URL, "sample", NOTIFICATION_KEY);
const result = await client.publish({
  id: process.argv[2] ?? crypto.randomUUID(),
  kind: "incident",
  title: "サンプル作業の確認",
  body: "架空のデータを使った通知です。",
  requiresAction: true
});
console.log(result.id);
