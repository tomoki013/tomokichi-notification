import { readFile } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import worker, { recordBacklog } from "../apps/worker/src/index.ts";
import gateway from "../apps/worker/src/gateway.ts";
import type { Connections, Job, Provider } from "../packages/contracts/index.ts";
import { digest } from "../packages/core/crypto.ts";
import { Database } from "../packages/core/db.ts";
import { Jobs } from "../packages/core/jobs.ts";
import { Notifications } from "../packages/core/notifications.ts";
import { retryDelivery, writeSetting } from "../packages/core/sql.ts";
import { parseTextCommand, renderView, type Identity, type View } from "../packages/interactions/index.ts";
import { commands, Management, sessionDuration } from "../packages/management/index.ts";
import { Views } from "../packages/management/views.ts";
import { MockProvider } from "../packages/providers/mock/index.ts";
import { TelegramInteraction, TelegramProvider } from "../packages/providers/telegram/index.ts";

const now = 1_900_000_000_000;
const owner: Identity = { provider: "test", account: "100", conversation: "inbox", private: true };
const agent: Identity = { ...owner, account: "200" };
const key = "synthetic-local-key-only-for-tests";
const outbound: Connections = {
  sample: {
    endpoint: "https://api.example.test/operations", token: "synthetic-outbound-key-only-for-tests",
    adminUrl: "https://admin.example.test/", operations: { check: "operator", privileged: "owner" }
  }
};

let miniflare: Miniflare;
let db: Database;
let notices: Notifications;
let management: Management;
let jobs: Jobs;
let queued: Job[];
let providers: Map<string, Provider>;

beforeAll(async () => {
  miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {fetch(){return new Response('ok')}}",
    d1Databases: { DB: "test", UPGRADE: "legacy-upgrade" }, queueProducers: { JOBS: "test-jobs" }
  }));
  db = new Database(await miniflare.getD1Database("DB"));
  const migration = (await Promise.all(["0001_initial.sql", "0002_delivery_card.sql"].map(file =>
    readFile(new URL(`../shared-migrations/${file}`, import.meta.url), "utf8")))).join("\n").replace(/^--.*$/gm, "");
  await db.binding.batch(migration.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.binding.prepare(sql)));
});

afterAll(async () => { await miniflare?.dispose(); });

beforeEach(async () => {
  for (const table of ["notification_hub_action_jobs", "notification_hub_audit", "notification_hub_sessions", "notification_hub_accounts", "notification_hub_operators", "notification_hub_deliveries",
    "notification_hub_notifications", "notification_hub_settings", "notification_hub_service_keys", "notification_hub_interaction_receipts"]) {
    await db.run(`DELETE FROM ${table}`);
  }
  await db.run("INSERT INTO notification_hub_operators(id,role) VALUES ('owner','owner'),('agent','operator')");
  await db.run("INSERT INTO notification_hub_accounts(provider,external_id,operator_id) VALUES ('test','100','owner'),('test','200','agent')");
  const destination = { label: "Mock", provider: "mock", address: "inbox", enabled: true, snoozeUntil: 0 };
  await db.batch([
    writeSetting("services", "sample", { label: "Sample", enabled: true }, 0),
    writeSetting("providers", "mock", destination, 0),
    writeSetting("templates", "short", { label: "Short", text: "{{kind}} {{title}}", enabled: true }, 0),
    writeSetting("routing", "a", { label: "First", service: "sample", event: "*", destination: "mock", template: "short", enabled: true }, 0),
    writeSetting("routing", "b", { label: "Second", service: "*", event: "*", destination: "mock", enabled: true }, 0)
  ]);
  await db.run("INSERT INTO notification_hub_service_keys VALUES (?,?)", "sample", await digest(key));
  queued = [];
  providers = new Map([["mock", new MockProvider()]]);
  notices = new Notifications(db, async items => { queued.push(...items); });
  management = new Management(notices, new Views(db, providers, outbound));
  jobs = new Jobs(db, providers, outbound);
});

