import { z } from "zod";
import { digest } from "../../core/crypto.ts";
import type { Database } from "../../core/db.ts";
import { DiscordClient, discordToken, parseDiscordAddress } from "./index.ts";

const snowflake = z.string().regex(/^\d{17,20}$/);
const binding = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).refine(name => !["DB", "JOBS"].includes(name));
const address = z.string().refine(value => parseDiscordAddress(value) !== null, "discord address");

// The command is registered as given, without `route`: the name of the service
// binding that answers it. That Worker verifies the signature again itself.
const command = z.looseObject({
  name: z.string().regex(/^[-_\p{L}\p{N}]{1,32}$/u),
  description: z.string().min(1).max(100),
  route: binding,
});

export const discordConfig = z.strictObject({
  endpoint: z.url({ protocol: /^https$/ }),
  guilds: z.record(snowflake, z.strictObject({
    nickname: z.string().min(1).max(32).optional(),
    commands: z.array(command).max(25),
  })),
  /** Who may post a rich message through `DiscordMessages`, and where. */
  publishers: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), address).default({}),
});
export type DiscordConfig = z.output<typeof discordConfig>;

export interface DiscordBindings {
  DB: D1Database;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_CONFIG?: string;
}

export function readDiscord(env: DiscordBindings): { token: string; config: DiscordConfig } | null {
  if (!env.DISCORD_BOT_TOKEN || !discordToken.test(env.DISCORD_BOT_TOKEN) || !env.DISCORD_CONFIG) return null;
  try {
    return { token: env.DISCORD_BOT_TOKEN, config: discordConfig.parse(JSON.parse(env.DISCORD_CONFIG)) };
  } catch {
    console.error(JSON.stringify({ event: "discord_config_invalid" }));
    return null;
  }
}

const application = z.object({ id: snowflake, verifyKey: z.string().regex(/^[0-9a-f]{64}$/) });
const syncState = z.object({ hash: z.string(), at: z.number(), ok: z.boolean() });

async function state<T>(db: Database, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const row = await db.first<{ value: string }>("SELECT value FROM notification_hub_state WHERE key=?", key);
  if (!row) return null;
  const parsed = schema.safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : null;
}

