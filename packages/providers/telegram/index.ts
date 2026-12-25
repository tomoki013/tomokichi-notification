import { z } from "zod";
import type { Card, DeliveryResult, Provider } from "../../contracts/index.ts";
import { readJson } from "../../contracts/http.ts";
import { parseTextCommand, renderView, type Input, type InteractionAdapter, type View } from "../../interactions/index.ts";

export const telegramToken = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/;
export const telegramSecret = /^[A-Za-z0-9_-]{32,256}$/;

const apiResponse = z.object({
  ok: z.boolean(),
  error_code: z.number().int().optional(),
  parameters: z.object({ retry_after: z.number().int().positive().optional() }).optional(),
  result: z.unknown().optional()
});

export async function telegramCall(token: string, method: string, data: object, transport: typeof fetch = fetch) {
  if (!telegramToken.test(token)) return null;
  try {
    const response = await transport(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000)
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return null;
    }
    const parsed = apiResponse.safeParse(await readJson(response, 65_536));
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escape = (text: string) => text.replace(/[&<>"]/g, character => entities[character]!);

/** The HTML of a Telegram rich message. Everything a service sent is escaped. */
export function cardHtml(card: Card): string {
  const row = ({ label, value }: Card["sections"][number]["rows"][number]) => value === undefined
    ? `<tr><td colspan="2">${escape(label)}</td></tr>`
    : `<tr><td>${escape(label)}</td><td align="right"><b>${escape(value)}</b></td></tr>`;
  return [
    `<h2>${escape(card.title)}</h2>`,
    ...(card.subtitle ? [`<p><b>${escape(card.subtitle)}</b></p>`] : []),
    ...card.sections.flatMap(({ heading, rows, note }) => [
      `<h4>${escape(heading)}</h4>`,
      ...(note ? [`<p>${escape(note)}</p>`] : []),
      ...(rows.length ? [`<table bordered striped>${rows.map(row).join("")}</table>`] : [])
    ])
  ].join("");
}

export class TelegramProvider implements Provider {
  readonly token: string;
  readonly transport: typeof fetch;

  constructor(token: string, transport: typeof fetch = fetch) {
    this.token = token;
    this.transport = transport;
  }

  accepts(address: string): boolean {
    return /^-?[1-9]\d{0,15}$/.test(address) && Number.isSafeInteger(Number(address));
  }

  async send(address: string, text: string, _idempotencyKey?: string, card?: Card): Promise<DeliveryResult> {
    if (!this.accepts(address)) return { status: "failed", code: "invalid_destination" };
    if (card) {
      const rich = await this.sendCard(address, card);
      // Only a definite refusal is followed by the plain text: after an unknown
      // outcome a second message could be a duplicate.
      if (rich.status !== "failed") return rich;
      console.error(JSON.stringify({ event: "telegram_card_rejected" }));
    }
    return this.result(await telegramCall(this.token, "sendMessage", {
      chat_id: address, text, protect_content: true, link_preview_options: { is_disabled: true }
    }, this.transport));
  }

  private async sendCard(address: string, card: Card) {
    const buttons = card.links.map(({ label, url }) => [{ text: label, url, style: "primary" }]);
    return this.result(await telegramCall(this.token, "sendRichMessage", {
      chat_id: address, protect_content: true,
      rich_message: { html: cardHtml(card), skip_entity_detection: true },
      ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {})
    }, this.transport));
  }

  private result(result: Awaited<ReturnType<typeof telegramCall>>): DeliveryResult {
    if (result?.ok) return { status: "sent" };
    if (result?.error_code === 429) return {
      status: "retry", code: "telegram_rate_limited",
      delay: Math.min(86_400, result.parameters?.retry_after ?? 60) * 1000
    };
    if (result?.error_code && result.error_code < 500) return { status: "failed", code: "telegram_rejected" };
    return { status: "uncertain", code: "telegram_delivery_unknown" };
  }

  async health() {
    return (await telegramCall(this.token, "getMe", {}, this.transport))?.ok === true;
  }
}

const account = z.object({ id: z.number().int().safe().positive(), is_bot: z.boolean() });
const chat = z.object({ id: z.number().int().safe(), type: z.string() });
const message = z.object({ message_id: z.number().int().safe().positive(), chat });
const updateSchema = z.object({
  update_id: z.number().int().safe().nonnegative(),
  message: message.extend({
    from: account.optional(), text: z.string().max(4096).optional(),
    reply_to_message: z.object({ from: account.optional(), text: z.string().optional() }).optional()
  }).optional(),
  callback_query: z.object({
    id: z.string().max(160), from: account, message: message.optional(), data: z.string().max(64).optional()
  }).optional()
});

interface Context { chat: string; callback?: string; deleteMessage?: number }
const marker = /^入力コード ([0-9a-f-]{36})\n/;
const buttonData = /^([0-9a-f-]{36})\.(\d{1,2})$/;

export class TelegramInteraction implements InteractionAdapter<unknown, Context> {
  readonly token: string;
  readonly transport: typeof fetch;

  constructor(token: string, transport: typeof fetch = fetch) {
    this.token = token;
    this.transport = transport;
  }

  parse(raw: unknown) {
    const update = updateSchema.safeParse(raw);
    if (!update.success) return null;
    const { message, callback_query: callback, update_id } = update.data;
    const from = callback?.from ?? message?.from;
    const conversation = callback?.message?.chat ?? message?.chat;
    if (!from || from.is_bot || !conversation) return null;
    const identity = {
      provider: "telegram", account: String(from.id), conversation: String(conversation.id),
      private: conversation.type === "private" && from.id === conversation.id
    };
    const context: Context = { chat: identity.conversation, callback: callback?.id };

    let input: Input | null = null;
    if (callback?.data) {
      const result = buttonData.exec(callback.data);
      if (result?.[1]) input = { kind: "button", token: result[1], index: Number(result[2]) };
    } else if (message?.text) {
      const reply = message.reply_to_message;
      const botId = this.token.split(":", 1)[0];
      const match = reply?.from?.is_bot && String(reply.from.id) === botId && reply.text && marker.exec(reply.text);
      input = match && match[1] ? { kind: "text", token: match[1], text: message.text } : parseTextCommand(message.text);
      if (input?.kind === "text") context.deleteMessage = message.message_id;
    }
    return input && { identity, input, context, receipt: String(update_id) };
  }

  async acknowledge(context: Context) {
    if (context.callback) await telegramCall(this.token, "answerCallbackQuery", { callback_query_id: context.callback }, this.transport);
  }

  async respond(context: Context, view: View) {
    const rendered = renderView(view, { buttons: true, links: true, replyInput: true });
    const rows = [];
    for (let i = 0; i < rendered.buttons.length; i += 2) {
      rows.push(rendered.buttons.slice(i, i + 2).map(button => button.url
        ? { text: button.label, url: button.url }
        : { text: button.label, callback_data: button.data }));
    }
    const base = { chat_id: context.chat, protect_content: true, link_preview_options: { is_disabled: true } };
    const display = await telegramCall(this.token, "sendMessage", {
      ...base, text: rendered.text, reply_markup: rows.length ? { inline_keyboard: rows } : undefined
    }, this.transport);
    if (rendered.prompt) {
      await telegramCall(this.token, "sendMessage", {
        ...base, text: `入力コード ${rendered.prompt.token}\n${rendered.prompt.text}`, reply_markup: { force_reply: true }
      }, this.transport);
    }
    if (!display?.ok) console.error(JSON.stringify({ event: "telegram_response_failed" }));
  }

  async cleanInput(context: Context) {
    if (context.deleteMessage !== undefined) {
      await telegramCall(this.token, "deleteMessage", {
        chat_id: context.chat, message_id: context.deleteMessage
      }, this.transport);
    }
  }
}
