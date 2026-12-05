import { parseSetting, type ConfigKind, type Settings } from "../contracts/index.ts";
import type { Query } from "./sql.ts";

export interface Config<K extends ConfigKind> {
  id: string;
  version: number;
  value: Settings[K];
}

interface ConfigRow { id: string; version: number; value: string }

export class Database {
  constructor(readonly binding: D1Database) {}

  statement(sql: string, ...values: Query["values"]) {
    return this.binding.prepare(sql).bind(...values);
  }

  async first<T>(sql: string, ...values: Query["values"]) {
    return this.statement(sql, ...values).first<T>();
  }

  async all<T>(sql: string, ...values: Query["values"]) {
    return (await this.statement(sql, ...values).all<T>()).results;
  }

  async run(sql: string, ...values: Query["values"]) {
    return (await this.statement(sql, ...values).run()).meta.changes;
  }

  async batch(queries: Query[]) {
    return this.binding.batch(queries.map(item => this.statement(item.sql, ...item.values)));
  }

  async config<K extends ConfigKind>(kind: K, id: string): Promise<Config<K> | null> {
    const row = await this.first<ConfigRow>("SELECT id,version,value FROM notification_hub_settings WHERE kind=? AND id=?", kind, id);
    return row && { ...row, value: parseSetting(kind, JSON.parse(row.value)) };
  }

  async configs<K extends ConfigKind>(kind: K, offset: number, limit: number): Promise<Config<K>[]> {
    const rows = await this.all<ConfigRow>("SELECT id,version,value FROM notification_hub_settings WHERE kind=? ORDER BY id LIMIT ? OFFSET ?",
      kind, limit, offset);
    return rows.map(row => ({ ...row, value: parseSetting(kind, JSON.parse(row.value)) }));
  }
}
