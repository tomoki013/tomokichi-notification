import { event, identifier, type NotificationEvent } from "../contracts/index.ts";
import { readJson } from "../contracts/http.ts";

export class NotificationError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Notification endpoint returned HTTP ${status}`);
    this.status = status;
  }
}

export class NotificationClient {
  readonly endpoint: URL;
  readonly key: string;
  readonly transport: typeof fetch;

  constructor(base: string, service: string, key: string, transport: typeof fetch = fetch) {
    this.key = key;
    this.transport = transport;
    this.endpoint = new URL(`/v1/events/${identifier.parse(service)}`, base);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.endpoint.hostname);
    if (this.endpoint.username || this.endpoint.password ||
      (this.endpoint.protocol !== "https:" && !(loopback && this.endpoint.protocol === "http:"))) {
      throw new Error("The notification endpoint requires HTTPS");
    }
  }

  async publish(input: NotificationEvent, signal?: AbortSignal): Promise<{ id: string }> {
    // Called on its own: Workers refuse a global fetch that is called as a method.
    const { transport } = this;
    const response = await transport(this.endpoint, {
      method: "POST", redirect: "manual", signal: signal ?? AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" },
      body: JSON.stringify(event.parse(input))
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new NotificationError(response.status);
    }
    const data = await readJson(response, 4096) as { id?: unknown };
    if (typeof data?.id !== "string") throw new Error("Invalid notification response");
    return { id: data.id };
  }
}
