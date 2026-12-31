// Other machines of the Hub, for Bots. The machines do not know each other's address: the Hub tells each one
// which others there are (`directory`), and passes calls on. A call leaves over the status stream that the Hub
// keeps open to this machine anyway, and its answer comes back with a request (server/hub/bot-relay.cjs).
// All of it lives on globalThis, since the routes are bundled apart.
import { randomUUID } from "node:crypto";
import { HttpError } from "./http-error";
import type { BotMachine, BotMachineState, BotMachineView } from "./bot-types";

/** Nothing happened there as far as is known: the same call may be sent again. `sent` tells whether it left at all. */
export class PeerUnreachable extends HttpError {
  constructor(message: string, readonly sent = true) { super(503, message); }
}

const CALL_MS = 75_000;
/** A merge waits for Git and its hooks. Longer than the Hub's own limit, so that its answer comes first. */
const SLOW_MS = 390_000;
const SLOW = new Set(["merge", "discard", "service"]);
/** In bytes. The Hub ends the stream of a machine that sends more at once. */
const MAX_CALL = 900_000;
const RETRY = new Set([429, 502, 503, 504]);

interface Link { send(frame: object): void }
interface Call { link: Link; name: string; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Peers {
  /** By grant: one per Hub. */
  links: Map<string, Link>;
  directories: Map<string, BotMachineView[]>;
  calls: Map<string, Call>;
  listeners: Set<() => void>;
}
declare global { var __tianforgeBotPeers: Peers | undefined }
const peers = (): Peers => globalThis.__tianforgeBotPeers ??= { links: new Map(), directories: new Map(), calls: new Map(), listeners: new Set() };
const changed = () => { for (const listener of [...peers().listeners]) listener(); };

/** Called when a machine came, went, or has other projects. */
export function onPeersChanged(listener: () => void): () => void {
  peers().listeners.add(listener);
  return () => { peers().listeners.delete(listener); };
}

/** The Hub opened its status stream. Returns what to call when it ends. */
export function connectHub(grantId: string, send: (frame: object) => void): () => void {
  const link = { send }, { links, calls } = peers();
  links.set(grantId, link);
  changed();
  return () => {
    if (links.get(grantId) === link) links.delete(grantId);
    for (const [id, call] of calls) if (call.link === link) { end(id); call.reject(new PeerUnreachable(`和 Hub 的连接断了，不确定「${call.name}」有没有收到`)); }
    changed();
  };
}

const STATES: readonly BotMachineState[] = ["online", "offline", "too_old"];
export function setDirectory(grantId: string, value: unknown): void {
  const machines = (Array.isArray(value) ? value as Partial<BotMachineView>[] : []).flatMap((item): BotMachineView[] => typeof item?.id === "string" && typeof item.name === "string"
    ? [{ id: item.id, name: item.name, state: STATES.find((state) => state === item.state) ?? "offline",
      projects: (Array.isArray(item.projects) ? item.projects : []).filter((project) => typeof project?.projectRoot === "string" && typeof project.label === "string").map(({ projectRoot, label }) => ({ projectRoot, label })) }] : []);
  const { directories } = peers();
  if (JSON.stringify(directories.get(grantId)) === JSON.stringify(machines)) return;
  directories.set(grantId, machines);
  changed();
}

/** This machine left the Hub, or was taken out of it: what the Hub told is over. */
export function forgetHub(grantId: string): void {
  if (peers().directories.delete(grantId)) changed();
}

/** Every other machine, by name. Without its Hub each one is offline. */
export function botMachines(): BotMachineView[] {
  const { links, directories } = peers();
  return [...directories].flatMap(([grantId, machines]) => links.has(grantId) ? machines : machines.map((machine) => ({ ...machine, state: "offline" as const })))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A forwarded request must come over the Hub that owns this peer. */
export function ownsPeer(grantId: string, id: string): boolean {
  return peers().links.has(grantId) && !!peers().directories.get(grantId)?.some(m => m.id === id && m.state === "online");
}

/** Grants belong to the linked machine id. A reused name conveys no authority. */
export function findMachine(ref: BotMachine): BotMachineView | undefined {
  return botMachines().find(machine => machine.id === ref.id);
}
export const machineState = (ref: BotMachine): BotMachineState => findMachine(ref)?.state ?? "offline";

function end(id: string): Call | undefined {
  const call = peers().calls.get(id);
  peers().calls.delete(id);
  clearTimeout(call?.timer);
  return call;
}

/** Runs `op` on another machine. Throws PeerUnreachable, or the refusal of that machine. */
export function callMachine<T = unknown>(ref: BotMachine, op: string, input: object, timeout = SLOW.has(op) ? SLOW_MS : CALL_MS): Promise<T> {
  const machine = findMachine(ref);
  if (machine?.state === "too_old") return Promise.reject(new PeerUnreachable(`「${ref.name}」上的 TianForge 太旧，还不支持别的机器派活：更新并重启它`, false));
  const link = machine?.state === "online" ? [...peers().directories].filter(([, all]) => all.some(({ id }) => id === machine.id)).map(([grantId]) => peers().links.get(grantId)).find(Boolean) : undefined;
  if (!machine || !link) return Promise.reject(new PeerUnreachable(`「${ref.name}」现在连不上`, false));
  const id = randomUUID(), frame = { type: "bot_call", id, to: machine.id, op, input };
  if (Buffer.byteLength(JSON.stringify(frame)) > MAX_CALL) return Promise.reject(new HttpError(413, "内容太多，不能一次发给另一台机器"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { end(id); reject(new PeerUnreachable(`「${ref.name}」没有回应，不确定它有没有收到`)); }, timeout);
    timer.unref?.();
    peers().calls.set(id, { link, name: ref.name, timer, resolve: resolve as (value: unknown) => void, reject });
    link.send(frame);
  });
}

/** What the Hub brings back for a call: the machine's answer, or why there is none. */
export function answerCall({ id, status, body, error }: { id?: unknown; status?: unknown; body?: unknown; error?: unknown }): void {
  const call = typeof id === "string" ? end(id) : undefined;
  if (!call) return;
  if (status === 200) return call.resolve(body);
  const reason = (body as { error?: unknown } | null)?.error, message = `「${call.name}」：${typeof error === "string" ? error : typeof reason === "string" ? reason : `HTTP ${String(status)}`}`;
  call.reject(typeof status !== "number" || RETRY.has(status) ? new PeerUnreachable(message) : new HttpError(status, message));
}
