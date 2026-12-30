import { actionRole, ranks, type Connections, type Provider, type Role } from "../contracts/index.ts";
import type { Actor } from "../interactions/index.ts";
import { Database, type Config } from "../core/db.ts";
import { commands, editExamples, menu, open, pageSize, prepare,
  type Command, type ConfigScreen, type Draft, type Screen } from "./model.ts";

interface Notification {
  id: string; service: string; kind: string; title: string; body: string;
  acknowledged_at: number | null; resolved_at: number | null; requires_action: number;
}
interface Delivery { id: string; destination: string; status: string; attempts: number; error: string | null; retry: string | null }
interface ActionJob { id: string; action_id: string; status: string; attempts: number; error: string | null }
interface Operator { id: string; role: Role; enabled: number }

const pending = "(acknowledged_at IS NULL OR (requires_action=1 AND resolved_at IS NULL))";
const statusLabels: Record<string, string> = {
  pending: "待機中", sending: "処理中", sent: "完了",
  failed: "失敗", uncertain: "成否不明", canceled: "停止"
};
const deliverySelect = `SELECT d.id,d.destination,d.status,d.attempts,d.error,
  (SELECT id FROM notification_hub_deliveries WHERE retry_of=d.id) AS retry FROM notification_hub_deliveries d`;
const stamp = (time: number) => new Date(time).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const short = (value: string) => Array.from(value.replace(/[\r\n]/g, " ")).slice(0, 35).join("");
const detail = (text: string, back: Screen, buttons: Draft["buttons"] = [], minimum?: Role): Draft =>
  ({ text, buttons: [...buttons, open("戻る", back)], back, minimum });

function pagination(paged: Extract<Screen, { screen: Command | "actionHistory" }>, page: number, count: number): Draft["buttons"] {
  const buttons = [];
  if (page > 0) buttons.push(open("前へ", { ...paged, page: page - 1 }));
  if (count > pageSize) buttons.push(open("次へ", { ...paged, page: page + 1 }));
  buttons.push(open("メニュー", menu));
  return buttons;
}

export class Views {
  constructor(readonly db: Database, readonly providers: ReadonlyMap<string, Provider>, readonly connections: Connections) {}