async function store(db: Database, key: string, value: unknown, now: number) {
  await db.run(`INSERT INTO notification_hub_state(key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, key, JSON.stringify(value), now);
}

const retryAfterFailure = 10 * 60_000;

/**
 * Brings Discord in line with the configuration: the interactions endpoint, the
 * guild commands (a bulk overwrite, so commands that are not configured are
 * removed) and the Bot's nickname. It runs from the schedule and calls Discord
 * only when the configuration or token changed, or ten minutes after a failure.
 */
export async function syncDiscord(env: DiscordBindings, db: Database, transport: typeof fetch = fetch, now = Date.now()) {
  const discord = readDiscord(env);
  if (!discord) return "unconfigured" as const;
  const hash = await digest(JSON.stringify([discord.config, await digest(discord.token)]));
  const previous = await state(db, "discord.sync", syncState);
  if (previous?.hash === hash && (previous.ok || now - previous.at < retryAfterFailure)) return "current" as const;

  const client = new DiscordClient(discord.token, transport);
  let ok = false;
  try {
    const me = await client.json<{ id?: string; verify_key?: string }>("GET", "/applications/@me");
    const app = application.safeParse({ id: me.body?.id, verifyKey: me.body?.verify_key });
    if (!app.success) throw new Error(`application_${me.status}`);
    // Stored before the endpoint changes: Discord checks the endpoint with a signed PING.
    await store(db, "discord.application", app.data, now);
    cachedApplication = undefined;

    const results = await Promise.all(Object.entries(discord.config.guilds).flatMap(([guild, settings]) => [
      client.json("PUT", `/applications/${app.data.id}/guilds/${guild}/commands`,
        settings.commands.map(({ route: _route, ...definition }) => definition)),
      ...(settings.nickname ? [client.json("PATCH", `/guilds/${guild}/members/@me`, { nick: settings.nickname })] : []),
    ]));
    const endpoint = await client.json("PATCH", "/applications/@me", { interactions_endpoint_url: discord.config.endpoint });
    ok = endpoint.status === 200 && results.every(result => result.status >= 200 && result.status < 300);
    if (!ok) {
      console.error(JSON.stringify({
        event: "discord_sync_failed", endpoint: endpoint.status, results: results.map(result => result.status),
      }));
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "discord_sync_failed", reason: error instanceof Error ? error.message : "unknown" }));
  }
  await store(db, "discord.sync", { hash, at: now, ok }, now);
  return ok ? "synced" as const : "failed" as const;
}

let cachedApplication: { at: number; value: z.output<typeof application> } | undefined;

async function currentApplication(db: Database) {
  if (cachedApplication && Date.now() - cachedApplication.at < 300_000) return cachedApplication.value;
  const value = await state(db, "discord.application", application);
  if (value) cachedApplication = { at: Date.now(), value };
  return value;
}

function hex(value: string) {
  return Uint8Array.from(value.match(/../g) ?? [], byte => Number.parseInt(byte, 16));
}

export async function verifyDiscordSignature(publicKey: string, signature: string, timestamp: string, body: string) {
  if (!/^[0-9a-f]{128}$/.test(signature) || !/^\d{1,20}$/.test(timestamp)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hex(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hex(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

const interaction = z.looseObject({
  type: z.number().int(),
  application_id: z.string().optional(),
  guild_id: z.string().optional(),
  data: z.looseObject({ name: z.string().optional() }).optional(),
});

const ephemeral = (content: string) =>
  Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

/** The interactions endpoint: answers PING and relays a command to the Worker that owns it. */
export async function handleDiscordInteraction(request: Request, env: DiscordBindings, db: Database) {
  const discord = readDiscord(env);
  if (!discord) return new Response("Not Found", { status: 404 });
  const app = await currentApplication(db);
  if (!app) return new Response("unavailable", { status: 503 });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > 65_536) return new Response("too large", { status: 413 });
  const body = await request.text();
  if (body.length > 65_536) return new Response("too large", { status: 413 });
  const signature = request.headers.get("x-signature-ed25519") ?? "";
  const timestamp = request.headers.get("x-signature-timestamp") ?? "";
  if (!await verifyDiscordSignature(app.verifyKey, signature, timestamp, body)) {
    return new Response("invalid request signature", { status: 401 });
  }
  let parsed;
  try {
    parsed = interaction.safeParse(JSON.parse(body));
  } catch {
    return new Response("invalid", { status: 400 });
  }
  if (!parsed.success) return new Response("invalid", { status: 400 });
  const item = parsed.data;
  if (item.type === 1) return Response.json({ type: 1 });
  if (item.application_id !== app.id) return new Response("invalid", { status: 400 });
  const route = item.guild_id
    ? discord.config.guilds[item.guild_id]?.commands.find(entry => entry.name === item.data?.name)?.route
    : undefined;
  const target = (route ? (env as unknown as Record<string, unknown>)[route] : undefined) as
    | (Partial<Fetcher> & { interaction?: (value: unknown) => Promise<unknown> })
    | undefined;
  // Preferred: an entrypoint with `interaction(value)`. The owner then trusts the
  // hub's verification and needs no Discord keys of its own, so the Bot can be
  // replaced without touching it.
  if (typeof target?.interaction === "function") {
    try {
      return Response.json(await target.interaction(JSON.parse(body)));
    } catch {
      return ephemeral("処理できませんでした。");
    }
  }
  if (typeof target?.fetch !== "function") {
    return ephemeral("このコマンドは現在利用できません。");
  }
  return target.fetch("https://discord.internal/discord/interactions", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
  });
}

const richMessage = z.strictObject({
  content: z.string().max(2000).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).min(1).max(10),
  allowed_mentions: z.unknown().optional(),
});

export type RichDelivery = { status: number; id?: string; retryAfter?: number; waitingForChannel?: boolean };

/** Posts a publisher's embed to the one channel configured for it. Mentions are always off. */
export async function sendRichMessage(env: DiscordBindings, publisher: string, payload: unknown, key: string, transport: typeof fetch = fetch): Promise<RichDelivery> {
  const discord = readDiscord(env);
  const address = discord?.config.publishers[publisher];
  if (!discord || !address) return { status: 403 };
  const message = richMessage.safeParse(payload);
  if (!message.success || JSON.stringify(message.data).length > 10_000 || typeof key !== "string" || !key || key.length > 200) {
    return { status: 400 };
  }
  const { allowed_mentions: _mentions, ...rest } = message.data;
  const sent = await new DiscordClient(discord.token, transport).post(address, rest, `${publisher}:${key}`);
  if ("code" in sent && sent.code === "discord_channel_missing") return { status: 404, waitingForChannel: true };
  return { status: sent.status, id: "id" in sent ? sent.id : undefined, retryAfter: "retryAfter" in sent ? sent.retryAfter : undefined };
}
