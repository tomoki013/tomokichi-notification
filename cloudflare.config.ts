import { readFileSync } from "node:fs";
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
// The hub's public address is optional too:
//   NOTIFICATION_HOST          a hostname in your Cloudflare zone, such as notify.example.com
//   NOTIFICATION_WORKERS_DEV   "false" once every sender and webhook uses NOTIFICATION_HOST
// The hub's optional Discord Bot (docs/DISCORD.md) takes two more:
//   NOTIFICATION_DISCORD_CONFIG   path to the JSON for DISCORD_CONFIG
//   NOTIFICATION_SERVICES         JSON {"BINDING":"worker"} for the Workers its commands reach
// Its backlog can be counted for a monitor:
//   NOTIFICATION_METRICS_DATASET  the Analytics Engine dataset to write to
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

function discord() {
  const path = env.NOTIFICATION_DISCORD_CONFIG;
  const services = JSON.parse(env.NOTIFICATION_SERVICES ?? "{}") as Record<string, string>;
  return {
    ...(path ? { DISCORD_CONFIG: bindings.text(JSON.stringify(JSON.parse(readFileSync(path, "utf8")))) } : {}),
    ...Object.fromEntries(Object.entries(services).map(([name, worker]) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name) || ["DB", "JOBS", "PUBLIC_ORIGIN", "METRICS"].includes(name)) throw new Error(`Invalid binding ${name}`);
      const [service, exportName] = worker.split("#");
      return [name, bindings.worker({ worker: service!, ...(exportName ? { exportName } : {}) })];
    })),
  };
}

export const hub = {
  worker: {
    name: env.NOTIFICATION_WORKER_NAME ?? "notification-hub",
    compatibilityDate: "2026-12-05",
    entrypoint: "apps/worker/src/entrypoint.ts",
    previewUrls: false,
    ...(env.NOTIFICATION_HOST ? { domains: [env.NOTIFICATION_HOST] } : {}),
    // Said outright: with a domain set, leaving it out would turn it off.
    workersDev: env.NOTIFICATION_WORKERS_DEV !== "false",
    observability,
    triggers: [triggers.scheduled({ schedule: "* * * * *" }), consumer],
    env: {
      // Migrations live in ./migrations (`pnpm admin migrate`).
      DB: bindings.d1({
        name: env.NOTIFICATION_D1_NAME ?? "notification-hub",
        id: env.NOTIFICATION_D1_ID ?? localDatabaseId,
      }),
      JOBS: bindings.queue({ name: queue }),
      // The hub registers its Telegram webhook under this address itself.
      ...(env.NOTIFICATION_HOST ? { PUBLIC_ORIGIN: bindings.text(`https://${env.NOTIFICATION_HOST}`) } : {}),
      ...(env.NOTIFICATION_METRICS_DATASET
        ? { METRICS: bindings.analyticsEngineDataset({ name: env.NOTIFICATION_METRICS_DATASET }) } : {}),
      ...discord(),
    },
  },
};

// The runtime types in .cloudflare/types come from this union; worker-env.d.ts
// narrows the global Env to the hub's bindings (the gateway types its own env).
export default defineConfig(({ mode }) => (mode === "gateway" ? gateway : hub));
