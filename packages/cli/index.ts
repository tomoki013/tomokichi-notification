import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { localDatabaseId } from "../../cloudflare.config.ts";
import { configKind, identifier, parseSetting, role } from "../contracts/index.ts";
import { digest } from "../core/crypto.ts";
import { audit, inlineSql, query, releaseDeferredDeliveries, retryDelivery, writeSetting, type Query } from "../core/sql.ts";
import { commands } from "../management/model.ts";
import { telegramCall, telegramSecret, telegramToken } from "../providers/telegram/index.ts";

const help = `Usage: pnpm admin [--remote] [--shared] [--persist-to path] <command>

  migrate
  bootstrap <operator> <provider> <account>
  operator-put <operator> <viewer|operator|admin|owner>
  account-link <operator> <provider> <account>
  account-revoke <provider> <account>
  config-put <kind> <id> <json-file|-> [expected-version]
  config-list <kind>
  destination-disable <id>
  service-register <service> <label> <destination> <publisher>
  service-key <service>
  service-key-revoke <service>
  failures
  retry <delivery-id>
  action-reconcile <job-id> <sent|failed>
  status [worker-origin]
  telegram-discover
  telegram-setup <public-worker-origin>
  telegram-check

D1 commands use local storage by default. --remote targets the D1 database whose ID is in
NOTIFICATION_D1_ID (the same variable cloudflare.config.ts deploys with). --shared uses
shared-migrations and the notification_hub_migrations table for a D1 shared with other features. Config writes accept JSON from a file or standard input.
Telegram commands read TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from the environment.
service-key prints the newly generated key once.`;

const { values: options, positionals: [command, ...args] } = parseArgs({
  allowPositionals: true,
  options: {
    remote: { type: "boolean" }, shared: { type: "boolean" },
    "persist-to": { type: "string" }, help: { type: "boolean" }
  }
});
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
function databaseId() {
  const id = process.env.NOTIFICATION_D1_ID;
  if (!options.remote) return id ?? localDatabaseId;
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("Set NOTIFICATION_D1_ID to the target D1 database ID for --remote.");
  }
  return id;
}
const target = [
  ...(options.remote ? [] : ["--local"]),
  ...(options["persist-to"] ? ["--persist-to", options["persist-to"]] : [])
];
const migrations = options.shared
  ? ["--dir", "shared-migrations", "--table", "notification_hub_migrations"]
  : ["--dir", "migrations"];
const cfEnv = { ...process.env, CF_QUIET: "1" };
const safeAccount = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/);
const actor = "cli";

function cf(argv: string[]) {
  try {
    return execFileSync(pnpm, ["exec", "cf", ...argv], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: cfEnv
    });
  } catch {
    throw new Error("D1 command failed. Check the selected environment, migration and Cloudflare credentials.");
  }
}

// One D1 batch (a single transaction); each statement gets its own result.
function execute(statements: Query[]) {
  const batch = JSON.stringify(statements.map(statement => ({ sql: inlineSql(statement) })));
  const raw = cf(["d1", "raw", databaseId(), ...target, "--batch", batch]);
  const result = JSON.parse(raw) as { results: { columns: string[]; rows: unknown[][] }; success: boolean }[];
  return result.map(({ results: { columns, rows }, success }) => ({
    success,
    results: rows.map(row => Object.fromEntries(columns.map((column, i) => [column, row[i]])))
  }));
}

function write(statements: Query[], operation: string, item: string, release?: Query | null) {
  const result = execute([
    ...statements, audit(actor, operation, item, Date.now()), query("SELECT changes() AS applied"), ...(release ? [release] : [])
  ]);
  if (result[statements.length + 1]?.results[0]?.applied !== 1) throw new Error("No change applied. Check the target, permissions and expected version.");
}

function need(length: number, max = length) {
  if (args.length < length || args.length > max) throw new Error("Incorrect argument count. See --help.");
}

function id(value: string) {
  const result = identifier.safeParse(value);
  if (!result.success) throw new Error("Invalid identifier.");
  return result.data;
}

function account(provider: string, value: string) {
  const valid = provider === "telegram" ? /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
    : safeAccount.safeParse(value).success;
  if (!valid) throw new Error("Invalid account identifier.");
  return value;
}

function origin(value: string, local = false) {
  const parsed = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.origin !== value.replace(/\/$/, "") ||
    (parsed.protocol !== "https:" && !(local && loopback && parsed.protocol === "http:"))) {
    throw new Error("Supply the Worker origin with HTTPS.");
  }
  return parsed.origin;
}

async function telegram(method: string, input: object = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !telegramToken.test(token)) throw new Error("Invalid or missing TELEGRAM_BOT_TOKEN.");
  const result = await telegramCall(token, method, input);
  if (!result?.ok) throw new Error(`Telegram rejected ${method} or could not be reached.`);
  return result.result;
}

