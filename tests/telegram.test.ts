import { readFile } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Database } from "../packages/core/db.ts";
import { syncTelegram } from "../packages/providers/telegram/webhook.ts";

let miniflare: Miniflare;
let db: Database;
beforeAll(async () => {
  miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: { DB: "telegram" },
  }));
  db = new Database(await miniflare.getD1Database("DB"));
  const sql = await readFile(new URL("../migrations/0003_state.sql", import.meta.url), "utf8");
  await db.binding.batch(sql.replace(/--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.binding.prepare(s)));
});
afterAll(async () => { await miniflare?.dispose(); });

test("the webhook follows the hub's hostname, once per change", async () => {
  const env = {
    PUBLIC_ORIGIN: "https://notify.example.test", TELEGRAM_BOT_TOKEN: `12345:${"a".repeat(30)}`,
    TELEGRAM_WEBHOOK_SECRET: "s".repeat(32),
  };
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let ok = true;
  const transport = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok, ...(ok ? {} : { error_code: 502 }) });
  }) as typeof fetch;
  const sync = (now: number, extra = {}) => syncTelegram({ ...env, ...extra }, db, { menu: "メニュー" }, transport, now);

  expect(await sync(0, { PUBLIC_ORIGIN: undefined })).toBe("unconfigured");
  expect(await sync(0, { TELEGRAM_WEBHOOK_SECRET: "short" })).toBe("unconfigured");
  expect(calls).toEqual([]);

  expect(await sync(0)).toBe("synced");
  expect(calls).toEqual([
    { method: "setMyCommands", body: { commands: [{ command: "menu", description: "メニュー" }] } },
    { method: "setWebhook", body: {
      url: "https://notify.example.test/v1/telegram/webhook", secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
    } },
  ]);
  expect(await sync(1)).toBe("current");
  expect(calls).toHaveLength(2);

  ok = false;
  const moved = { PUBLIC_ORIGIN: "https://hub.example.test" };
  expect(await sync(2, moved)).toBe("failed");
  expect(await sync(3, moved)).toBe("current");
  ok = true;
  expect(await sync(3 + 10 * 60_000, moved)).toBe("synced");
  const stored = JSON.stringify(await db.first("SELECT value FROM notification_hub_state WHERE key='telegram.sync'"));
  expect(stored).not.toContain(env.TELEGRAM_BOT_TOKEN);
  expect(stored).not.toContain(env.TELEGRAM_WEBHOOK_SECRET);
});
