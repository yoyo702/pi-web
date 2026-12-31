/**
 * Messages between the hub's page and a pi-web in one of its frames. They only
 * describe what is said; who may say it is checked by origin and window at both
 * ends. Both parsers return exactly the fields below, or null.
 */
export const HUB_SOURCE = "pi-web-hub";
export const HUB_PROTOCOL = 1;
/** Of texts shown to the user. */
export const MAX_HUB_TEXT = 4000;

export interface HubConversation { kind: "pi" | "claude" | "codex" | "terminal"; id: string; title: string }

export type ToMachine =
  | { type: "init"; machineId: string; visible: boolean; barProjects: string[]; barFull: boolean; machineName?: string }
  | { type: "open-project"; requestId: number; projectRoot: string; cwd: string; label: string; conversation?: HubConversation }
  | { type: "visibility"; visible: boolean }
  | { type: "bar"; barProjects: string[]; barFull: boolean; machineName?: string }
  | { type: "confirm-result"; requestId: number; ok: boolean }
  | { type: "prompt-result"; requestId: number; value: string | null }
  | { type: "can-unload"; requestId: number }
  | { type: "open-project-menu" };

export type ToHub =
  | { type: "ready"; version: string }
  | { type: "active"; projectRoot: string | null; cwd: string | null; label: string | null; dark: boolean; /** The one on screen, once it has an id. */ conversation?: HubConversation }
  | { type: "open-result"; requestId: number; ok: boolean; reason?: string }
  | { type: "toggle-bar"; projectRoot: string; cwd: string; label: string }
  /** 0–8 */
  | { type: "shortcut"; index: number }
  | { type: "confirm"; requestId: number; language?: string; message: string }
  | { type: "prompt"; requestId: number; language?: string; message: string; value: string }
  | { type: "unload-state"; requestId: number; dirty: boolean }
  | { type: "open-switcher" };

type Check = (value: unknown) => boolean;
/** For each message type, a check for each of its fields. */
type Shapes<Message extends { type: string }> = { [T in Message["type"]]: { [K in Exclude<keyof Extract<Message, { type: T }>, "type">]-?: Check } };

const string: Check = (value) => typeof value === "string";
const boolean: Check = (value) => typeof value === "boolean";
const text: Check = (value) => typeof value === "string" && value.length <= MAX_HUB_TEXT;
const path: Check = (value) => typeof value === "string" && value !== "";
const requestId: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
const orNull = (check: Check): Check => (value) => value === null || check(value);
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const barProjects: Check = (value) => Array.isArray(value) && value.every(path);

const conversation: Check = (value) => {
  if (!value || typeof value !== "object") return false;
  const { kind, id, title } = value as HubConversation;
  return ["pi", "claude", "codex", "terminal"].includes(kind) && path(id) && id.length <= 4096 && text(title);
};

const TO_MACHINE: Shapes<ToMachine> = {
  init: { machineId: string, visible: boolean, barProjects, barFull: boolean, machineName: optional(text) },
  "open-project": { requestId, projectRoot: path, cwd: path, label: string, conversation: optional(conversation) },
  visibility: { visible: boolean },
  bar: { barProjects, barFull: boolean, machineName: optional(text) },
  "confirm-result": { requestId, ok: boolean },
  "prompt-result": { requestId, value: orNull(string) },
  "can-unload": { requestId },
  "open-project-menu": {},
};

const language = optional((value) => typeof value === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(value));

const TO_HUB: Shapes<ToHub> = {
  ready: { version: string },
  active: { projectRoot: orNull(path), cwd: orNull(path), label: orNull(string), dark: boolean, conversation: optional(conversation) },
  "open-result": { requestId, ok: boolean, reason: optional(text) },
  "toggle-bar": { projectRoot: path, cwd: path, label: string },
  shortcut: { index: (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 8 },
  confirm: { requestId, message: text, language },
  prompt: { requestId, message: text, value: string, language },
  "unload-state": { requestId, dirty: boolean },
  "open-switcher": {},
};

function parse(value: unknown, shapes: Record<string, Record<string, Check>>): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.source !== HUB_SOURCE || candidate.protocol !== HUB_PROTOCOL || typeof candidate.type !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(shapes, candidate.type)) return null;
  const message: Record<string, unknown> = { type: candidate.type };
  for (const [field, check] of Object.entries(shapes[candidate.type])) {
    if (!check(candidate[field])) return null;
    if (candidate[field] !== undefined) message[field] = candidate[field];
  }
  return message;
}

export function parseToMachine(value: unknown): ToMachine | null {
  return parse(value, TO_MACHINE) as ToMachine | null;
}

export function parseToHub(value: unknown): ToHub | null {
  return parse(value, TO_HUB) as ToHub | null;
}

/** `message` as it is posted. */
export function hubMessage<Message extends ToMachine | ToHub>(message: Message) {
  return { source: HUB_SOURCE, protocol: HUB_PROTOCOL, ...message };
}
