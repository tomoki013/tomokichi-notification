import type { DeliveryResult, Provider } from "../../contracts/index.ts";

/** Resend is the only transport. A sender is `Name <address>` with a key that may send for its domain. */
export const resendKey = /^re_[A-Za-z0-9_]{16,200}$/;
export const emailSender = /^[^<>\r\n"]{1,60} <[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+>$/;
const mailbox = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/**
 * `EMAIL_API_KEY` + `EMAIL_FROM` is the provider `email`. A suffix adds a sender with its own key:
 * `EMAIL_API_KEY_SHOP` + `EMAIL_FROM_SHOP` is `email-shop`. Incomplete or invalid pairs are left out.
 */
export function emailSenders(env: object): Map<string, EmailProvider> {
  const values = env as Record<string, unknown>;
  const senders = new Map<string, EmailProvider>();
  for (const [name, from] of Object.entries(values)) {
    const suffix = /^EMAIL_FROM((?:_[A-Z0-9]+)*)$/.exec(name)?.[1];
    if (suffix === undefined) continue;
    const key = values[`EMAIL_API_KEY${suffix}`];
    if (typeof key !== "string" || typeof from !== "string" || !resendKey.test(key) || !emailSender.test(from)) continue;
    senders.set(`email${suffix.toLowerCase().replaceAll("_", "-")}`, new EmailProvider(key, from));
  }
  return senders;
}

/** Mails the plain text of a notification: its first line is the subject. */
export class EmailProvider implements Provider {
  readonly key: string;
  readonly from: string;
  readonly transport: typeof fetch;

  constructor(key: string, from: string, transport: typeof fetch = fetch) {
    this.key = key;
    this.from = from;
    this.transport = transport;
  }

  accepts(address: string) {
    return mailbox.test(address);
  }

  async send(address: string, text: string, idempotencyKey: string): Promise<DeliveryResult> {
    if (!this.accepts(address)) return { status: "failed", code: "invalid_destination" };
    const [subject = "", ...body] = text.split("\n");
    try {
      // Called detached: the Workers fetch refuses a foreign `this`.
      const { transport } = this;
      const response = await transport("https://api.resend.com/emails", {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${this.key}`,
          "content-type": "application/json",
          "idempotency-key": idempotencyKey
        },
        body: JSON.stringify({ from: this.from, to: [address], subject, text: body.join("\n").trim() || subject })
      });
      await response.body?.cancel();
      if (response.ok) return { status: "sent" };
      if (response.status === 429 || response.status >= 500) {
        return { status: "retry", code: "email_unavailable", delay: 60_000 };
      }
      return { status: "failed", code: "email_rejected" };
    } catch {
      // Resend drops a repeated key for 24 hours, so an unknown outcome is safe to retry.
      return { status: "retry", code: "email_transport", delay: 60_000 };
    }
  }

  /** A sending-only key can read nothing, so only a refused key is told apart. */
  async health() {
    try {
      const { transport } = this;
      const response = await transport("https://api.resend.com/domains", {
        redirect: "manual", signal: AbortSignal.timeout(5_000), headers: { authorization: `Bearer ${this.key}` }
      });
      return response.ok || (await response.text()).includes("restricted_api_key");
    } catch {
      return false;
    }
  }
}