  async show(to: Screen, actor: Actor, now: number): Promise<Draft> {
    const page = "page" in to ? to.page ?? 0 : 0;
    const offset = page * pageSize;
    const limit = pageSize + 1;
    const operation = ranks[actor.role] >= ranks.operator;
    const admin = ranks[actor.role] >= ranks.admin;
    switch (to.screen) {
      case "menu": {
        const start = new Date(now);
        start.setUTCHours(0, 0, 0, 0);
        const counts = await this.db.first<{ today: number; pending: number }>(`
          SELECT (SELECT count(*) FROM notification_hub_notifications WHERE created_at>=?) AS today,
          (SELECT count(*) FROM notification_hub_notifications WHERE ${pending}) AS pending`, start.getTime());
        const available: Command[] = ["notifications", "pending", "history", "failed", "status", "help"];
        if (operation) available.push("actions", "test");
        if (admin) available.push("routing", "providers", "services", "templates", "operators", "audit", "settings");
        return {
          text: `運営メニュー\n本日（UTC） ${counts?.today ?? 0} 件 / 未確認・未対応 ${counts?.pending ?? 0} 件`,
          buttons: available.map(screen => open(commands[screen], { screen })), back: menu
        };
      }
      case "help": {
        const available = (Object.keys(commands) as Command[]).filter(command =>
          admin || (!(["routing", "providers", "services", "templates", "operators", "audit", "settings"].includes(command))
            && (!["test", "actions"].includes(command) || operation)));
        return detail(["操作は /menu から始められます。入力画面では専用の案内に返信してください。/cancel で中止できます。",
          ...available.map(command => `/${command}  ${commands[command]}`)].join("\n"), menu);
      }
      case "notifications":
      case "pending": {
        const rows = await this.db.all<Notification>(`SELECT id,title,service,kind,requires_action,acknowledged_at,resolved_at
          FROM notification_hub_notifications ${to.screen === "pending" ? `WHERE ${pending}` : ""}
          ORDER BY created_at DESC,id LIMIT ? OFFSET ?`, limit, offset);
        return this.list(to, page, rows, row => open(short(row.title), { screen: "notification", id: row.id, origin: to.screen }));
      }
      case "notification": {
        const row = await this.db.first<Notification>("SELECT * FROM notification_hub_notifications WHERE id=?", to.id);
        const back: Screen = { screen: to.origin ?? "notifications" };
        if (!row) return detail("通知が見つかりません。", back);
        const states = await this.db.all<{ status: string; count: number }>(
          "SELECT status,count(*) AS count FROM notification_hub_deliveries WHERE notification_id=? GROUP BY status", row.id);
        const buttons = [];
        if (operation && !row.acknowledged_at) buttons.push(prepare("確認済みにする",
          { type: "notification", id: row.id, operation: "acknowledge" }));
        if (operation && row.requires_action && !row.resolved_at) buttons.push(prepare("対応済みにする",
          { type: "notification", id: row.id, operation: "resolve" }));
        return detail([
          row.title, `${row.service} / ${row.kind}`, row.body,
          row.acknowledged_at ? "確認済み" : "未確認",
          ...(row.requires_action ? [row.resolved_at ? "対応済み" : "未対応"] : []),
          states.length ? states.map(state => `${statusLabels[state.status]} ${state.count}`).join(" / ") : "配信予定なし"
        ].filter(Boolean).join("\n"), back, buttons);
      }
      case "history":
      case "failed": {
        const rows = await this.db.all<Delivery>(`${deliverySelect}
          ${to.screen === "failed" ? "WHERE d.status IN ('failed','uncertain','canceled')" : ""}
          ORDER BY d.created_at DESC,d.rowid DESC LIMIT ? OFFSET ?`, limit, offset);
        return this.list(to, page, rows, row => open(`${row.destination} / ${statusLabels[row.status]}`,
          { screen: "delivery", id: row.id, origin: to.screen }));
      }
      case "delivery": {
        const row = await this.db.first<Delivery>(`${deliverySelect} WHERE d.id=?`, to.id);
        const back: Screen = { screen: to.origin ?? "history" };
        if (!row) return detail("配信記録が見つかりません。", back);
        const canRetry = operation && ["failed", "uncertain", "canceled"].includes(row.status) && !row.retry;
        const retryLabel = row.status === "uncertain" ? "重複の可能性を承知して再送" : "再送";
        const buttons = canRetry ? [prepare(retryLabel, { type: "retry", id: row.id })] : [];
        if (row.retry) buttons.push(open("再送先の記録", { ...to, id: row.retry }));
        return detail([row.destination, statusLabels[row.status], `試行 ${row.attempts} 回`, row.error].filter(Boolean).join("\n"),
          back, buttons);
      }
      case "actionHistory": {
        if (!operation) return detail("この操作に必要な権限がありません。", menu);
        const rows = await this.db.all<ActionJob>(`SELECT id,action_id,status,attempts,error FROM notification_hub_action_jobs
          ${admin ? "" : "WHERE operator_id=?"} ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`,
        ...(admin ? [] : [actor.id]), limit, offset);
        return this.list(to, page, rows, row => open(`${row.action_id} / ${statusLabels[row.status]}`,
          { screen: "actionJob", id: row.id }), admin ? "admin" : "operator");
      }
      case "actionJob": {
        const back: Screen = { screen: "actionHistory" };
        if (!operation) return detail("この操作に必要な権限がありません。", menu);
        const row = await this.db.first<ActionJob>(`SELECT id,action_id,status,attempts,error FROM notification_hub_action_jobs
          WHERE id=? ${admin ? "" : "AND operator_id=?"}`, to.id, ...(admin ? [] : [actor.id]));
        if (!row) return detail("操作記録が見つかりません。", back, [], "operator");
        return detail([row.action_id, statusLabels[row.status], `試行 ${row.attempts} 回`, row.error]
          .filter(Boolean).join("\n"), back, [], admin ? "admin" : "operator");
      }
      case "routing":
      case "providers":
      case "services":
      case "templates":
      case "actions": {
        if (!admin && (to.screen !== "actions" || !operation)) {
          return detail("この操作に必要な権限がありません。", menu);
        }
        const rows = to.screen === "actions" && !admin
          ? (await this.db.all<{ id: string; version: number; value: string }>(`SELECT id,version,value FROM notification_hub_settings
            WHERE kind='actions' AND json_extract(value,'$.enabled')=1
              AND coalesce(json_extract(value,'$.minimumRole'),'operator')='operator'
            ORDER BY id LIMIT ? OFFSET ?`, limit, offset)).map(row => ({
            ...row, value: JSON.parse(row.value) as Config<"actions">["value"]
          }))
          : await this.db.configs(to.screen, offset, limit);
        const kind = to.screen;
        const result = this.list(to, page, rows, row => open(short(row.value.label), {
          screen: "config", kind, id: row.id
        }), admin ? "admin" : "operator");
        if (admin) result.buttons.unshift({ label: "新規作成", choice: { type: "edit", kind: to.screen } });
        if (to.screen === "actions") result.buttons.unshift(open("業務操作履歴", { screen: "actionHistory" }));
        return result;
      }
      case "config":
        return this.config(to.kind, to.id, actor, now);
      case "operators": {
        if (!admin) return detail("この操作に必要な権限がありません。", menu);
        const rows = await this.db.all<Operator>("SELECT id,role,enabled FROM notification_hub_operators ORDER BY id LIMIT ? OFFSET ?", limit, offset);
        return this.list(to, page, rows, row => open(`${row.id} / ${row.role}`, { screen: "operator", id: row.id }), "admin");
      }
      case "operator": {
        if (!admin) return detail("この操作に必要な権限がありません。", menu);
        const back: Screen = { screen: "operators" };
        const row = await this.db.first<Operator>("SELECT id,role,enabled FROM notification_hub_operators WHERE id=?", to.id);
        if (!row) return detail("運営者が見つかりません。", back, [], "admin");
        const buttons = [];
        if (ranks[row.role] < ranks.admin) {
          buttons.push(prepare(row.enabled ? "無効化" : "有効化",
            { type: "operator", id: row.id, operation: row.enabled ? "disable" : "enable" }));
          if (row.role === "operator") buttons.push(prepare("Viewer に変更", { type: "operator", id: row.id, operation: "downgrade" }));
        }
        return detail(`${row.id} / ${row.role}\n${row.enabled ? "有効" : "無効"}\n登録・権限昇格・外部アカウント変更は CLI で行います。`,
          back, buttons, "admin");
      }
      case "audit": {
        if (!admin) return detail("この操作に必要な権限がありません。", menu);
        const rows = await this.db.all<{ actor: string; operation: string; target: string; created_at: number }>(
          "SELECT actor,operation,target,created_at FROM notification_hub_audit ORDER BY id DESC LIMIT ? OFFSET ?", limit, offset);
        return {
          text: ["監査ログ", ...rows.slice(0, pageSize).map(row =>
            `${stamp(row.created_at)}  ${row.actor}  ${row.operation}  ${row.target}`)].join("\n"),
          back: menu, buttons: pagination(to, page, rows.length), minimum: "admin"
        };
      }
      case "status": {
        const [counts, health] = await Promise.all([
          this.db.first<{ pending: number; failed: number }>(`SELECT
            count(*) FILTER (WHERE status IN ('pending','sending')) AS pending,
            count(*) FILTER (WHERE status IN ('failed','uncertain')) AS failed FROM notification_hub_deliveries`),
          Promise.all([...this.providers].map(async ([id, provider]) => {
            const ok = await provider.health().catch(() => false);
            return `${id}  ${ok ? "接続可能" : "応答なし"}`;
          }))
        ]);
        return detail(["システム状態", "D1  応答あり",
          `配信待機・処理中 ${counts?.pending ?? 0} 件 / 失敗・成否不明 ${counts?.failed ?? 0} 件`, ...health].join("\n"), menu);
      }
      case "test": {
        if (!operation) return detail("この操作に必要な権限がありません。", menu);
        const rows = await this.db.configs("providers", offset, limit);
        return this.list(to, page, rows, row => prepare(short(row.value.label), { type: "test", id: row.id, version: row.version }), "operator");
      }
      case "settings": {
        if (!admin) return detail("この操作に必要な権限がありません。", menu);
        const entry = await this.db.config("settings", "global");
        const value = entry?.value ?? { enabled: true, snoozeUntil: 0 };
        const change = (enabled: boolean, snoozeFor?: number) => ({
          type: "setting", kind: "settings", id: "global", version: entry?.version ?? 0,
          value: { enabled, snoozeUntil: 0 }, snoozeFor
        } as const);
        return detail(`配信 ${value.enabled ? "有効" : "停止中"}\nスヌーズ ${value.snoozeUntil > now ? stamp(value.snoozeUntil) : "なし"}`,
          menu, [
            prepare("配信を再開", change(true)),
            prepare("1 時間スヌーズ", change(true, 3_600_000)),
            prepare("配信を停止", change(false))
          ], "admin");
      }
    }
  }