function cmd(command: string, identity = owner) {
  return management.handle(identity, { kind: "command", command }, now);
}
function pick(view: View, label: string) {
  const data = view.buttons.find(button => button.label === label)?.data;
  expect(data, label).toBeDefined();
  const [token, index] = data!.split(".");
  return { kind: "button" as const, token, index: Number(index) };
}
function click(view: View, label: string, identity = owner, at = now) {
  return management.handle(identity, pick(view, label), at);
}
function reply(view: View, text: string, identity = owner) {
  return management.handle(identity, { kind: "text", token: view.prompt!.token, text }, now);
}
const sample = (id: string) => ({ id, kind: "incident", title: `Alert ${id}`, body: "Sample", requiresAction: true });
const buttonLabels = (view: View) => view.buttons.map(button => button.label);

test("moves the original standalone schema without losing existing notifications and deliveries", async () => {
  const upgrade = new Database(await miniflare.getD1Database("UPGRADE"));
  for (const file of ["0001_initial.sql", "0002_notification_namespace.sql"]) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
    const statements = sql.split("\n").filter(line => !line.startsWith("--")).join("\n")
      .split(";").map(statement => statement.trim()).filter(Boolean);
    await upgrade.binding.batch(statements.map(statement => upgrade.binding.prepare(statement)));
    if (file === "0001_initial.sql") {
      await upgrade.run(`INSERT INTO notifications(id,service,event_id,fingerprint,kind,title,body,requires_action,created_at)
        VALUES ('one','example','first','digest','sample','Title','Body',0,1)`);
      await upgrade.run(`INSERT INTO deliveries(id,notification_id,destination,destination_identity,text,status,available_at,created_at)
        VALUES ('delivery','one','inbox','address','Body','sent',1,1)`);
    }
  }
  expect(await upgrade.first("SELECT title FROM notification_hub_notifications")).toEqual({ title: "Title" });
  expect(await upgrade.first("SELECT status FROM notification_hub_deliveries")).toEqual({ status: "sent" });
  await upgrade.run("DELETE FROM notification_hub_notifications WHERE id='one'");
  expect(await upgrade.first("SELECT * FROM notification_hub_deliveries")).toBeNull();
});

test("the public gateway only forwards notification routes", async () => {
  const fetch = vi.fn(async () => new Response("forwarded"));
  const env = { NOTIFICATION_CORE: { fetch, processJob: async () => {}, maintain: async () => {} } };
  const dispatch = (url: string, method = "GET") => gateway.fetch(new Request(`https://example.test${url}`, { method }), env);
  expect((await dispatch("/internal/health")).status).toBe(404);
  expect((await dispatch("/v1/events/example", "GET")).status).toBe(404);
  expect((await dispatch("/v1/events/example/path", "POST")).status).toBe(404);
  expect(fetch).toHaveBeenCalledTimes(0);
  expect(await (await dispatch("/health")).text()).toBe("forwarded");
  expect(await (await dispatch("/v1/events/example", "POST")).text()).toBe("forwarded");
  expect(fetch).toHaveBeenCalledTimes(2);
});

