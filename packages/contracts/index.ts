import { z } from "zod";

export const identifier = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
export const role = z.enum(["viewer", "operator", "admin", "owner"]);
export type Role = z.infer<typeof role>;
export const ranks: Record<Role, number> = { viewer: 0, operator: 1, admin: 2, owner: 3 };

const line = (max: number) => z.string().trim().min(1).max(max);
const cardUrl = z.url({ protocol: /^https$/ }).max(500).refine(value => {
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
});
/**
 * An optional layout of the same notification: headed tables and link buttons.
 * It is plain data, never markup. A provider that cannot draw it sends `title`
 * and `body` instead, so those must stand on their own.
 */
export const card = z.strictObject({
  title: line(120),
  subtitle: line(200).optional(),
  sections: z.array(z.strictObject({
    heading: line(120),
    rows: z.array(z.strictObject({ label: line(120), value: line(120).optional() })).max(30).default([]),
    note: line(300).optional()
  })).max(20).default([]),
  links: z.array(z.strictObject({ label: line(40), url: cardUrl })).max(6).default([])
}).refine(value => JSON.stringify(value).length <= 12_000);
export type Card = z.output<typeof card>;

export const event = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/),
  kind: identifier,
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().max(1200).default(""),
  requiresAction: z.boolean().default(false),
  card: card.optional(),
  /**
   * The same news told for other readers, by name. A route that names a variant
   * sends that one, and sends nothing when the event does not carry it.
   */
  variants: z.record(identifier, z.strictObject({
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().max(1200).default(""),
    card: card.optional()
  })).refine(value => Object.keys(value).length <= 4).optional()
});
export type NotificationEvent = z.input<typeof event>;

const label = z.string().trim().min(1).max(60);
const url = z.url({ protocol: /^https$/ }).refine(value => {
  const parsed = new URL(value);
  return !parsed.username && !parsed.password && !parsed.hash;
});
const enabled = z.boolean().default(true);

export const settings = {
  providers: z.strictObject({
    label, provider: identifier, address: z.string().trim().min(1).max(120), enabled,
    snoozeUntil: z.number().int().nonnegative().default(0)
  }),
  routing: z.strictObject({
    label, service: z.union([identifier, z.literal("*")]), event: z.union([identifier, z.literal("*")]),
    destination: identifier, template: identifier.optional(), variant: identifier.optional(), enabled
  }),
  templates: z.strictObject({
    label, text: z.string().trim().min(1).max(900).refine(text => {
      return !/\{\{|\}\}/.test(text.replace(/\{\{(?:title|body|kind|service)\}\}/g, ""));
    }), enabled
  }),
  services: z.strictObject({
    label, enabled,
    // Several, when more than one of your systems tells about the same service.
    publisher: z.union([identifier, z.array(identifier).min(1).max(10)]).optional()
  }),
  actions: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("link"), label, service: identifier, enabled }),
    z.strictObject({
      mode: z.literal("api"), label, service: identifier, enabled, operation: identifier,
      minimumRole: z.enum(["operator", "admin", "owner"]).default("operator"),
      referenceRequired: z.boolean().default(false)
    })
  ]),
  settings: z.strictObject({ enabled, snoozeUntil: z.number().int().nonnegative().default(0) })
};
export type Settings = { [K in keyof typeof settings]: z.output<(typeof settings)[K]> };
export const configKind = z.enum(["providers", "routing", "templates", "services", "actions", "settings"]);
export type ConfigKind = z.infer<typeof configKind>;

export function parseSetting<K extends ConfigKind>(kind: K, data: unknown): Settings[K] {
  return settings[kind].parse(data) as Settings[K];
}

export const connections = z.record(identifier, z.strictObject({
  endpoint: url.optional(),
  token: z.string().min(32).max(256).optional(),
  adminUrl: url.refine(value => !new URL(value).search).optional(),
  operations: z.record(identifier, z.enum(["operator", "admin", "owner"])).default({})
}).refine(value => Boolean(value.endpoint) === Boolean(value.token)));
export type Connections = z.infer<typeof connections>;

export function actionRole(registry: Connections, action: Extract<Settings["actions"], { mode: "api" }>) {
  if (!Object.hasOwn(registry, action.service)) return undefined;
  const connection = registry[action.service];
  if (!connection?.endpoint || !connection.token || !Object.hasOwn(connection.operations, action.operation)) return undefined;
  const floor = connection.operations[action.operation];
  return floor && ranks[floor] > ranks[action.minimumRole] ? floor : action.minimumRole;
}

export type DeliveryResult =
  | { status: "sent" }
  | { status: "failed" | "uncertain"; code: string }
  | { status: "retry"; code: string; delay: number };

export interface Provider {
  accepts?(address: string): boolean;
  send(address: string, text: string, idempotencyKey: string, card?: Card): Promise<DeliveryResult>;
  health(): Promise<boolean>;
}

export type Job = { kind: "delivery" | "action"; id: string };