async function main() {
  if (!command || options.help) {
    console.log(help);
    return;
  }
  if (options.remote && options["persist-to"]) throw new Error("--persist-to is for local mode.");
  switch (command) {
    case "migrate": {
      need(0);
      const result = spawnSync(pnpm, ["exec", "cf", "d1", "migrations", "apply", databaseId(), ...migrations, ...target],
        { stdio: "inherit", env: cfEnv });
      if (result.status !== 0) throw new Error("Migration failed.");
      break;
    }
    case "bootstrap": {
      need(3);
      const operator = id(args[0]);
      const provider = id(args[1]);
      const external = account(provider, args[2]);
      write([
        query(`INSERT INTO notification_hub_operators(id,role) SELECT ?,'owner' WHERE NOT EXISTS (
          SELECT 1 FROM notification_hub_operators WHERE role='owner'
        ) AND NOT EXISTS (SELECT 1 FROM notification_hub_accounts WHERE provider=? AND external_id=?)
        ON CONFLICT DO NOTHING`, operator, provider, external),
        query("INSERT INTO notification_hub_accounts(provider,external_id,operator_id) SELECT ?,?,? WHERE changes()>0", provider, external, operator)
      ], "bootstrap", operator);
      break;
    }
    case "operator-put": {
      need(2);
      const operator = id(args[0]);
      const parsed = role.safeParse(args[1]);
      if (!parsed.success) throw new Error("Invalid role.");
      write([query(`INSERT INTO notification_hub_operators(id,role)
        SELECT ?,? WHERE EXISTS (SELECT 1 FROM notification_hub_operators WHERE role='owner')
        ON CONFLICT(id) DO UPDATE SET role=excluded.role,enabled=1
        WHERE notification_hub_operators.role<>'owner' OR excluded.role='owner' OR EXISTS (
          SELECT 1 FROM notification_hub_operators o JOIN notification_hub_accounts a ON a.operator_id=o.id
          WHERE o.role='owner' AND o.enabled=1 AND o.id<>excluded.id
        )`, operator, parsed.data)], "operator_put", operator);
      break;
    }
    case "account-link": {
      need(3);
      const operator = id(args[0]);
      const provider = id(args[1]);
      write([query(`INSERT INTO notification_hub_accounts(provider,external_id,operator_id)
        SELECT ?,?,id FROM notification_hub_operators WHERE id=? ON CONFLICT DO NOTHING`, provider, account(provider, args[2]), operator)],
      "account_link", operator);
      break;
    }
    case "account-revoke": {
      need(2);
      const provider = id(args[0]);
      const external = account(provider, args[1]);
      write([query(`DELETE FROM notification_hub_accounts WHERE provider=? AND external_id=? AND (
        NOT EXISTS (SELECT 1 FROM notification_hub_operators WHERE id=notification_hub_accounts.operator_id AND role='owner' AND enabled=1)
        OR EXISTS (SELECT 1 FROM notification_hub_accounts a JOIN notification_hub_operators o ON o.id=a.operator_id
          WHERE o.role='owner' AND o.enabled=1 AND (a.provider<>? OR a.external_id<>?))
      )`, provider, external, provider, external)], "account_revoke", provider);
      break;
    }
    case "config-put": {
      need(3, 4);
      const kind = configKind.safeParse(args[0]);
      if (!kind.success) throw new Error("Invalid config kind.");
      const item = id(args[1]);
      if (kind.data === "settings" && item !== "global") throw new Error("Use global for settings.");
      const source = readFileSync(args[2] === "-" ? 0 : args[2], "utf8");
      let value;
      try {
        value = parseSetting(kind.data, JSON.parse(source));
      } catch {
        throw new Error("Config validation failed.");
      }
      const version = args[3] === undefined ? undefined : Number(args[3]);
      if (version !== undefined && (!/^\d+$/.test(args[3]) || !Number.isSafeInteger(version))) {
        throw new Error("Invalid expected version.");
      }
      write([writeSetting(kind.data, item, value, version)], "config_put", `${kind.data}/${item}`,
        releaseDeferredDeliveries(kind.data, item, Date.now()));
      break;
    }
    case "config-list": {
      need(1);
      const kind = configKind.safeParse(args[0]);
      if (!kind.success) throw new Error("Invalid config kind.");
      console.log(JSON.stringify(execute([query("SELECT id,version,value FROM notification_hub_settings WHERE kind=? ORDER BY id", kind.data)])[0].results));
      break;
    }
    case "destination-disable": {
      need(1);
      const item = id(args[0]);
      write([query(`UPDATE notification_hub_settings SET value=json_set(value,'$.enabled',json('false')),version=version+1
        WHERE kind='providers' AND id=? AND json_extract(value,'$.enabled')=1`, item)], "destination_disable", item, releaseDeferredDeliveries("providers", item, Date.now()));
      break;
    }
    case "service-register": {
      need(4);
      const service = id(args[0]);
      const destination = id(args[2]);
      const publisher = id(args[3]);
      const registration = parseSetting("services", { label: args[1], publisher });
      const route = parseSetting("routing", { label: registration.label, service, event: "*", destination });
      write([query(`INSERT INTO notification_hub_settings(kind,id,value)
        SELECT 'services',?,? FROM notification_hub_settings WHERE kind='providers' AND id=? AND json_extract(value,'$.enabled')=1
        UNION ALL
        SELECT 'routing',?,? FROM notification_hub_settings WHERE kind='providers' AND id=? AND json_extract(value,'$.enabled')=1`,
      service, JSON.stringify(registration), destination, service, JSON.stringify(route), destination)],
      "service_register", service);
      break;
    }
    case "service-key": {
      need(1);
      const service = id(args[0]);
      const key = randomBytes(32).toString("base64url");
      write([query(`INSERT INTO notification_hub_service_keys(service,digest)
        SELECT id,? FROM notification_hub_settings WHERE kind='services' AND id=?
        ON CONFLICT(service) DO UPDATE SET digest=excluded.digest`, await digest(key), service)], "service_key_rotate", service);
      console.log(key);
      break;
    }
    case "service-key-revoke": {
      need(1);
      const service = id(args[0]);
      write([query("DELETE FROM notification_hub_service_keys WHERE service=?", service)], "service_key_revoke", service);
      break;
    }
    case "failures": {
      need(0);
      const result = execute([
        query(`SELECT id,destination,status,attempts,error FROM notification_hub_deliveries
          WHERE status IN ('failed','uncertain','canceled') ORDER BY created_at DESC LIMIT 50`),
        query(`SELECT id,action_id,status,attempts,error FROM notification_hub_action_jobs
          WHERE status IN ('failed','uncertain','canceled') ORDER BY created_at DESC LIMIT 50`)
      ]);
      console.log(JSON.stringify({ deliveries: result[0].results, actions: result[1].results }));
      break;
    }
    case "retry": {
      need(1);
      if (!z.uuid().safeParse(args[0]).success) throw new Error("Invalid delivery ID.");
      const next = randomUUID();
      write([retryDelivery(args[0], next, Date.now())], "delivery_retry", args[0]);
      console.log(next);
      break;
    }
    case "action-reconcile": {
      need(2);
      if (!z.uuid().safeParse(args[0]).success || !["sent", "failed"].includes(args[1])) throw new Error("Invalid job ID or result.");
      write([query(`UPDATE notification_hub_action_jobs SET status=?,finished_at=?,error=NULL,reference=NULL
        WHERE status='uncertain' AND id=?`, args[1], Date.now(), args[0])], "action_reconcile", args[0]);
      break;
    }
    case "status": {
      need(0, 1);
      const [row] = execute([query("SELECT count(*) AS deliveries FROM notification_hub_deliveries WHERE status IN ('pending','sending')")]);
      if (args[0]) {
        const response = await fetch(origin(args[0], !options.remote) + "/health", {
          redirect: "error", signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error("Worker health check failed.");
        await response.body?.cancel();
      }
      console.log(JSON.stringify({ database: "ok", ...(args[0] ? { worker: "ok" } : {}), counts: row.results }));
      break;
    }
    case "telegram-discover": {
      need(0);
      const updates = z.array(z.object({
        message: z.object({
          chat: z.object({ id: z.number(), type: z.string() }),
          from: z.object({ id: z.number(), is_bot: z.boolean() })
        }).optional()
      })).parse(await telegram("getUpdates", { allowed_updates: ["message"], limit: 20 }));
      const accounts = updates.flatMap(({ message }) => message?.chat.type === "private" &&
        !message.from.is_bot && message.from.id === message.chat.id ? [message.from.id] : []);
      console.log(JSON.stringify([...new Set(accounts)]));
      break;
    }
    case "telegram-setup": {
      need(1);
      const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
      if (!secret || !telegramSecret.test(secret)) throw new Error("Invalid or missing TELEGRAM_WEBHOOK_SECRET.");
      const base = origin(args[0]);
      await telegram("setMyCommands", {
        commands: Object.entries(commands).map(([name, description]) => ({ command: name, description }))
      });
      await telegram("setWebhook", {
        url: base + "/v1/telegram/webhook", secret_token: secret, allowed_updates: ["message", "callback_query"]
      });
      console.log("Telegram webhook configured.");
      break;
    }
    case "telegram-check": {
      need(0);
      await telegram("getMe");
      const result = z.object({ url: z.string(), pending_update_count: z.number() }).parse(await telegram("getWebhookInfo"));
      console.log(JSON.stringify({ bot: "ok", webhook: Boolean(result.url), pending: result.pending_update_count }));
      break;
    }
    default:
      throw new Error("Unknown command. See --help.");
  }
}

main().catch(error => {
  console.error(error instanceof z.ZodError ? "Invalid data." : error instanceof Error ? error.message : "Command failed.");
  process.exitCode = 1;
});
