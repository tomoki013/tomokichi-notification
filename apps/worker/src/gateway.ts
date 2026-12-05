import { handleQueue } from "./queue.ts";

export interface NotificationGatewayBinding {
  fetch(request: Request): Promise<Response>;
  processJob(body: unknown): Promise<void>;
  maintain(): Promise<void>;
}

type GatewayEnv = { NOTIFICATION_CORE: NotificationGatewayBinding };

export default {
  fetch(request: Request, env: GatewayEnv) {
    const path = new URL(request.url).pathname;
    const isHealth = request.method === "GET" && path === "/health";
    const isIntake = request.method === "POST" && (
      path === "/v1/telegram/webhook" ||
      /^\/v1\/(?:events|webhooks)\/[a-z0-9][a-z0-9._-]{0,63}$/.test(path)
    );
    if (!isHealth && !isIntake) return new Response("Not Found", { status: 404 });
    return env.NOTIFICATION_CORE.fetch(request);
  },
  async queue(batch: MessageBatch<unknown>, env: GatewayEnv) {
    await handleQueue(batch, body => env.NOTIFICATION_CORE.processJob(body));
  },
  async scheduled(_event: ScheduledController, env: GatewayEnv) {
    await env.NOTIFICATION_CORE.maintain();
  }
} satisfies ExportedHandler<GatewayEnv>;
