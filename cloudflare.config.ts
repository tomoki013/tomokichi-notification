import { bindings, defineConfig, triggers } from "cf/config";

// Two Workers share this repository:
//   cf deploy                 → notification-hub (D1 owner: runtime, Queue, Cron)
//   cf deploy --mode gateway  → notification-gateway (public front for a shared D1)
//
// The checked-in values are local placeholders. A self-hosted deployment sets the
// real resource names through the environment instead of editing this file, so
// staging and production stay separate (see docs/SELF_HOSTING.md):
//   NOTIFICATION_WORKER_NAME, NOTIFICATION_D1_NAME, NOTIFICATION_D1_ID,
//   NOTIFICATION_QUEUE, NOTIFICATION_CORE_SERVICE (gateway only).
// The admin CLI reads NOTIFICATION_D1_ID too, so it targets the same database.
const env = process.env;
export const localDatabaseId = "00000000-0000-4000-8000-000000000000";
const queue = env.NOTIFICATION_QUEUE ?? "notification-hub-jobs";
const observability = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false },
  // Telegram Bot API puts its credential in the URL path.
  traces: { enabled: false },
};
const consumer = triggers.queue({ name: queue, maxBatchSize: 10, maxRetries: 3 });

export const gateway = {
  worker: {
    name: env.NOTIFICATION_WORKER_NAME ?? "notification-gateway",
    compatibilityDate: "2026-12-05",
    entrypoint: "apps/worker/src/gateway.ts",
    previewUrls: false,
    observability,
    triggers: [consumer],
    env: {
      NOTIFICATION_CORE: bindings.worker({
        worker: env.NOTIFICATION_CORE_SERVICE ?? "inquiry-core",
        exportName: "NotificationGateway",
        props: { caller: "notification-gateway" },
      }),
    },
  },
};

export const hub = {
  worker: {
    name: env.NOTIFICATION_WORKER_NAME ?? "notification-hub",
    compatibilityDate: "2026-12-05",
    entrypoint: "apps/worker/src/entrypoint.ts",
    previewUrls: false,
    observability,
    triggers: [triggers.scheduled({ schedule: "* * * * *" }), consumer],
    env: {
      // Migrations live in ./migrations (`pnpm admin migrate`).
      DB: bindings.d1({
        name: env.NOTIFICATION_D1_NAME ?? "notification-hub",
        id: env.NOTIFICATION_D1_ID ?? localDatabaseId,
      }),
      JOBS: bindings.queue({ name: queue }),
    },
  },
};

// The runtime types in .cloudflare/types come from this union; worker-env.d.ts
// narrows the global Env to the hub's bindings (the gateway types its own env).
export default defineConfig(({ mode }) => (mode === "gateway" ? gateway : hub));