describe("notification delivery", () => {
  test("authenticates, deduplicates concurrent acceptance, uses one route per destination and delivers once", async () => {
    expect(await notices.accept("sample", "invalid", sample("one"), now)).toEqual({ status: "unauthorized" });
    const accepted = await Promise.all([
      notices.accept("sample", key, sample("one"), now),
      notices.accept("sample", key, sample("one"), now)
    ]);
    expect(accepted[0]).toEqual(accepted[1]);
    expect(await notices.accept("sample", key, { ...sample("one"), title: "Changed" }, now)).toEqual({ status: "conflict" });
    expect(queued).toHaveLength(1);
    const send = vi.fn(async () => ({ status: "sent" as const }));
    providers.set("mock", { send, health: async () => true });
    await Promise.all([jobs.run(queued[0], now), jobs.run(queued[0], now)]);
    expect(send).toHaveBeenCalledExactlyOnceWith("inbox", "incident Alert one", queued[0].id);
    expect(await db.first("SELECT status,attempts FROM notification_hub_deliveries")).toEqual({ status: "sent", attempts: 1 });
  });

  test("accepts one service from each of several publishers", async () => {
    await db.batch([writeSetting("services", "sample", { label: "Sample", enabled: true, publisher: ["support-core", "moderation"] }, 1)]);
    for (const publisher of ["support-core", "moderation"])
      expect((await notices.acceptFromPublisher("sample", publisher, sample(publisher), now)).status).toBe("accepted");
    expect(await notices.acceptFromPublisher("sample", "other-core", sample("other"), now)).toEqual({ status: "ignored" });
  });

  test("accepts only enabled services registered to the binding publisher", async () => {
    const payload = sample("binding");
    expect(await notices.acceptFromPublisher("sample", "support-core", payload, now)).toEqual({ status: "ignored" });
    await db.batch([writeSetting("services", "sample", { label: "Sample", enabled: true, publisher: "support-core" }, 1)]);
    expect(await notices.acceptFromPublisher("sample", "other-core", payload, now)).toEqual({ status: "ignored" });
    const result = await notices.acceptFromPublisher("sample", "support-core", payload, now);
    expect(result.status).toBe("accepted");
    expect(await notices.acceptFromPublisher("sample", "support-core", payload, now)).toEqual(result);
    expect(await notices.acceptFromPublisher("sample", "support-core", { ...payload, title: "Changed" }, now))
      .toEqual({ status: "conflict" });
    expect(queued).toHaveLength(1);
    await db.batch([writeSetting("services", "sample", { label: "Sample", enabled: false, publisher: "support-core" }, 2)]);
    expect(await notices.acceptFromPublisher("sample", "support-core", payload, now)).toEqual({ status: "ignored" });
  });

  test("a route with a variant sends only that one, and nothing when the event has none", async () => {
    await db.batch([
      writeSetting("providers", "public", { label: "Public", provider: "mock", address: "public", enabled: true, snoozeUntil: 0 }, 0),
      writeSetting("routing", "public", { label: "Public", service: "sample", event: "*", destination: "public", variant: "public", enabled: true }, 0)
    ]);
    const deliveries = () => db.all<{ destination: string }>("SELECT destination,text,card FROM notification_hub_deliveries ORDER BY destination");
    await notices.accept("sample", key, { ...sample("private"), body: "secret" }, now);
    expect((await deliveries()).map(row => row.destination)).toEqual(["mock"]);
    await notices.accept("sample", key, { ...sample("other"), variants: { someone: { title: "No" } } }, now);
    expect((await deliveries()).map(row => row.destination)).toEqual(["mock", "mock"]);
    await db.run("DELETE FROM notification_hub_deliveries");
    const card = { title: "Open", sections: [], links: [] };
    await notices.accept("sample", key, {
      ...sample("both"), body: "secret", card: { ...card, title: "secret" }, variants: { public: { title: "Open", body: "news", card } }
    }, now);
    const [, open] = await deliveries();
    expect(open).toEqual({ destination: "public", text: "Open\nnews", card: JSON.stringify(card) });
    expect(JSON.stringify(open)).not.toContain("secret");
  });

  test("keeps a card with its delivery and its retry, except where a template sets the wording", async () => {
    const card = { title: "🟡 Zakkary", sections: [{ heading: "使用量", rows: [{ label: "件数", value: "12" }] }], links: [] };
    await notices.accept("sample", key, { ...sample("templated"), card }, now);
    expect(await db.first("SELECT card FROM notification_hub_deliveries")).toEqual({ card: null });
    await db.run("DELETE FROM notification_hub_settings WHERE kind='routing' AND id='a'");
    expect((await notices.accept("sample", key, { ...sample("card"), card }, now)).status).toBe("accepted");
    const send = vi.fn(async () => ({ status: "failed" as const, code: "x" }));
    providers.set("mock", { send, health: async () => true });
    await jobs.run(queued[1], now);
    expect(send).toHaveBeenCalledExactlyOnceWith("inbox", "Alert card\nSample", queued[1].id, card);
    const retry = crypto.randomUUID();
    await db.batch([retryDelivery(queued[1].id, retry, now)]);
    expect(await db.first("SELECT card FROM notification_hub_deliveries WHERE id=?", retry)).toEqual({ card: JSON.stringify(card) });
    for (const bad of [{ ...card, html: "<b>" }, { ...card, links: [{ label: "x", url: "javascript:alert(1)" }] }]) {
      expect(await notices.accept("sample", key, { ...sample("bad"), card: bad }, now)).toEqual({ status: "invalid" });
    }
  });

  test("recovers lost queue wakeups, defers snoozed work and cancels a changed address", async () => {
    const offline = new Notifications(db, async () => { throw new Error("unavailable"); });
    await offline.accept("sample", key, sample("one"), now);
    const [job] = await jobs.due(now);
    await db.batch([writeSetting("settings", "global", { enabled: true, snoozeUntil: now + 120_000 }, 0)]);
    await jobs.run(job, now);
    expect(await jobs.due(now + 60_000)).toEqual([]);
    expect(await db.first("SELECT status,attempts FROM notification_hub_deliveries")).toEqual({ status: "pending", attempts: 0 });
    await db.run("UPDATE notification_hub_settings SET value=json_set(value,'$.address','changed') WHERE kind='providers'");
    await jobs.run(job, now + 120_000);
    expect(await db.first("SELECT status,error FROM notification_hub_deliveries")).toEqual({ status: "canceled", error: "destination_changed" });
  });

  test("releases a deferred delivery when an operator ends a snooze", async () => {
    await notices.accept("sample", key, sample("one"), now);
    const snooze = await click(await cmd("settings"), "1 時間スヌーズ");
    await click(snooze, "確定", owner, now + 5_000);
    expect((await db.config("settings", "global"))?.value.snoozeUntil).toBe(now + 5_000 + 3_600_000);
    await jobs.run(queued[0], now + 5_000);
    expect(await jobs.due(now)).toEqual([]);
    const resume = await click(await cmd("settings"), "配信を再開");
    expect((await click(resume, "確定")).text).toContain("確定");
    expect(await jobs.due(now)).toEqual(queued);
    await jobs.run(queued[0], now);
    expect(await db.first("SELECT status FROM notification_hub_deliveries")).toEqual({ status: "sent" });
  });

  test("records ambiguous deliveries and gives a successful replay its own history", async () => {
    await notices.accept("sample", key, sample("one"), now);
    providers.set("mock", { send: async () => ({ status: "uncertain", code: "unknown" }), health: async () => true });
    await jobs.run(queued[0], now);
    const item = await click(await cmd("failed"), "mock / 成否不明");
    const confirm = await click(item, "重複の可能性を承知して再送");
    expect((await click(confirm, "確定")).text).toContain("受け付け");
    expect((await click(confirm, "確定")).text).toContain("更新済み");
    providers.set("mock", new MockProvider());
    await jobs.run(queued[1], now);
    expect(await db.all("SELECT status FROM notification_hub_deliveries ORDER BY rowid")).toEqual([{ status: "uncertain" }, { status: "sent" }]);
  });
});

