import { Hono, type Handler } from "hono";
import { z } from "zod";
import { connections, identifier, type Job, type Provider } from "../../../packages/contracts/index.ts";
import { readJson } from "../../../packages/contracts/http.ts";
import { handleQueue } from "./queue.ts";
import { backlog } from "../../../packages/core/backlog.ts";
import { Database } from "../../../packages/core/db.ts";
import { secretEquals } from "../../../packages/core/crypto.ts";
import { Jobs } from "../../../packages/core/jobs.ts";
import { Notifications } from "../../../packages/core/notifications.ts";
import { commands, Management } from "../../../packages/management/index.ts";
import { Views } from "../../../packages/management/views.ts";
import { MockProvider } from "../../../packages/providers/mock/index.ts";
import { DiscordProvider, discordToken } from "../../../packages/providers/discord/index.ts";
import { handleDiscordInteraction, syncDiscord } from "../../../packages/providers/discord/bot.ts";
import { emailSenders } from "../../../packages/providers/email/index.ts";
import { TelegramInteraction, TelegramProvider, telegramSecret, telegramToken } from "../../../packages/providers/telegram/index.ts";
import { syncTelegram } from "../../../packages/providers/telegram/webhook.ts";

export interface NotificationBindings {
  DB: D1Database;
  JOBS: Queue;
  /** Analytics Engine, for whoever watches this hub. Optional: without it nothing is counted. */
  METRICS?: AnalyticsEngineDataset;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** `https://` and the hub's own hostname. With it the hub keeps its Telegram webhook in place itself. */
  PUBLIC_ORIGIN?: string;
  ACTION_CONNECTIONS?: string;
  /** Resend key and default sender (`Name <address>`). A suffix on both adds a sender, see emailSenders. */
  EMAIL_API_KEY?: string;
  EMAIL_FROM?: string;
  DISCORD_BOT_TOKEN?: string;
  /** JSON, see packages/providers/discord/bot.ts. Commands name service bindings of this Worker. */
  DISCORD_CONFIG?: string;
};

const day = 86_400_000;
const jobSchema = z.strictObject({ kind: z.enum(["delivery", "action"]), id: z.uuid() });

export function createNotifications(env: Pick<NotificationBindings, "DB" | "JOBS">, db = new Database(env.DB)) {
  return new Notifications(db, async jobs => {
    await env.JOBS.sendBatch(jobs.map(body => ({ body, contentType: "json" })));
  });
}

function system(env: NotificationBindings) {
  const db = new Database(env.DB);
  const providers = new Map<string, Provider>([["mock", new MockProvider()]]);
  if (env.TELEGRAM_BOT_TOKEN && telegramToken.test(env.TELEGRAM_BOT_TOKEN)) {
    providers.set("telegram", new TelegramProvider(env.TELEGRAM_BOT_TOKEN));
  }
  if (env.DISCORD_BOT_TOKEN && discordToken.test(env.DISCORD_BOT_TOKEN)) {
    providers.set("discord", new DiscordProvider(env.DISCORD_BOT_TOKEN));
  }
  for (const [id, sender] of emailSenders(env)) providers.set(id, sender);
  let actionConnections: z.output<typeof connections> = {};
  if (env.ACTION_CONNECTIONS) {
    try {
      actionConnections = connections.parse(JSON.parse(env.ACTION_CONNECTIONS));
    } catch {
      console.error(JSON.stringify({ event: "action_connections_invalid" }));
    }
  }
  const notifications = createNotifications(env, db);
  return {
    db, notifications,
    jobs: new Jobs(db, providers, actionConnections),
    management: new Management(notifications, new Views(db, providers, actionConnections))
  };
}

