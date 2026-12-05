import type { ConfigKind, Role } from "../contracts/index.ts";

export const commands = {
  menu: "メインメニュー", notifications: "通知一覧", pending: "未確認・未対応",
  history: "配信履歴", failed: "配信失敗・再送", routing: "配信ルール", providers: "配信先",
  services: "連携サービス", templates: "テンプレート", actions: "業務操作", operators: "運営者・権限",
  audit: "監査ログ", status: "システム状態", test: "テスト通知", settings: "通知設定", help: "ヘルプ"
} as const;
export type Command = keyof typeof commands;
export const configCommands = ["routing", "providers", "services", "templates", "actions"] as const;
export type ConfigScreen = typeof configCommands[number];

export type Screen =
  | { screen: Command | "actionHistory"; page?: number }
  | { screen: "config"; kind: ConfigScreen; id: string }
  | { screen: "notification" | "delivery" | "operator" | "actionJob"; id: string; origin?: Command | "actionHistory" };

export type Mutation =
  | { type: "setting"; kind: ConfigKind; id: string; version: number; value: unknown; snoozeFor?: number }
  | { type: "notification"; id: string; operation: "acknowledge" | "resolve" }
  | { type: "retry"; id: string }
  | { type: "test"; id: string; version: number }
  | { type: "operator"; id: string; operation: "enable" | "disable" | "downgrade" }
  | { type: "action"; id: string; version: number; minimum: Role; reference: string | null };

export type Choice =
  | { type: "open"; to: Screen }
  | { type: "edit"; kind: ConfigScreen; id?: string }
  | { type: "prepare"; change: Mutation; label: string }
  | { type: "reference"; id: string; version: number; minimum: Role }
  | { type: "confirm"; change: Mutation };

export interface Prompt {
  text: string;
  form:
    | { type: "setting"; kind: ConfigScreen; id?: string; version: number }
    | { type: "reference"; id: string; version: number; minimum: Role };
}

export interface Draft {
  text: string;
  buttons: { label: string; choice?: Choice; url?: string }[];
  back: Screen;
  minimum?: Role;
  prompt?: Prompt;
}

export interface SessionState {
  buttons: (Choice | null)[];
  back: Screen;
  prompt?: Prompt["form"];
  minimum?: Role;
}

export const menu: Screen = { screen: "menu" };
export const open = (label: string, to: Screen): Draft["buttons"][number] => ({ label, choice: { type: "open", to } });
export const prepare = (label: string, change: Mutation): Draft["buttons"][number] => ({
  label, choice: { type: "prepare", change, label }
});
export const pageSize = 5;
export const editExamples: Record<ConfigScreen, string> = {
  providers: '{"label":"運用","provider":"telegram","address":"123456789","enabled":true}',
  routing: '{"label":"障害","service":"sample","event":"incident","destination":"ops","template":"plain"}',
  services: '{"label":"サンプル","enabled":true}',
  templates: '{"label":"基本","text":"{{title}}\\n{{body}}","enabled":true}',
  actions: '{"label":"確認","mode":"api","service":"sample","operation":"check","referenceRequired":true}'
};