describe("management and sessions", () => {
  test("handles each command, paginates, opens detail and resolves a notification", async () => {
    for (const command of Object.keys(commands)) expect((await cmd(command)).text).not.toContain("権限がありません");
    for (let i = 0; i < 7; i++) await notices.accept("sample", key, sample(String(i)), now + i);
    const menu = await cmd("menu");
    const list = await click(menu, "未確認・未対応");
    const page = await click(list, "次へ");
    expect(buttonLabels(page)).toEqual(["Alert 1", "Alert 0", "前へ", "メニュー"]);
    const detail = await click(page, "Alert 0");
    expect(detail.text).toContain("未対応");
    const confirm = await click(detail, "対応済みにする");
    expect((await click(confirm, "確定")).text).toContain("確定");
    expect(await db.first("SELECT acknowledged_at,resolved_at FROM notification_hub_notifications WHERE event_id='0'"))
      .toEqual({ acknowledged_at: now, resolved_at: now });
  });

  test("accepts only scoped, current replies, supports cancellation, clears staged input and rejects timeouts", async () => {
    const prompt = await click(await cmd("templates"), "新規作成");
    const malformed = await reply(prompt, "new {broken");
    expect(malformed.text).toContain("形式");
    expect((await reply(prompt, 'new {"label":"Draft","text":"{{title}}"}')).text).toContain("更新済み");
    const confirm = await reply(malformed, 'new {"label":"Draft","text":"{{title}}"}');
    expect((await click(confirm, "確定", { ...owner, conversation: "elsewhere" })).text).toContain("期限切れ");
    expect((await click(confirm, "確定", owner, now + sessionDuration)).text).toContain("期限切れ");
    expect((await click(confirm, "取消")).text).toContain("テンプレート");
    expect(await db.config("templates", "new")).toBeNull();
    expect(JSON.stringify(await db.first("SELECT state FROM notification_hub_sessions"))).not.toContain("Draft");
  });

  test("detects conflicts against CLI writes and rechecks actor authorization", async () => {
    const entry = await click(await cmd("templates"), "Short");
    const prompt = await click(entry, "編集");
    const confirm = await reply(prompt, '{"label":"Bot update"}');
    await db.batch([writeSetting("templates", "short", { label: "CLI update", text: "{{body}}", enabled: true }, 1)]);
    expect((await click(confirm, "確定")).text).toContain("対象が更新");
    expect((await db.config("templates", "short"))?.value.label).toBe("CLI update");

    const second = await click(await cmd("settings"), "配信を停止");
    await db.run("UPDATE notification_hub_operators SET role='viewer' WHERE id='owner'");
    expect((await click(second, "確定")).text).toContain("権限");
    expect(await db.config("settings", "global")).toBeNull();
    expect((await cmd("audit", { ...owner, private: false })).text).toContain("個人チャット");
    await db.run("DELETE FROM notification_hub_accounts WHERE external_id='100'");
    expect((await cmd("menu")).text).toContain("登録されていません");
  });

  test("supports a text-only adapter and performs one mutation on concurrent confirmations", async () => {
    const menu = await cmd("menu");
    const text = renderView(menu, { buttons: false, links: false, replyInput: false });
    const select = text.text.split("\n").find(line => line.startsWith("テスト通知"))?.split(" → ")[1] ?? "";
    const input = parseTextCommand(select);
    expect(input?.kind).toBe("button");
    const list = await management.handle(owner, input!, now);
    const confirm = await click(list, "Mock");
    const results = await Promise.all([click(confirm, "確定"), click(confirm, "確定")]);
    expect(results.filter(view => view.text.includes("受け付け"))).toHaveLength(1);
    expect(await db.first("SELECT count(*) AS total FROM notification_hub_deliveries")).toEqual({ total: 1 });
  });

  test("executes registered business actions with stored idempotency and preserves a CLI-only role floor", async () => {
    await db.batch([
      writeSetting("actions", "check", {
        mode: "api", label: "Check", service: "sample", operation: "check",
        enabled: true, minimumRole: "operator", referenceRequired: true
      }, 0),
      writeSetting("actions", "privileged", {
        mode: "api", label: "Privileged", service: "sample", operation: "privileged",
        enabled: true, minimumRole: "operator", referenceRequired: false
      }, 0),
      writeSetting("actions", "unregistered", {
        mode: "api", label: "Unregistered", service: "sample", operation: "constructor",
        enabled: true, minimumRole: "operator", referenceRequired: false
      }, 0)
    ]);
    const restricted = await click(await cmd("actions", agent), "Privileged", agent);
    expect(buttonLabels(restricted)).not.toContain("業務操作を実行");
    const unregistered = await click(await cmd("actions", agent), "Unregistered", agent);
    expect(buttonLabels(unregistered)).not.toContain("業務操作を実行");
    const action = await click(await cmd("actions", agent), "Check", agent);
    const form = await click(action, "業務操作を開始", agent);
    const confirm = await reply(form, "REFERENCE-5", agent);
    const response = await click(confirm, "確定", agent);
    expect(response.text).not.toContain("REFERENCE-5");
    expect(response.text).not.toContain(outbound.sample.token);
    const [job] = queued;
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const runner = new Jobs(db, providers, outbound, transport);
    await runner.run(job, now);
    await runner.run(job, now);
    expect(transport).toHaveBeenCalledOnce();
    const [, request] = transport.mock.calls[0];
    expect(new Headers(request?.headers).get("idempotency-key")).toBe(job.id);
    expect(request?.redirect).toBe("manual");
    expect(await db.first("SELECT reference,status FROM notification_hub_action_jobs")).toEqual({ reference: null, status: "sent" });
    expect(JSON.stringify(await db.all("SELECT * FROM notification_hub_audit"))).not.toContain("REFERENCE-5");
  });
});

