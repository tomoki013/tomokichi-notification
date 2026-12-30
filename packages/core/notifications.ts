import { event, parseSetting, type Job } from "../contracts/index.ts";
import { digest, secretEquals } from "./crypto.ts";
import { Database } from "./db.ts";
import { query, type Query } from "./sql.ts";

const MAX_DESTINATIONS = 25;
export const defaultTemplate = "{{title}}\n{{body}}";

export function destinationIdentity(destination: { provider: string; address: string }) {
  return digest(JSON.stringify([destination.provider, destination.address]));
}

export class Notifications {
  constructor(readonly db: Database, readonly enqueue: (jobs: Job[]) => Promise<void>) {}

  async wake(jobs: Job[]) {
    if (!jobs.length) return;
    try {
      await this.enqueue(jobs);
    } catch {
      console.error(JSON.stringify({ event: "queue_wake_failed" }));
    }
  }

  async accept(service: string, key: string, input: unknown, now = Date.now()) {
    const stored = await this.db.first<{ digest: string }>(`SELECT k.digest FROM notification_hub_service_keys k
      JOIN notification_hub_settings s ON s.kind='services' AND s.id=k.service
      WHERE k.service=? AND json_extract(s.value,'$.enabled')=1`, service);
    if (!stored || !await secretEquals(await digest(key), stored.digest)) return { status: "unauthorized" } as const;
    const grant = query(`EXISTS (
      SELECT 1 FROM notification_hub_service_keys k JOIN notification_hub_settings s ON s.kind='services' AND s.id=k.service
      WHERE k.service=? AND k.digest=? AND json_extract(s.value,'$.enabled')=1
    )`, service, stored.digest);
    return this.acceptAuthorized(service, input, grant, now);
  }

  async acceptFromPublisher(service: string, publisher: string, input: unknown, now = Date.now()) {
    const grant = query(`EXISTS (
      SELECT 1 FROM notification_hub_settings WHERE kind='services' AND id=?
      AND json_extract(value,'$.enabled')=1 AND EXISTS(SELECT 1 FROM json_each(notification_hub_settings.value,'$.publisher') p WHERE p.value=?)
    )`, service, publisher);
    if (!await this.db.first(`SELECT 1 WHERE ${grant.sql}`, ...grant.values)) return { status: "ignored" } as const;
    const result = await this.acceptAuthorized(service, input, grant, now);
    return result.status === "unauthorized" ? { status: "ignored" } as const : result;
  }

  private async acceptAuthorized(service: string, input: unknown, grant: Query, now: number) {
    const parsed = event.safeParse(input);
    if (!parsed.success) return { status: "invalid" } as const;
    const item = parsed.data;
    const fingerprint = await digest(JSON.stringify(item));
    const previous = () => this.db.first<{ id: string; fingerprint: string }>(
      `SELECT id,fingerprint FROM notification_hub_notifications WHERE service=? AND event_id=? AND ${grant.sql}`,
      service, item.id, ...grant.values);
    const existing = await previous();
    if (existing) return existing.fingerprint === fingerprint
      ? { status: "accepted", id: existing.id } as const
      : { status: "conflict" } as const;

    const variants = JSON.stringify(Object.keys(item.variants ?? {}));
    const routes = await this.db.all<{ destination: string; target: string; template: string | null; variant: string | null }>(`
      SELECT json_extract(r.value,'$.destination') AS destination, d.value AS target, t.value AS template,
        json_extract(r.value,'$.variant') AS variant
      FROM notification_hub_settings r
      JOIN notification_hub_settings d ON d.kind='providers' AND d.id=json_extract(r.value,'$.destination')
      LEFT JOIN notification_hub_settings t ON t.kind='templates' AND t.id=json_extract(r.value,'$.template')
        AND json_extract(t.value,'$.enabled')=1
      WHERE r.kind='routing' AND json_extract(r.value,'$.enabled')=1
        AND json_extract(d.value,'$.enabled')=1
        AND json_extract(r.value,'$.service') IN (?, '*')
        AND json_extract(r.value,'$.event') IN (?, '*')
        AND (json_extract(r.value,'$.template') IS NULL OR t.id IS NOT NULL)
        AND (json_extract(r.value,'$.variant') IS NULL OR json_extract(r.value,'$.variant') IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (
          SELECT 1 FROM notification_hub_settings x
          LEFT JOIN notification_hub_settings xt ON xt.kind='templates' AND xt.id=json_extract(x.value,'$.template')
            AND json_extract(xt.value,'$.enabled')=1
          WHERE x.kind='routing' AND x.id<r.id AND json_extract(x.value,'$.enabled')=1
            AND json_extract(x.value,'$.destination')=d.id
            AND json_extract(x.value,'$.service') IN (?, '*')
            AND json_extract(x.value,'$.event') IN (?, '*')
            AND (json_extract(x.value,'$.template') IS NULL OR xt.id IS NOT NULL)
            AND (json_extract(x.value,'$.variant') IS NULL OR json_extract(x.value,'$.variant') IN (SELECT value FROM json_each(?)))
        )
      ORDER BY r.id LIMIT ?`, service, item.kind, variants, service, item.kind, variants, MAX_DESTINATIONS + 1);
    if (routes.length > MAX_DESTINATIONS) return { status: "routing_limit" } as const;

    const id = crypto.randomUUID();
    const jobs: Job[] = [];
    const statements = [query(`INSERT INTO notification_hub_notifications
      (id,service,event_id,fingerprint,kind,title,body,requires_action,created_at)
      SELECT ?,?,?,?,?,?,?,?,? WHERE ${grant.sql} ON CONFLICT(service,event_id) DO NOTHING`,
    id, service, item.id, fingerprint, item.kind, item.title, item.body, Number(item.requiresAction), now,
    ...grant.values)];
    for (const route of routes) {
      const target = parseSetting("providers", JSON.parse(route.target));
      const template = route.template ? parseSetting("templates", JSON.parse(route.template)).text : defaultTemplate;
      const told = route.variant ? item.variants?.[route.variant] : item;
      // The query above already left these out; never fall back to the full news.
      if (!told) continue;
      const fields = { title: told.title, body: told.body, kind: item.kind, service };
      const rendered = template.replace(/\{\{(title|body|kind|service)\}\}/g,
        (_, field: "title" | "body" | "kind" | "service") => fields[field]);
      const delivery = crypto.randomUUID();
      const text = Array.from(rendered.trim() || told.title).slice(0, 1800).join("");
      // An operator's own template decides the wording, so it replaces the card too.
      const card = told.card && !route.template ? JSON.stringify(told.card) : null;
      jobs.push({ kind: "delivery", id: delivery });
      statements.push(query(`INSERT INTO notification_hub_deliveries(id,notification_id,destination,destination_identity,text,card,status,available_at,created_at)
        SELECT ?,id,?,?,?,?,'pending',?,? FROM notification_hub_notifications WHERE id=?`,
      delivery, route.destination, await destinationIdentity(target), text, card, now, now, id));
    }
    const [insert] = await this.db.batch(statements);
    if (!insert?.meta.changes) {
      const winner = await previous();
      if (!winner) return { status: "unauthorized" } as const;
      return winner.fingerprint === fingerprint
        ? { status: "accepted", id: winner.id } as const
        : { status: "conflict" } as const;
    }
    await this.wake(jobs);
    return { status: "accepted", id } as const;
  }
}
