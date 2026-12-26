import { describe, expect, test } from "vitest";
import { EmailProvider, emailSender } from "../packages/providers/email/index.ts";

const from = "Notifications <notification@example.com>";
function provider(answer: () => Response) {
  const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const transport = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body && JSON.parse(String(init.body)) });
    return answer();
  }) as typeof fetch;
  return { calls, email: new EmailProvider("re_test_key", from, transport) };
}

describe("email destinations", () => {
  test("mails the title as the subject and the rest as the body, once per delivery", async () => {
    const { calls, email } = provider(() => Response.json({ id: "1" }));
    expect(await email.send("ops@example.com", "【Sample・監視】障害\n\nWeb\n　停止", "delivery-1")).toEqual({ status: "sent" });
    expect(calls[0]).toMatchObject({
      headers: { "idempotency-key": "delivery-1" },
      body: { from, to: ["ops@example.com"], subject: "【Sample・監視】障害", text: "Web\n　停止" }
    });
    await email.send("ops@example.com", "件名だけ", "delivery-2");
    expect(calls[1]!.body).toMatchObject({ subject: "件名だけ", text: "件名だけ" });
  });

  test("accepts exactly one plain address", async () => {
    const { calls, email } = provider(() => Response.json({}));
    for (const address of ["ops", "a@example.com,b@example.com", "Ops <ops@example.com>", "ops@example.com\nbcc@example.com"]) {
      expect(await email.send(address, "t", "k")).toEqual({ status: "failed", code: "invalid_destination" });
    }
    expect(calls).toHaveLength(0);
    expect(emailSender.test(from)).toBe(true);
    expect(emailSender.test("notification@example.com")).toBe(false);
  });

  test("retries what may pass and gives up on a refusal", async () => {
    const answer = async (status: number) => provider(() => new Response(null, { status })).email.send("ops@example.com", "t", "k");
    expect((await answer(429)).status).toBe("retry");
    expect((await answer(503)).status).toBe("retry");
    expect((await answer(422)).status).toBe("failed");
    expect((await provider(() => { throw new Error("network"); }).email.send("ops@example.com", "t", "k")).status).toBe("retry");
  });

  test("tells a sending-only key from a refused one", async () => {
    const health = (body: object, status: number) => provider(() => Response.json(body, { status })).email.health();
    expect(await health({ name: "restricted_api_key" }, 401)).toBe(true);
    expect(await health({ name: "validation_error" }, 401)).toBe(false);
  });
});