describe("the backlog metric", () => {
  const at = Math.floor(now / 300_000) * 300_000;
  const measure = async (time = at) => {
    const METRICS = { writeDataPoint: vi.fn() };
    await recordBacklog({ DB: db.binding, METRICS } as never, time);
    return METRICS.writeDataPoint.mock.calls.map(([point]) => point);
  };
  test("counts what is due and what was given up on, without saying what it was", async () => {
    expect((await measure())[0].doubles).toEqual([0, 0, 0]);
    await notices.accept("sample", key, sample("one"));
    await db.run("UPDATE notification_hub_deliveries SET available_at=?", at - 2_400_000);
    const [point] = await measure();
    expect(point).toEqual({ indexes: ["notification-hub"], blobs: ["deliveries", "gauge", ""], doubles: [2_400, 1, 0] });

    // Snoozed is not behind, and an old failure is not news.
    await db.run("UPDATE notification_hub_deliveries SET available_at=?", at + 60_000);
    expect((await measure())[0].doubles).toEqual([0, 0, 0]);
    await db.run("UPDATE notification_hub_deliveries SET status='failed',finished_at=?", at - 1_000);
    expect((await measure())[0].doubles).toEqual([0, 0, 1]);
    await db.run("UPDATE notification_hub_deliveries SET finished_at=?", at - 90_000_000);
    expect((await measure())[0].doubles).toEqual([0, 0, 0]);
  });

  test("runs every five minutes, only with the binding, and never throws", async () => {
    expect(await measure(at + 60_000)).toEqual([]);
    await recordBacklog({ DB: undefined } as never, at);
    const METRICS = { writeDataPoint: () => { throw new Error("quota"); } };
    await recordBacklog({ DB: db.binding, METRICS } as never, at);
  });
});

