import { z } from "zod";
import { digest } from "../../core/crypto.ts";
import type { Database } from "../../core/db.ts";
import { readState, writeState } from "../../core/state.ts";
import { telegramCall, telegramSecret, telegramToken } from "./index.ts";

const syncState = z.object({ hash: z.string(), at: z.number(), ok: z.boolean() });
const retryAfterFailure = 10 * 60_000;

/** What `/` offers in Telegram, and where Telegram sends updates. */
export function webhookCalls(origin: string, secret: string, commands: Record<string, string>) {
  return [
    ["setMyCommands", {
      commands: Object.entries(commands).map(([command, description]) => ({ command, description })),
    }],
    ["setWebhook", {
      url: `${origin}/v1/telegram/webhook`, secret_token: secret, allowed_updates: ["message", "callback_query"],
    }],
  ] as const;
}

/**
 * Points the Bot's webhook at this hub's own hostname, so moving the hub needs
 * nobody to handle the token. It runs from the schedule and calls Telegram only
 * when the hostname, commands or secrets changed, or ten minutes after a failure.
 */
export async function syncTelegram(
  env: { PUBLIC_ORIGIN?: string; TELEGRAM_BOT_TOKEN?: string; TELEGRAM_WEBHOOK_SECRET?: string },
  db: Database, commands: Record<string, string>, transport: typeof fetch = fetch, now = Date.now(),
) {
  const { PUBLIC_ORIGIN: origin, TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret } = env;
  if (!origin || !token || !telegramToken.test(token) || !secret || !telegramSecret.test(secret)) {
    return "unconfigured" as const;
  }
  const calls = webhookCalls(origin, secret, commands);
  const hash = await digest(JSON.stringify([await digest(token), calls]));
  const previous = await readState(db, "telegram.sync", syncState);
  if (previous?.hash === hash && (previous.ok || now - previous.at < retryAfterFailure)) return "current" as const;

  let ok = true;
  for (const [method, data] of calls) {
    const result = await telegramCall(token, method, data, transport);
    if (result?.ok) continue;
    ok = false;
    console.error(JSON.stringify({ event: "telegram_sync_failed", method, code: result?.error_code ?? null }));
  }
  await writeState(db, "telegram.sync", { hash, at: now, ok }, now);
  return ok ? "synced" as const : "failed" as const;
}