  list<T>(to: Extract<Screen, { screen: Command | "actionHistory" }>, page: number, rows: T[],
    button: (row: T) => Draft["buttons"][number], minimum?: Role): Draft {
    const label = to.screen === "actionHistory" ? "業務操作履歴" : commands[to.screen];
    return {
      text: `${label}  ${page + 1} ページ${rows.length ? "" : "\n対象はありません。"}`,
      buttons: [...rows.slice(0, pageSize).map(button), ...pagination(to, page, rows.length)],
      back: menu, minimum
    };
  }

  async config(kind: ConfigScreen, id: string, actor: Actor, now: number): Promise<Draft> {
    const back: Screen = { screen: kind };
    const admin = ranks[actor.role] >= ranks.admin;
    if (!admin && (kind !== "actions" || ranks[actor.role] < ranks.operator)) {
      return detail("この操作に必要な権限がありません。", menu);
    }
    const entry = await this.db.config(kind, id);
    if (!entry || (!admin && !entry.value.enabled)) return detail("設定が見つかりません。", back);
    const buttons: Draft["buttons"] = [];
    const value = entry.value;
    let minimum: Role = admin ? "admin" : "operator";
    const lines = [value.label, `設定 ID  ${id}`, value.enabled ? "有効" : "無効"];
    if (admin) {
      buttons.push({ label: "編集", choice: { type: "edit", kind, id } },
        prepare(value.enabled ? "無効化" : "有効化", {
          type: "setting", kind, id, version: entry.version, value: { ...value, enabled: !value.enabled }
        }));
    }
    if ("destination" in value) {
      lines.push(`${value.service} / ${value.event} → ${value.destination}`, `テンプレート  ${value.template ?? "既定"}`,
        ...(value.variant ? [`送る版  ${value.variant}（付いていない通知は送らない）`] : []));
    }
    if ("provider" in value) {
      lines.push(`Provider  ${value.provider}`, `スヌーズ  ${value.snoozeUntil > now ? stamp(value.snoozeUntil) : "なし"}`);
      const snooze = (snoozeFor?: number) => ({
        type: "setting", kind, id, version: entry.version, value: { ...value, snoozeUntil: 0 }, snoozeFor
      } as const);
      buttons.push(prepare("1 時間スヌーズ", snooze(3_600_000)), prepare("スヌーズ解除", snooze()));
    }
    if ("text" in value) lines.push(value.text);
    if ("publisher" in value && value.publisher) lines.push(`連携元  ${[value.publisher].flat().join("、")}`);
    if ("mode" in value) {
      const service = await this.db.config("services", value.service);
      const connection = this.connections[value.service];
      lines.push(`連携サービス  ${value.service}`);
      if (!admin && (value.mode === "api" && ranks[actor.role] < ranks[value.minimumRole])) {
        return detail("この操作に必要な権限がありません。", back);
      }
      if (value.enabled && service?.value.enabled) {
        if (value.mode === "link" && connection?.adminUrl) {
          buttons.unshift({ label: "サービスの管理画面を開く", url: connection.adminUrl });
        }
        if (value.mode === "api") {
          const minimumRole = actionRole(this.connections, value);
          if (minimumRole && ranks[actor.role] >= ranks[minimumRole]) {
            if (ranks[minimumRole] > ranks[minimum]) minimum = minimumRole;
            buttons.unshift(value.referenceRequired
              ? { label: "業務操作を開始", choice: { type: "reference", id, version: entry.version, minimum: minimumRole } }
              : prepare("業務操作を実行", { type: "action", id, version: entry.version, minimum: minimumRole, reference: null }));
          }
        }
      }
    }
    return detail(lines.join("\n"), back, buttons, minimum);
  }

  async edit(kind: ConfigScreen, id?: string): Promise<Draft> {
    const back: Screen = id ? { screen: "config", kind, id } : { screen: kind };
    const entry = id ? await this.db.config(kind, id) : null;
    if (id && !entry) return detail("設定が見つかりません。", back, [], "admin");
    const clearableField = kind === "routing" ? "template・variant" : kind === "services" ? "publisher" : null;
    const instruction = id
      ? "変更する項目だけを JSON で返信してください。" +
        (clearableField ? ` ${clearableField} を null にすると設定を解除できます。` : "")
      : "設定 ID、空白、JSON の順に返信してください。";
    const example = id ? '{"label":"新しい表示名"}' : `example ${editExamples[kind]}`;
    return {
      ...detail(`${commands[kind]}の${id ? "編集" : "作成"}`, back, [], "admin"),
      prompt: { text: `${instruction}\n${example}\n期限は 10 分です。秘密情報は入力しないでください。`,
        form: { type: "setting", kind, id, version: entry?.version ?? 0 } }
    };
  }
}
