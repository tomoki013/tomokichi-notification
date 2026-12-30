import { readFile } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { Database } from "../packages/core/db.ts";
import { handleDiscordInteraction, sendRichMessage, syncDiscord } from "../packages/providers/discord/bot.ts";
import { DiscordProvider } from "../packages/providers/discord/index.ts";

const token = `${"M".repeat(24)}.${"a".repeat(6)}.${"b".repeat(38)}`;
const guild = "123456789012345678";
const privateChannel = {
  id: "223456789012345678", type: 0, name: "通知", guild_id: guild,
  permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: String(1n << 10n) }],
};
const publicChannel = { ...privateChannel, id: "323456789012345678", name: "公開", permission_overwrites: [] };
const config = {
  endpoint: "https://hub.example.test/v1/discord/interactions",
  guilds: { [guild]: { nickname: "Hub", commands: [{ name: "ops", description: "status", type: 1, route: "OPS" }] } },
  publishers: { reports: `${guild}/通知` },
};

let miniflare: Miniflare;
let db: Database;
let calls: { method: string; path: string; body: unknown }[];
let replies: Record<string, () => Response>;

const transport = (async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
  // As in Workers, where the global fetch throws when it is called as a method.
  if (this !== undefined) throw new TypeError("Illegal invocation");
  const url = new URL(String(input));
  const path = url.pathname.replace("/api/v10", "");
  const method = init?.method ?? "GET";
  calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return replies[`${method} ${path}`]?.() ?? Response.json({ id: "999999999999999999" });
}) as typeof fetch;

beforeAll(async () => {
  miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: { DB: "discord" },
  }));
  db = new Database(await miniflare.getD1Database("DB"));
  for (const file of ["0001_initial.sql", "0002_notification_namespace.sql", "0003_state.sql"]) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
    await db.binding.batch(sql.replace(/--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.binding.prepare(s)));
  }
});
afterAll(async () => { await miniflare?.dispose(); });
beforeEach(async () => {
  calls = [];
  replies = { [`GET /guilds/${guild}/channels`]: () => Response.json([privateChannel, publicChannel]) };
  await db.run("DELETE FROM notification_hub_state");
});

const env = (extra: Record<string, unknown> = {}) => ({
  DB: db.binding, DISCORD_BOT_TOKEN: token, DISCORD_CONFIG: JSON.stringify(config), ...extra,
});

describe("Discord provider", () => {
  test("posts to a private channel by name once per key, and refuses a public one", async () => {
    const provider = new DiscordProvider(token, transport);
    expect(await provider.send(`${guild}/通知`, "新しいお問い合わせ\nTK-1", "delivery-1")).toEqual({ status: "sent" });
    const post = calls.find(call => call.method === "POST");
    expect(post?.path).toBe(`/channels/${privateChannel.id}/messages`);
    expect(post?.body).toMatchObject({ content: "新しいお問い合わせ\nTK-1", allowed_mentions: { parse: [] }, enforce_nonce: true, flags: 4 });
    expect((post?.body as { nonce: string }).nonce).toMatch(/^[0-9a-f]{24}$/);

    expect(await provider.send(`${guild}/公開`, "x", "delivery-2")).toEqual({ status: "failed", code: "discord_channel_not_private" });
    expect(await provider.send(`${guild}/missing`, "x", "delivery-3")).toMatchObject({ status: "retry", code: "discord_channel_missing" });
    expect(provider.accepts("not a channel")).toBe(false);
  });

  test("retries a rate limit after Discord's delay", async () => {
    replies[`POST /channels/${privateChannel.id}/messages`] = () => Response.json({ retry_after: 7 }, { status: 429 });
    expect(await new DiscordProvider(token, transport).send(privateChannel.id, "x", "k"))
      .toEqual({ status: "retry", code: "discord_rate_limited", delay: 7000 });
  });
});

describe("Discord card", () => {
  const card = {
    title: "週次レポート", subtitle: "1/4〜1/10",
    sections: [
      { heading: "全体", rows: [{ label: "閲覧", value: "412" }, { label: "1. **太字** [x](https://a.test) <@1>" }], note: "一部の日が欠けています" },
      { heading: "空", rows: [] },
    ],
    links: [{ label: "開く", url: "https://example.test/" }],
  };
  const posts = () => calls.filter(call => call.method === "POST").map(call => call.body as Record<string, unknown>);

  test("is one embed with link buttons, and what a service sent stays plain text", async () => {
    expect(await new DiscordProvider(token, transport).send(privateChannel.id, "text", "k", card)).toEqual({ status: "sent" });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      allowed_mentions: { parse: [] }, enforce_nonce: true,
      embeds: [{
        title: "週次レポート", description: "1/4〜1/10",
        fields: [
          { name: "全体", value: "一部の日が欠けています\n閲覧: **412**\n1. \\*\\*太字\\*\\* \\[x\\](https://a.test) \\<@1\\>" },
          { name: "空", value: "\u200b" },
        ],
      }],
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "開く", url: "https://example.test/" }] }],
    });
    expect(posts()[0]).not.toHaveProperty("content");
  });

  test("falls back to the text when it does not fit or Discord refuses it, never after an unknown outcome", async () => {
    const provider = new DiscordProvider(token, transport);
    const long = { ...card, sections: [{ heading: "長い", rows: Array.from({ length: 30 }, () => ({ label: "あ".repeat(100) })) }] };
    expect(await provider.send(privateChannel.id, "text", "k", long)).toEqual({ status: "sent" });
    expect(posts()).toMatchObject([{ content: "text" }]);

    calls = [];
    let refused = false;
    replies[`POST /channels/${privateChannel.id}/messages`] = () => {
      if (refused) return Response.json({ id: "1" });
      refused = true;
      return Response.json({ message: "Invalid Form Body" }, { status: 400 });
    };
    expect(await provider.send(privateChannel.id, "text", "k", card)).toEqual({ status: "sent" });
    expect(posts().map(body => "embeds" in body)).toEqual([true, false]);

    calls = [];
    replies[`POST /channels/${privateChannel.id}/messages`] = () => new Response("", { status: 503 });
    expect(await provider.send(privateChannel.id, "text", "k", card)).toMatchObject({ status: "retry" });
    expect(posts()).toHaveLength(1);
  });
});