const app = new Hono<{ Bindings: NotificationBindings }>();
app.onError((_error, context) => {
  console.error(JSON.stringify({ event: "http_operation_failed" }));
  return context.json({ error: "unavailable" }, 503);
});
app.get("/health", async context => {
  await context.env.DB.prepare("SELECT 1 FROM notification_hub_settings LIMIT 1").all();
  return context.json({ status: "ok" }, 200, { "cache-control": "no-store" });
});
const intake: Handler<{ Bindings: NotificationBindings }> = async context => {
  const service = identifier.safeParse(context.req.param("service"));
  const bearer = /^Bearer ([A-Za-z0-9_-]{32,200})$/i.exec(context.req.header("authorization") ?? "");
  if (!service.success || !bearer?.[1]) return context.json({ error: "unauthorized" }, 401);
  let payload;
  try {
    payload = await readJson(context.req.raw);
  } catch {
    return context.json({ error: "invalid_event" }, 400);
  }
  const { notifications } = system(context.env);
  const result = await notifications.accept(service.data, bearer[1], payload);
  switch (result.status) {
    case "invalid": return context.json({ error: "invalid_event" }, 400);
    case "conflict": return context.json({ error: "event_id_conflict" }, 409);
    case "unauthorized": return context.json({ error: "unauthorized" }, 401);
    case "routing_limit": return context.json({ error: "routing_limit" }, 422);
    case "accepted": return context.json({ id: result.id }, 202);
  }
};
app.post("/v1/events/:service", intake);
app.post("/v1/webhooks/:service", intake);
app.post("/v1/telegram/webhook", async context => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret } = context.env;
  if (!token || !telegramToken.test(token) || !secret || !telegramSecret.test(secret)) {
    return context.json({ error: "unavailable" }, 503);
  }
  const supplied = context.req.header("x-telegram-bot-api-secret-token");
  if (!supplied || !await secretEquals(supplied, secret)) return context.json({ error: "unauthorized" }, 401);
  let raw;
  try {
    raw = await readJson(context.req.raw, 65_536);
  } catch {
    return context.json({ error: "invalid_update" }, 400);
  }
  const adapter = new TelegramInteraction(token);
  const item = adapter.parse(raw);
  if (!item) return context.json({ status: "ok" });
  const { db, management } = system(context.env);
  const claimed = await db.run(`INSERT INTO notification_hub_interaction_receipts(provider,update_id,created_at)
    VALUES (?,?,?) ON CONFLICT DO NOTHING`, item.identity.provider, item.receipt, Date.now());
  if (!claimed) return context.json({ status: "ok" });

  context.executionCtx.waitUntil((async () => {
    try {
      await Promise.all([
        adapter.acknowledge(item.context),
        ...(item.identity.private ? [adapter.cleanInput(item.context)] : [])
      ]);
      const view = await management.handle(item.identity, item.input);
      await adapter.respond(item.context, view);
    } catch {
      console.error(JSON.stringify({ event: "management_update_failed" }));
      await adapter.respond(item.context, { text: "処理結果を確認できませんでした。/menu から履歴を確認してください。", buttons: [] });
    }
  })());
  return context.json({ status: "ok" });
});

app.post("/v1/discord/interactions", context =>
  handleDiscordInteraction(context.req.raw, context.env, new Database(context.env.DB)));

export const notificationFetch = app.fetch;

export async function processNotificationJob(body: unknown, env: NotificationBindings) {
  const item = jobSchema.safeParse(body);
  if (!item.success) return;
  const { jobs } = system(env);
  await jobs.run(item.data satisfies Job);
}

export async function maintainNotifications(env: NotificationBindings) {
  const { db, notifications, jobs } = system(env);
  const now = Date.now();
  await notifications.wake(await jobs.due(now));
  await db.batch([
    { sql: "DELETE FROM notification_hub_sessions WHERE expires_at<=?", values: [now] },
    { sql: "DELETE FROM notification_hub_interaction_receipts WHERE created_at<?", values: [now - 7 * day] }
  ]);
  if (env.DISCORD_CONFIG) await syncDiscord(env, db);
  await syncTelegram(env, db, commands);
}

/** Every five minutes. A failure here must never keep a notification from leaving. */
export async function recordBacklog(env: Pick<NotificationBindings, "DB" | "METRICS">, now = Date.now()) {
  if (!env.METRICS || new Date(now).getUTCMinutes() % 5) return;
  try {
    env.METRICS.writeDataPoint({
      indexes: ["notification-hub"], blobs: ["deliveries", "gauge", ""], doubles: await backlog(new Database(env.DB), now)
    });
  } catch {
    console.error(JSON.stringify({ event: "backlog_metric_failed" }));
  }
}

export default {
  fetch: notificationFetch,
  async queue(batch: MessageBatch<unknown>, env: NotificationBindings) {
    await handleQueue(batch, body => processNotificationJob(body, env));
  },
  async scheduled(event: ScheduledController, env: NotificationBindings) {
    await recordBacklog(env, event.scheduledTime);
    await maintainNotifications(env);
  }
} satisfies ExportedHandler<NotificationBindings>;
