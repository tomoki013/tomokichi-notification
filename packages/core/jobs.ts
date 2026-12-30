import { actionRole, type Card, type Connections, type DeliveryResult, type Job, type Provider } from "../contracts/index.ts";
import { Database } from "./db.ts";
import { destinationIdentity } from "./notifications.ts";
import { permission } from "./sql.ts";

interface Lease { attempts: number; id: string }
interface Delivery extends Lease {
  destination: string;
  destination_identity: string;
  text: string;
  card: string | null;
}
interface Action extends Lease {
  action_id: string;
  action_version: number;
  operator_id: string;
  provider: string;
  external_id: string;
  reference: string | null;
}

const tables = { delivery: "notification_hub_deliveries", action: "notification_hub_action_jobs" } as const;
const maxAttempts = 5;
const leaseTime = 90_000;

export class Jobs {
  constructor(
    readonly db: Database,
    readonly providers: ReadonlyMap<string, Provider>,
    readonly connections: Connections,
    readonly transport: typeof fetch = fetch
  ) {}

  async run(job: Job, now = Date.now()) {
    const table = tables[job.kind];
    const lease = crypto.randomUUID();
    const claim = await this.db.first<Delivery | Action>(`UPDATE ${table}
      SET status='sending',lease=?,lease_until=?,attempts=attempts+1
      WHERE id=? AND status='pending' AND available_at<=? RETURNING *`, lease, now + leaseTime, job.id, now);
    if (!claim) return;

    const result = "destination" in claim ? await this.deliver(claim, now) : await this.action(claim);
    if ("defer" in result) {
      await this.db.run(`UPDATE notification_hub_deliveries SET status='pending',available_at=max(
        ?, coalesce((SELECT json_extract(value,'$.snoozeUntil') FROM notification_hub_settings WHERE kind='settings' AND id='global'),0),
        coalesce((SELECT json_extract(value,'$.snoozeUntil') FROM notification_hub_settings WHERE kind='providers' AND id=?),0)
      ), attempts=attempts-1,error='snoozed',lease=NULL,lease_until=NULL
        WHERE id=? AND lease=? AND status='sending'`, now + 60_000, result.defer, job.id, lease);
      return;
    }
    if (result.status === "retry" && claim.attempts < maxAttempts) {
      await this.db.run(`UPDATE ${table} SET status='pending',available_at=?,error=?,lease=NULL,lease_until=NULL
        WHERE id=? AND lease=? AND status='sending'`,
      now + Math.max(result.delay, 15_000 * 2 ** (claim.attempts - 1)), result.code, job.id, lease);
      return;
    }
    await this.db.run(`UPDATE ${table} SET status=?,error=?,finished_at=?,lease=NULL,lease_until=NULL
      ${job.kind === "action" ? ",reference=NULL" : ""}
      WHERE id=? AND lease=? AND status='sending'`, result.status === "retry" ? (job.kind === "action" ? "uncertain" : "failed") : result.status,
    result.status === "sent" ? null : result.code, now, job.id, lease);
  }

  async deliver(item: Delivery, now: number): Promise<DeliveryResult | { status: "canceled"; code: string } | { defer: string }> {
    const [global, target] = await Promise.all([
      this.db.config("settings", "global"), this.db.config("providers", item.destination)
    ]);
    if (!target?.value.enabled || item.destination_identity !== await destinationIdentity(target.value)) {
      return { status: "canceled", code: "destination_changed" };
    }
    if (global?.value.enabled === false) return { defer: item.destination };
    const snoozeUntil = Math.max(global?.value.snoozeUntil ?? 0, target.value.snoozeUntil);
    if (snoozeUntil > now) return { defer: item.destination };
    const provider = this.providers.get(target.value.provider);
    if (!provider) return { status: "failed", code: "provider_unavailable" };
    return item.card
      ? provider.send(target.value.address, item.text, item.id, JSON.parse(item.card) as Card)
      : provider.send(target.value.address, item.text, item.id);
  }

  async action(item: Action): Promise<DeliveryResult | { status: "canceled"; code: string }> {
    const action = await this.db.config("actions", item.action_id);
    if (!action || action.version !== item.action_version || !action.value.enabled || action.value.mode !== "api") {
      return { status: "canceled", code: "action_changed" };
    }
    const minimum = actionRole(this.connections, action.value);
    const connection = this.connections[action.value.service];
    if (!minimum || !connection?.endpoint || !connection.token) {
      return { status: "failed", code: "connection_unavailable" };
    }
    const guard = permission({
      id: item.operator_id, provider: item.provider, account: item.external_id
    }, minimum);
    const allowed = await this.db.first<{ ok: number }>(`SELECT 1 AS ok FROM notification_hub_settings
      WHERE kind='services' AND id=? AND json_extract(value,'$.enabled')=1 AND ${guard.sql}`,
    action.value.service, ...guard.values);
    if (!allowed) return { status: "canceled", code: "action_not_permitted" };

    try {
      // Called on its own: Workers refuse a global fetch that is called as a method.
      const { transport } = this;
      const response = await transport(connection.endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${connection.token}`,
          "idempotency-key": item.id
        },
        body: JSON.stringify({ operation: action.value.operation, reference: item.reference, operator: item.operator_id })
      });
      await response.body?.cancel();
      if (response.ok) return { status: "sent" };
      if (response.status >= 500 || [408, 429].includes(response.status)) {
        return { status: "retry", code: "action_transient", delay: 60_000 };
      }
      return { status: "failed", code: "action_rejected" };
    } catch {
      return { status: "retry", code: "action_transport", delay: 60_000 };
    }
  }

  async due(now = Date.now()): Promise<Job[]> {
    const due: Job[] = [];
    for (const kind of ["delivery", "action"] as const) {
      const table = tables[kind];
      await this.db.run(`UPDATE ${table} SET status='uncertain',error='lease_expired',finished_at=?,
        lease=NULL,lease_until=NULL ${kind === "action" ? ",reference=NULL" : ""}
        WHERE status='sending' AND lease_until<=?`, now, now);
      const rows = await this.db.all<{ id: string }>(
        `SELECT id FROM ${table} WHERE status='pending' AND available_at<=? ORDER BY available_at,id LIMIT 40`, now);
      due.push(...rows.map(row => ({ kind, id: row.id })));
    }
    return due;
  }
}
