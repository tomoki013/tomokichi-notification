import type { Database } from "./db.ts";

const day = 86_400_000;

/**
 * How far delivery is behind: seconds since the oldest item was due, how many
 * are due, and how many were given up on within a day. A snoozed item is not
 * due, so it is not behind. Numbers only, no destination and no text.
 */
export async function backlog(db: Database, now = Date.now()): Promise<[oldestSeconds: number, waiting: number, failed: number]> {
  const row = await db.first<{ waiting: number; since: number | null; failed: number }>(`WITH due AS (
      SELECT available_at FROM notification_hub_deliveries WHERE status='pending' AND available_at<=?1
      UNION ALL SELECT available_at FROM notification_hub_action_jobs WHERE status='pending' AND available_at<=?1
    ) SELECT count(*) AS waiting, min(available_at) AS since,
      (SELECT count(*) FROM notification_hub_deliveries WHERE status IN ('failed','uncertain') AND finished_at>=?2)
      + (SELECT count(*) FROM notification_hub_action_jobs WHERE status IN ('failed','uncertain') AND finished_at>=?2) AS failed
    FROM due`, now, now - day);
  return [row?.since == null ? 0 : Math.max(0, now - row.since) / 1_000, row?.waiting ?? 0, row?.failed ?? 0];
}
