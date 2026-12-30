import { identifier, parseSetting, ranks, type Job, type Role } from "../contracts/index.ts";
import { destinationIdentity, Notifications } from "../core/notifications.ts";
import { audit, permission, query, releaseDeferredDeliveries, retryDelivery, writeSetting, type Query } from "../core/sql.ts";
import type { Actor, Identity, Input, View } from "../interactions/index.ts";
import { commands, menu, open, type Choice, type Draft, type Mutation, type Screen, type SessionState } from "./model.ts";
import { Views } from "./views.ts";

export { commands } from "./model.ts";
export const sessionDuration = 600_000;

interface Session { token: string; expires_at: number; state: string }
const notice = (text: string): View => ({ text, buttons: [] });
const forbidden = "この操作に必要な権限がありません。";
const stale = "この画面は期限切れか更新済みです。/menu から開き直してください。";

function scopeOf(identity: Identity) {
  return JSON.stringify([identity.provider, identity.account, identity.conversation]);
}

export class Management {
  constructor(readonly notifications: Notifications, readonly views: Views) {}

  get db() {
    return this.notifications.db;
  }

  async handle(identity: Identity, input: Input, now = Date.now()): Promise<View> {
    if (!identity.private) return notice("管理操作は認可済みの個人チャットで行ってください。");
    const operator = await this.db.first<{ id: string; role: Role }>(`SELECT o.id,o.role
      FROM notification_hub_accounts a JOIN notification_hub_operators o ON o.id=a.operator_id
      WHERE a.provider=? AND a.external_id=? AND o.enabled=1`, identity.provider, identity.account);
    if (!operator) return notice("このアカウントは管理に登録されていません。");

    const actor: Actor = { ...identity, ...operator };
    const scope = scopeOf(actor);
    const session = await this.db.first<Session>("SELECT token,expires_at,state FROM notification_hub_sessions WHERE scope=?", scope);
    if (input.kind === "command") {
      const command = input.command === "start" || input.command === "cancel" ? "menu" : input.command;
      if (!Object.hasOwn(commands, command)) return notice("コマンドを確認するには /help を使用してください。");
      const draft = await this.views.show({ screen: command as keyof typeof commands }, actor, now);
      return this.display(actor, scope, session, draft, now);
    }
    if (!session || session.token !== input.token || session.expires_at <= now) return notice(stale);

    const state = JSON.parse(session.state) as SessionState;
    if (ranks[actor.role] < ranks[state.minimum ?? "viewer"]) return notice(forbidden);
    if (input.kind === "text") {
      if (!state.prompt) return notice(stale);
      const draft = await this.receiveInput(input.text, state.prompt, state.back, actor);
      return this.display(actor, scope, session, draft, now, state.minimum);
    }

    const choice = state.buttons[input.index];
    if (!choice) return notice(stale);
    if (choice.type === "confirm") return this.apply(actor, scope, session, choice.change, state.back, now);
    const draft = await this.next(choice, state.back, actor, now);
    return this.display(actor, scope, session, draft, now, state.minimum);
  }

  async next(choice: Exclude<Choice, { type: "confirm" }>, back: Screen, actor: Actor, now: number): Promise<Draft> {
    switch (choice.type) {
      case "open":
        return this.views.show(choice.to, actor, now);
      case "edit":
        if (ranks[actor.role] < ranks.admin) return { text: forbidden, buttons: [open("戻る", back)], back };
        return this.views.edit(choice.kind, choice.id);
      case "prepare":
        return this.confirm(choice.label, choice.change, back);
      case "reference":
        return {
          text: "業務操作の入力", buttons: [open("取消", back)], back, minimum: choice.minimum,
          prompt: { text: "サービス側の対象 ID（英数字・記号 -_.:、最大 100 字）を返信してください。期限は 10 分です。",
            form: choice }
        };
    }
  }

  confirm(label: string, change: Mutation, back: Screen): Draft {
    const minimum = this.minimum(change);
    return {
      text: `${label}\n確定しますか？`, back, minimum,
      buttons: [{ label: "確定", choice: { type: "confirm", change } }, open("取消", back)]
    };
  }

  minimum(change: Mutation): Role {
    switch (change.type) {
      case "setting":
      case "operator": return "admin";
      case "action": return change.minimum;
      default: return "operator";
    }
  }