describe("Telegram adapters", () => {
  const token = "123456:fake-for-test-only-placeholder";
  test("requires the webhook secret and handles each authenticated Telegram update once", async () => {
    await db.run("INSERT INTO notification_hub_accounts VALUES ('telegram','100','owner')");
    const secret = "synthetic-secret-for-local-telegram-test";
    const env = { ...await miniflare.getBindings<Env>(), TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret };
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => { pending.push(work); }, passThroughOnException() {}, props: {} };
    const realFetch = globalThis.fetch;
    const sent: { text: string; reply_markup: { inline_keyboard: unknown[] } }[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).startsWith("https://api.telegram.org/")) {
        sent.push(JSON.parse(String(init?.body)));
        return new Response('{"ok":true,"result":true}');
      }
      return realFetch(input, init);
    });
    const body = JSON.stringify({ update_id: 1, message: {
      chat: { id: 100, type: "private" }, from: { id: 100, is_bot: false }, message_id: 1, text: "/menu"
    } });
    const request = (value: string) => new Request("https://worker.example.test/v1/telegram/webhook", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": value }, body
    });
    try {
      expect((await worker.fetch(request("bad"), env, ctx)).status).toBe(401);
      expect((await worker.fetch(request(secret), env, ctx)).status).toBe(200);
      expect((await worker.fetch(request(secret), env, ctx)).status).toBe(200);
      await Promise.all(pending);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("運営メニュー");
      expect(sent[0].text).not.toContain(secret);
      expect(sent[0].text).not.toContain(token);
      expect(sent[0].reply_markup.inline_keyboard.length).toBeGreaterThan(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("draws a card as an escaped rich message, and falls back to text only when it is refused", async () => {
    const card = {
      title: "🔴 Zakkary", subtitle: "<b>&", links: [{ label: "状態を見る", url: "https://status.example.test/" }],
      sections: [{ heading: "正常 → 停止", rows: [{ label: "Web" }, { label: "件数", value: "1 < 2" }], note: "注" }]
    };
    const calls: { method: string; body: Record<string, any> }[] = [];
    const respond = (replies: object[]) => new TelegramProvider(token, async (input, init) => {
      calls.push({ method: String(input).split("/").pop()!, body: JSON.parse(String(init?.body)) });
      return Response.json(replies.shift());
    });
    expect(await respond([{ ok: true }]).send("10", "text", "id", card)).toEqual({ status: "sent" });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("sendRichMessage");
    expect(calls[0].body.rich_message.html).toBe("<h2>🔴 Zakkary</h2><p><b>&lt;b&gt;&amp;</b></p><h4>正常 → 停止</h4><p>注</p>" +
      '<table bordered striped><tr><td colspan="2">Web</td></tr><tr><td>件数</td><td align="right"><b>1 &lt; 2</b></td></tr></table>');
    expect(calls[0].body.reply_markup.inline_keyboard[0][0].url).toBe("https://status.example.test/");

    calls.length = 0;
    expect(await respond([{ ok: false, error_code: 400 }, { ok: true }]).send("10", "text", "id", card)).toEqual({ status: "sent" });
    expect(calls.map(({ method }) => method)).toEqual(["sendRichMessage", "sendMessage"]);
    expect(calls[1].body.text).toBe("text");

    calls.length = 0;
    expect((await respond([{ ok: false, error_code: 502 }]).send("10", "text", "id", card)).status).toBe("uncertain");
    expect((await respond([{ ok: false, error_code: 429 }]).send("10", "text", "id", card)).status).toBe("retry");
    expect(calls).toHaveLength(2);
  });

  test("never follows a redirect from Telegram", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { ok: true }, { status: 302, headers: { location: "https://other.example.test" } }
    ));
    expect(await new TelegramProvider(token, transport).send("10", "body"))
      .toEqual({ status: "uncertain", code: "telegram_delivery_unknown" });
    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0][1]?.redirect).toBe("manual");
  });

  test("maps commands, private identity and reply tokens without exposing API errors", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      ok: false, error_code: 400, description: "internal response"
    })));
    const adapter = new TelegramInteraction(token, transport);
    const telegramMessage = { chat: { id: 10, type: "private" }, from: { id: 10, is_bot: false }, message_id: 1 };
    expect(adapter.parse({ update_id: 1, message: { ...telegramMessage, text: "/menu" } })?.input)
      .toEqual({ kind: "command", command: "menu" });
    const ref = crypto.randomUUID();
    expect(adapter.parse({ update_id: 2, message: {
      ...telegramMessage, text: "input", reply_to_message: { text: `入力コード ${ref}\n案内`, from: { id: 123456, is_bot: true } }
    } })?.input).toEqual({ kind: "text", token: ref, text: "input" });
    expect(await new TelegramProvider(token, transport).send("10", "body")).toEqual({ status: "failed", code: "telegram_rejected" });
  });
});