describe("Discord Bot", () => {
  test("syncs the endpoint and commands only when the configuration changes", async () => {
    replies["GET /applications/@me"] = () => Response.json({ id: "423456789012345678", verify_key: "a".repeat(64) });
    expect(await syncDiscord(env(), db, transport, 1000)).toBe("synced");
    const put = calls.find(call => call.method === "PUT");
    expect(put?.path).toBe(`/applications/423456789012345678/guilds/${guild}/commands`);
    expect(put?.body).toEqual([{ name: "ops", description: "status", type: 1 }]);
    expect(calls).toContainEqual({ method: "PATCH", path: "/applications/@me", body: { interactions_endpoint_url: config.endpoint } });
    expect(calls).toContainEqual({ method: "PATCH", path: `/guilds/${guild}/members/@me`, body: { nick: "Hub" } });

    calls = [];
    expect(await syncDiscord(env(), db, transport, 2000)).toBe("current");
    expect(calls).toEqual([]);
    const changed = { ...config, guilds: { [guild]: { commands: [] } } };
    expect(await syncDiscord(env({ DISCORD_CONFIG: JSON.stringify(changed) }), db, transport, 3000)).toBe("synced");
  });

  test("waits ten minutes after a failed sync", async () => {
    replies["GET /applications/@me"] = () => new Response("no", { status: 401 });
    expect(await syncDiscord(env(), db, transport, 0)).toBe("failed");
    expect(await syncDiscord(env(), db, transport, 60_000)).toBe("current");
    expect(await syncDiscord(env(), db, transport, 601_000)).toBe("failed");
  });

  test("answers PING, rejects a bad signature and relays a configured command", async () => {
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
    const verifyKey = Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
    // A distinct application per test run: the endpoint caches it for five minutes.
    replies["GET /applications/@me"] = () => Response.json({ id: "523456789012345678", verify_key: verifyKey });
    await syncDiscord(env({ DISCORD_CONFIG: JSON.stringify({ ...config, publishers: {} }) }), db, transport, 10);

    const signed = async (payload: unknown) => {
      const body = JSON.stringify(payload);
      const timestamp = "1700000000";
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body)));
      return new Request("https://hub.example.test/v1/discord/interactions", {
        method: "POST", body,
        headers: { "x-signature-ed25519": Array.from(signature, b => b.toString(16).padStart(2, "0")).join(""), "x-signature-timestamp": timestamp },
      });
    };
    expect(await (await handleDiscordInteraction(await signed({ type: 1 }), env(), db)).json()).toEqual({ type: 1 });

    const forged = await signed({ type: 1 });
    const tampered = new Request(forged.url, { method: "POST", body: JSON.stringify({ type: 2 }), headers: forged.headers });
    expect((await handleDiscordInteraction(tampered, env(), db)).status).toBe(401);

    const relayed: Request[] = [];
    const OPS = { fetch: async (input: string, init: RequestInit) => { relayed.push(new Request(input, init)); return Response.json({ type: 5 }); } };
    const command = { type: 2, application_id: "523456789012345678", guild_id: guild, data: { name: "ops" } };
    const response = await handleDiscordInteraction(await signed(command), env({ OPS }), db);
    expect(await response.json()).toEqual({ type: 5 });
    expect(relayed[0]?.headers.get("x-signature-timestamp")).toBe("1700000000");
    expect(await relayed[0]?.json()).toEqual(command);

    const answered: unknown[] = [];
    const RPC = { interaction: async (value: unknown) => { answered.push(value); return { type: 5, data: { flags: 64 } }; } };
    const viaRpc = await handleDiscordInteraction(await signed(command), env({ OPS: RPC }), db);
    expect(await viaRpc.json()).toEqual({ type: 5, data: { flags: 64 } });
    expect(answered).toEqual([command]);

    const unknown = await handleDiscordInteraction(await signed({ ...command, data: { name: "other" } }), env({ OPS }), db);
    expect(await unknown.json()).toMatchObject({ type: 4, data: { flags: 64 } });
  });

  test("posts a rich message only for a configured publisher", async () => {
    const embed = { embeds: [{ title: "Weekly", url: "https://example.test/report" }], allowed_mentions: { parse: ["everyone"] } };
    expect(await sendRichMessage(env(), "other", embed, "job-1", transport)).toEqual({ status: 403 });
    expect(await sendRichMessage(env(), "reports", { content: "no embeds" }, "job-1", transport)).toEqual({ status: 400 });
    expect(await sendRichMessage(env(), "reports", embed, "job-1", transport)).toMatchObject({ status: 200, id: "999999999999999999" });
    const post = calls.find(call => call.method === "POST");
    expect(post?.body).toMatchObject({ embeds: embed.embeds, allowed_mentions: { parse: [] } });
  });
});