  async receiveInput(text: string, form: NonNullable<SessionState["prompt"]>, back: Screen, actor: Actor): Promise<Draft> {
    const retry = (message: string): Draft => ({
      text: message, buttons: [open("取消", back)], back,
      minimum: form.type === "reference" ? form.minimum : "admin",
      prompt: { text: "入力の形式を確認して、もう一度返信してください。", form }
    });
    if (form.type === "reference") {
      const reference = text.trim();
      if (!/^[A-Za-z0-9._:-]{1,100}$/.test(reference)) return retry("対象 ID の形式が正しくありません。");
      return this.confirm("業務操作を実行", {
        type: "action", id: form.id, version: form.version, minimum: form.minimum, reference
      }, back);
    }
    if (ranks[actor.role] < ranks.admin) return { text: forbidden, buttons: [open("戻る", back)], back };
    if (text.length > 2400) return retry("入力が長すぎます。");
    const parts = form.id ? null : /^(\S+)\s+([\s\S]+)$/.exec(text.trim());
    const id = form.id ?? parts?.[1];
    if (!identifier.safeParse(id).success || !id) return retry("設定 ID と JSON を入力してください。");
    const entry = await this.db.config(form.kind, id);
    if ((entry?.version ?? 0) !== form.version) {
      return { text: "設定が変更されています。設定を開き直してください。", buttons: [open("戻る", back)], back, minimum: "admin" };
    }

    let value;
    try {
      const patch: unknown = JSON.parse(form.id ? text : parts?.[2] ?? "");
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return retry("JSON オブジェクトを入力してください。");
      const merged = { ...entry?.value, ...patch } as Record<string, unknown>;
      if (form.kind === "routing" && merged.template === null) delete merged.template;
      if (form.kind === "routing" && merged.variant === null) delete merged.variant;
      if (form.kind === "services" && merged.publisher === null) delete merged.publisher;
      value = parseSetting(form.kind, merged);
    } catch {
      return retry("設定の項目または形式が正しくありません。");
    }
    if (form.kind === "providers" && "provider" in value) {
      const provider = this.views.providers.get(value.provider);
      if (provider?.accepts && !provider.accepts(value.address)) return retry("配信先アドレスの形式が正しくありません。");
    }
    return this.confirm(`設定 ${id} を保存`, {
      type: "setting", kind: form.kind, id, version: form.version, value
    }, back);
  }

  transition(actor: Actor, scope: string, session: Session | null, draft: Draft, now: number, minimum?: Role) {
    const token = crypto.randomUUID();
    const state: SessionState = {
      buttons: draft.buttons.map(button => button.choice ?? null),
      back: draft.back,
      minimum: draft.minimum,
      prompt: draft.prompt?.form
    };
    const expiresAt = now + sessionDuration;
    const required = minimum && ranks[minimum] > ranks[draft.minimum ?? "viewer"] ? minimum : draft.minimum ?? "viewer";
    const guard = permission(actor, required);
    const expires = session && session.expires_at > now ? " AND expires_at>?" : "";
    const statement = session
      ? query(`UPDATE notification_hub_sessions SET token=?,expires_at=?,state=? WHERE scope=? AND token=?${expires} AND ${guard.sql}`,
        token, expiresAt, JSON.stringify(state), scope, session.token, ...(expires ? [now] : []), ...guard.values)
      : query(`INSERT INTO notification_hub_sessions(scope,token,expires_at,state) SELECT ?,?,?,? WHERE ${guard.sql}
        ON CONFLICT(scope) DO NOTHING`, scope, token, expiresAt, JSON.stringify(state), ...guard.values);
    const view: View = {
      text: draft.text,
      buttons: draft.buttons.map((button, index) => ({
        label: button.label, data: button.choice ? `${token}.${index}` : undefined, url: button.url
      })),
      prompt: draft.prompt && { token, text: draft.prompt.text }
    };
    return { statement, view };
  }

  async display(actor: Actor, scope: string, session: Session | null, draft: Draft, now: number, minimum?: Role) {
    const { statement, view } = this.transition(actor, scope, session, draft, now, minimum);
    return await this.db.run(statement.sql, ...statement.values) ? view : notice(stale);
  }

