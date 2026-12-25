import { ranks, type ConfigKind, type Role, type Settings } from "../contracts/index.ts";
import type { Actor } from "../interactions/index.ts";

export type Value = string | number | null;
export type Query = { sql: string; values: Value[] };
export const query = (sql: string, ...values: Value[]): Query => ({ sql, values });

export function permission(actor: Pick<Actor, "id" | "provider" | "account">, minimum: Role): Query {
  const allowed = Object.keys(ranks).filter(role => ranks[role as Role] >= ranks[minimum]);
  return query(`EXISTS (SELECT 1 FROM notification_hub_accounts a JOIN notification_hub_operators o ON o.id=a.operator_id
    WHERE a.provider=? AND a.external_id=? AND o.id=? AND o.enabled=1
    AND o.role IN (${allowed.map(() => "?").join(",")}))`,
  actor.provider, actor.account, actor.id, ...allowed);
}

export function audit(actor: string, operation: string, target: string, now: number): Query {
  return query("INSERT INTO notification_hub_audit(actor,operation,target,created_at) SELECT ?,?,?,? WHERE changes() > 0",
    actor, operation, target, now);
}

export function writeSetting<K extends ConfigKind>(
  kind: K, id: string, value: Settings[K], version: number | undefined, guard = query("1")
): Query {
  if (version === 0) {
    return query(`INSERT INTO notification_hub_settings(kind,id,value) SELECT ?,?,? WHERE ${guard.sql}
      ON CONFLICT(kind,id) DO NOTHING`, kind, id, JSON.stringify(value), ...guard.values);
  }
  if (version === undefined) {
    return query(`INSERT INTO notification_hub_settings(kind,id,value) SELECT ?,?,? WHERE ${guard.sql}
      ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value, version=notification_hub_settings.version+1`,
    kind, id, JSON.stringify(value), ...guard.values);
  }
  return query(`UPDATE notification_hub_settings SET value=?,version=version+1 WHERE kind=? AND id=? AND version=? AND ${guard.sql}`,
    JSON.stringify(value), kind, id, version, ...guard.values);
}

export function releaseDeferredDeliveries(kind: ConfigKind, id: string, now: number): Query | null {
  if (kind !== "providers" && kind !== "settings") return null;
  const destination = kind === "providers" ? " AND destination=?" : "";
  return query(`UPDATE notification_hub_deliveries SET available_at=min(available_at,?)
    WHERE status='pending' AND error='snoozed' AND changes()>0${destination}`,
  now, ...(destination ? [id] : []));
}

export function retryDelivery(id: string, retryId: string, now: number, guard = query("1")): Query {
  return query(`INSERT INTO notification_hub_deliveries(id, notification_id, destination, destination_identity, text, card, status, available_at, retry_of, created_at)
    SELECT ?, notification_id, destination, destination_identity, text, card, 'pending', ?,id,?
    FROM notification_hub_deliveries WHERE id=? AND status IN ('failed','uncertain','canceled') AND ${guard.sql}
    ON CONFLICT DO NOTHING`, retryId, now, now, id, ...guard.values);
}

export function inlineSql(statement: Query): string {
  if (statement.sql.split("?").length !== statement.values.length + 1) throw new Error("Invalid SQL parameter count");
  let index = 0;
  return statement.sql.replace(/\?/g, () => {
    const value = statement.values[index++];
    if (value === null) return "NULL";
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value !== "string") throw new Error("Invalid SQL parameter");
    // Hex encoding also preserves quotes, NULs and line breaks in the SQL sent through the cf CLI.
    const hex = Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, "0")).join("");
    return `CAST(X'${hex}' AS TEXT)`;
  });
}
