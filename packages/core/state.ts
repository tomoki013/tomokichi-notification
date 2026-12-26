import type { z } from "zod";
import type { Database } from "./db.ts";

/** Small values the hub keeps for itself between runs. */
export async function readState<T>(db: Database, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const row = await db.first<{ value: string }>("SELECT value FROM notification_hub_state WHERE key=?", key);
  if (!row) return null;
  const parsed = schema.safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : null;
}

export async function writeState(db: Database, key: string, value: unknown, now: number) {
  await db.run(`INSERT INTO notification_hub_state(key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, key, JSON.stringify(value), now);
}