  async apply(actor: Actor, scope: string, session: Session, change: Mutation, back: Screen, now: number): Promise<View> {
    const minimum = this.minimum(change);
    if (ranks[actor.role] < ranks[minimum]) return notice(forbidden);
    const draft = { text: "確定しました。", buttons: [open("戻る", back), open("メニュー", menu)], back };
    const { statement, view } = this.transition(actor, scope, session, draft, now, minimum);
    // D1 batch runs atomically. changes() gates each mutation on the preceding session claim.
    const guard = query("changes()>0");
    const jobId = crypto.randomUUID();
    let writes: Query[];
    let job: Job | undefined;
    switch (change.type) {
      case "setting": {
        let value = parseSetting(change.kind, change.value);
        if (change.snoozeFor && "snoozeUntil" in value) value = { ...value, snoozeUntil: now + change.snoozeFor };
        writes = [writeSetting(change.kind, change.id, value, change.version, guard)];
        break;
      }
      case "notification": {
        const sql = change.operation === "resolve"
          ? "SET resolved_at=?,acknowledged_at=coalesce(acknowledged_at,?) WHERE id=? AND requires_action=1 AND resolved_at IS NULL"
          : "SET acknowledged_at=? WHERE id=? AND acknowledged_at IS NULL";
        writes = [query(`UPDATE notification_hub_notifications ${sql} AND ${guard.sql}`, now,
          ...(change.operation === "resolve" ? [now] : []), change.id)];
        break;
      }
      case "retry":
        writes = [retryDelivery(change.id, jobId, now, guard)];
        job = { kind: "delivery", id: jobId };
        break;
      case "operator": {
        const update = change.operation === "downgrade" ? "role='viewer'" : `enabled=${Number(change.operation === "enable")}`;
        const condition = change.operation === "downgrade" ? "role='operator'" : `enabled=${Number(change.operation === "disable")}`;
        writes = [query(`UPDATE notification_hub_operators SET ${update}
          WHERE id=? AND role IN ('viewer','operator') AND ${condition} AND ${guard.sql}`, change.id)];
        break;
      }
      case "test": {
        const target = await this.db.config("providers", change.id);
        if (!target?.value.enabled || target.version !== change.version) return notice("配信先を有効にしてから操作してください。");
        const identity = await destinationIdentity(target.value);
        writes = [
          query(`INSERT INTO notification_hub_notifications (id,service,event_id,fingerprint,kind,title,body,requires_action,created_at,acknowledged_at)
            SELECT ?,'_system',?,?,'test','テスト通知','通知基盤のテスト配信です。',0,?,?
            FROM notification_hub_settings WHERE kind='providers' AND id=? AND version=? AND ${guard.sql}`,
          jobId, jobId, jobId, now, now, change.id, change.version),
          query(`INSERT INTO notification_hub_deliveries(id,notification_id,destination,destination_identity,text,status,available_at,created_at)
            SELECT ?,id,?,?,'通知基盤のテスト配信です。','pending',?,? FROM notification_hub_notifications WHERE id=?`,
          jobId, change.id, identity, now, now, jobId)
        ];
        job = { kind: "delivery", id: jobId };
        break;
      }
      case "action":
        writes = [query(`INSERT INTO notification_hub_action_jobs
          (id,action_id,action_version,operator_id,provider,external_id,reference,status,available_at,created_at)
          SELECT ?,s.id,s.version,?,?,?,?,'pending',?,?
          FROM notification_hub_settings s JOIN notification_hub_settings svc ON svc.kind='services' AND svc.id=json_extract(s.value,'$.service')
          WHERE s.kind='actions' AND s.id=? AND s.version=? AND json_extract(s.value,'$.enabled')=1
            AND json_extract(svc.value,'$.enabled')=1 AND ${guard.sql}`,
        jobId, actor.id, actor.provider, actor.account, change.reference, now, now, change.id, change.version)];
        job = { kind: "action", id: jobId };
        break;
    }
    const target = change.type === "setting" ? `${change.kind}/${change.id}` : change.id;
    const operation = change.type === "notification" || change.type === "operator" ? change.operation : change.type;
    const release = change.type === "setting" ? releaseDeferredDeliveries(change.kind, change.id, now) : null;
    const results = await this.db.batch([
      statement, ...writes, audit(actor.id, operation, target, now), ...(release ? [release] : [])
    ]);
    if (!results[0]?.meta.changes) return notice(stale);
    if (!results[writes.length]?.meta.changes) return { ...view, text: "対象が更新されました。設定や一覧を開き直してください。" };
    if (job) await this.notifications.wake([job]);
    return { ...view, text: job ? "処理を受け付けました。履歴で結果を確認できます。" : view.text };
  }
}
