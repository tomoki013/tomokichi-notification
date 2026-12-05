import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { identifier } from "../../../packages/contracts/index.ts";
import { createNotifications } from "./index.ts";

export { default } from "./index.ts";

const grant = z.strictObject({ publisher: identifier });

/** Cloudflare's binding props identify the calling deployment. Public HTTP intake has its own credentials. */
export class EventPublisher extends WorkerEntrypoint<Env> {
  async publish(service: string, input: unknown) {
    const parsed = grant.safeParse(this.ctx.props);
    if (!parsed.success) return { status: "unauthorized" } as const;
    if (!identifier.safeParse(service).success) return { status: "invalid" } as const;
    return createNotifications(this.env).acceptFromPublisher(service, parsed.data.publisher, input);
  }
}
