import { z } from "zod";
import type { Card, DeliveryResult, Provider } from "../../contracts/index.ts";

// A Discord Bot is a plugin of the hub: it delivers routed notifications to a
// channel, relays slash commands to the Worker that owns them, and lets an
// allowed publisher post a rich message (embeds) to its configured channel.

export const discordToken = /^[A-Za-z0-9_-]{20,40}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,60}$/;
const snowflake = /^\d{17,20}$/;
const api = "https://discord.com/api/v10";
const viewChannel = 1n << 10n;

export type DiscordFetch = typeof fetch;

/**
 * A destination is either a channel ID or `<guild ID>/<channel name>`.
 * A name is resolved on every send and must match one private text channel, so
 * a renamed or public channel stops deliveries instead of leaking them.
 */
export function parseDiscordAddress(address: string): { channel: string } | { guild: string; name: string } | null {
  if (snowflake.test(address)) return { channel: address };
  const match = /^(\d{17,20})\/([^/#@\s][^/#@]{0,99})$/.exec(address);
  return match?.[1] && match[2] ? { guild: match[1], name: match[2] } : null;
}

const channelSchema = z.object({
  id: z.string(),
  type: z.number(),
  name: z.string().optional(),
  guild_id: z.string().optional(),
  permission_overwrites: z
    .array(z.object({ id: z.string(), type: z.union([z.number(), z.string()]), allow: z.string(), deny: z.string() }))
    .optional(),
});

export class DiscordClient {
  constructor(readonly token: string, readonly transport: DiscordFetch = fetch) {}

  async call(method: string, path: string, body?: unknown) {
    if (!discordToken.test(this.token)) throw new Error("discord_token_invalid");
    // Called on its own: Workers refuse a global fetch that is called as a method.
    const { transport } = this;
    const response = await transport(`${api}${path}`, {
      method,
      headers: { authorization: `Bot ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    return response;
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body?: T; retryAfter?: number }> {
    const response = await this.call(method, path, body);
    if (response.status === 204) return { status: 204 };
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    const retry = z.object({ retry_after: z.number().nonnegative() }).safeParse(parsed);
    return {
      status: response.status,
      body: response.ok ? (parsed as T) : undefined,
      retryAfter: retry.success ? retry.data.retry_after : undefined,
    };
  }

  /** Resolves an address to one channel ID, or a reason it cannot be used. */
  async resolve(address: string): Promise<{ id: string } | { status: number; code: string }> {
    const parsed = parseDiscordAddress(address);
    if (!parsed) return { status: 400, code: "invalid_destination" };
    if ("channel" in parsed) return { id: parsed.channel };
    const listed = await this.json<unknown[]>("GET", `/guilds/${parsed.guild}/channels`);
    if (!listed.body) return { status: listed.status, code: "discord_channels_unavailable" };
    const channels = listed.body.flatMap(item => {
      const channel = channelSchema.safeParse(item);
      return channel.success && channel.data.name === parsed.name ? [channel.data] : [];
    });
    const [channel] = channels;
    if (channels.length !== 1 || !channel) return { status: 404, code: "discord_channel_missing" };
    const everyone = channel.permission_overwrites?.find(rule => String(rule.type) === "0" && rule.id === parsed.guild);
    const isPrivate = everyone && /^\d+$/.test(everyone.allow) && /^\d+$/.test(everyone.deny) &&
      (BigInt(everyone.deny) & viewChannel) !== 0n && (BigInt(everyone.allow) & viewChannel) === 0n;
    if (channel.type !== 0 || (channel.guild_id && channel.guild_id !== parsed.guild) || !snowflake.test(channel.id) || !isPrivate) {
      return { status: 404, code: "discord_channel_not_private" };
    }
    return { id: channel.id };
  }

  /** Posts once per idempotency key: Discord drops a repeated nonce for a while. */
  async post(address: string, message: Record<string, unknown>, idempotencyKey: string) {
    const target = await this.resolve(address);
    if (!("id" in target)) return target;
    const nonce = await discordNonce(idempotencyKey);
    const sent = await this.json<{ id?: string }>("POST", `/channels/${target.id}/messages`, {
      ...message, allowed_mentions: { parse: [] }, nonce, enforce_nonce: true,
    });
    return { ...sent, id: sent.body?.id };
  }
}

export async function discordNonce(key: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest).subarray(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function deliveryResult(sent: { status: number; retryAfter?: number; code?: string }): DeliveryResult {
  if (sent.status >= 200 && sent.status < 300) return { status: "sent" };
  if (sent.status === 429) {
    return { status: "retry", code: "discord_rate_limited", delay: Math.min(86_400, Math.max(1, sent.retryAfter ?? 60)) * 1000 };
  }
  // A channel that is not there yet is retried; the job gives up after its attempts.
  if (sent.code === "discord_channel_missing") return { status: "retry", code: sent.code, delay: 300_000 };
  if (sent.status >= 400 && sent.status < 500) return { status: "failed", code: sent.code ?? "discord_rejected" };
  // enforce_nonce makes a prompt retry safe: Discord returns the earlier message.
  return { status: "retry", code: sent.code ?? "discord_unavailable", delay: 60_000 };
}

// Discord's own limits for one embed.
const embedLimits = { value: 1024, total: 6000 };
// Everything a service sent is plain text: no formatting, masked links or mentions.
const plain = (text: string) => text.replace(/[\\`*_~|<>[\]#]/g, "\\$&").replace(/\s+/g, " ");

/**
 * The card as one embed with link buttons, or null when it does not fit: a card
 * is never cut short, the plain text is sent instead.
 */
export function cardMessage(card: Card): Record<string, unknown> | null {
  const fields = card.sections.map(({ heading, rows, note }) => ({
    name: heading,
    value: [
      ...(note ? [plain(note)] : []),
      ...rows.map(({ label, value }) => value === undefined ? plain(label) : `${plain(label)}: **${plain(value)}**`),
    ].join("\n") || "\u200b",
  }));
  const embed = { title: plain(card.title), ...(card.subtitle ? { description: plain(card.subtitle) } : {}), fields };
  const total = embed.title.length + (embed.description?.length ?? 0) +
    fields.reduce((sum, { name, value }) => sum + name.length + value.length, 0);
  if (total > embedLimits.total || embed.title.length > 256 || fields.some(({ value }) => value.length > embedLimits.value)) return null;
  const buttons = card.links.map(({ label, url }) => ({ type: 2, style: 5, label, url }));
  const components = [];
  for (let i = 0; i < buttons.length; i += 5) components.push({ type: 1, components: buttons.slice(i, i + 5) });
  return { embeds: [embed], ...(components.length ? { components } : {}) };
}

export class DiscordProvider implements Provider {
  readonly client: DiscordClient;

  constructor(token: string, transport: DiscordFetch = fetch) {
    this.client = new DiscordClient(token, transport);
  }

  accepts(address: string) {
    return parseDiscordAddress(address) !== null;
  }

  async send(address: string, text: string, idempotencyKey: string, card?: Card): Promise<DeliveryResult> {
    if (!this.accepts(address)) return { status: "failed", code: "invalid_destination" };
    try {
      const rich = card && cardMessage(card);
      if (rich) {
        const sent = await this.client.post(address, rich, idempotencyKey);
        // Only a refused message is followed by the plain text: nothing was posted.
        if (sent.status !== 400 || "code" in sent) return deliveryResult(sent);
      }
      if (card) console.error(JSON.stringify({ event: "discord_card_rejected" }));
      // flags 4: no link previews, as the other providers.
      return deliveryResult(await this.client.post(address, { content: Array.from(text).slice(0, 2000).join(""), flags: 4 }, idempotencyKey));
    } catch {
      return { status: "retry", code: "discord_transport", delay: 60_000 };
    }
  }

  async health() {
    try {
      return (await this.client.json("GET", "/users/@me")).status === 200;
    } catch {
      return false;
    }
  }
}
