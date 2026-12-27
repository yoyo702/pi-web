import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIRequestContext, Frame, Page } from "@playwright/test";
import type { HubBotStatus, HubProjectStatus } from "../../lib/hub-status";
import type { HubState } from "../../lib/hub-shell";
import { createServer } from "./server";

const { startFakeMachine } = createRequire(__filename)("../../server/hub/fixtures/fake-machine.cjs") as {
  startFakeMachine(options?: { certificate?: object | null; port?: number }): Promise<FakeMachine>;
};

/** server/hub/fixtures/fake-machine.cjs, as far as it is used here. */
export interface FakeMachine {
  address: string;
  port: number;
  links: Set<string>;
  issued: { grantId: string; secret: string }[];
  dropConnections(): void;
  endStatusStreams(): void;
  /** Every session gets 401. */
  refuseSessions: boolean;
  /** Answers for the hub link endpoints instead, when set. */
  sessionAnswer: ((req: IncomingMessage, res: ServerResponse) => void) | null;
  accepted(method: string, url: string): number;
  setSummary(fields: { projects?: HubProjectStatus[]; bots?: HubBotStatus[]; other?: { working: number; approval: number } }): void;
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void): void;
  revoke(grantId: string): void;
  /** Path to the fields of its Git overview entry. */
  folders: Map<string, { changed: number; untracked: number }>;
  close(): Promise<void>;
}

/** What a machine's page below can be told, and what it knows. */
export interface FakePage {
  received: ({ type: string } & Record<string, unknown>)[];
  project: { projectRoot: string; cwd: string; label: string } | null;
  dirty: boolean;
  /** Clicks and back navigations that arrived in this page. */
  clicks: number;
  pops: number;
  /** Does not answer `can-unload`. */
  silent: boolean;
  /** Keeps `open-project` in `held` until `release()`. */
  hold: boolean;
  held: unknown[];
  release(): void;
  /** Project root to the reason for not opening it. */
  refuse: Record<string, string>;
  post(message: Record<string, unknown>): void;
  open(project: FakePage["project"]): void;
}

/** pi-web reduced to its side of the hub's messages. Like pi-web it opens its last project by itself and first says that none is open.
 * Like pi-web on phones it gives its sidebar a history entry (hooks/useMobileOverlayHistory.ts); "Choose session" closes the sidebar without taking that back.
 * `startDelay` in its localStorage: how many milliseconds that takes. `dirty` there: unsaved work from the start. */
const machinePage = (hub: string, dark: boolean, first: FakePage["project"]) => `<!doctype html><html><head><meta charset="utf-8"><title>machine</title>
<style>html{height:100%;background:${dark ? "#1a1a1a" : "#fff"};color:${dark ? "#ddd" : "#222"};font:14px system-ui}body{margin:0;padding:24px}</style></head><body>
<button id="switch">Switch project</button> <button id="show">Show sidebar</button>
<h1 id="project">No project</h1><input aria-label="Draft">
<div id="sidebar" role="region" aria-label="Sidebar" hidden><button id="choose">Choose session</button></div><script>
const hub = ${JSON.stringify(hub)};
const fake = window.fake = {
  received: [], project: null, dirty: Boolean(localStorage.getItem("dirty")), clicks: 0, pops: 0, silent: false, hold: false, held: [], refuse: {},
  post(message) { parent.postMessage({ source: "pi-web-hub", protocol: 1, ...message }, hub); },
  open(project) {
    fake.project = project;
    document.getElementById("project").textContent = project ? project.label : "No project";
    if (project) localStorage.setItem("project", JSON.stringify(project));
    fake.post({ type: "active", projectRoot: null, cwd: null, label: null, ...project, dark: ${dark} });
  },
  answer({ requestId, projectRoot, cwd, label }) {
    const reason = fake.refuse[projectRoot];
    if (reason) return fake.post({ type: "open-result", requestId, ok: false, reason });
    fake.post({ type: "open-result", requestId, ok: true });
    fake.open({ projectRoot, cwd, label });
  },
  release() { fake.hold = false; for (const message of fake.held.splice(0)) fake.answer(message); },
};
addEventListener("message", (event) => {
  if (event.source !== parent || event.origin !== hub) return;
  const message = event.data;
  fake.received.push(message);
  if (message.type === "open-project") { if (fake.hold) fake.held.push(message); else fake.answer(message); }
  if (message.type === "can-unload" && !fake.silent) fake.post({ type: "unload-state", requestId: message.requestId, dirty: fake.dirty });
});
document.addEventListener("click", () => { fake.clicks += 1; }, true);
const sidebar = document.getElementById("sidebar");
document.getElementById("switch").onclick = () => fake.post({ type: "open-switcher" });
document.getElementById("show").onclick = () => { history.pushState({ overlay: true }, ""); sidebar.hidden = false; };
document.getElementById("choose").onclick = () => { history.replaceState({ session: true }, ""); sidebar.hidden = true; };
addEventListener("popstate", () => { fake.pops += 1; sidebar.hidden = true; });
document.addEventListener("keydown", (event) => {
  const digit = /^Digit([1-9])$/.exec(event.code);
  if (event.ctrlKey && event.altKey && digit) fake.post({ type: "shortcut", index: Number(digit[1]) - 1 });
});
fake.post({ type: "ready", version: "1.0.0" });
fake.open(null);
setTimeout(() => { if (!fake.project) fake.open(JSON.parse(localStorage.getItem("project")) || ${JSON.stringify(first)}); }, Number(localStorage.getItem("startDelay")) || 30);
</script></body></html>`;

export const project = (projectRoot: string, label: string, fields: Partial<HubProjectStatus> = {}): HubProjectStatus =>
  ({ projectRoot, cwd: projectRoot, label, state: "idle", working: 0, approval: 0, failed: 0, ...fields });

/** Starts a fake machine that serves the page above, with `first` open at first. `port` starts one again that was closed. The page is only sent after `beforePage`. */
export async function startMachine({ dark = false, first = null, beforePage, ...options }: { certificate?: object | null; port?: number; dark?: boolean; first?: FakePage["project"]; beforePage?: () => Promise<void> } = {}): Promise<FakeMachine> {
  const machine = await startFakeMachine(options);
  machine.route("/", async (req, res) => {
    await beforePage?.();
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(machinePage(String(req.headers["x-pi-web-hub-origin"]), dark, first));
  });
  return machine;
}

export const HUB_PASSWORD = "hub-password";

/** A real hub in development mode with its own build folder and data, and these machines connected. Not started yet, so that `stop()` is at hand whatever happens then. */
export function createHub(port: number, firstMachinePort: number, machines: { name: string; address: string }[], dist = process.env.PI_WEB_E2E_HUB_DIST ?? ".next-hub-e2e", machineUI: "hub" | "remote" | "frames" = "remote") {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-e2e-hub-"));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "hub.json"), JSON.stringify({
    nextPort: firstMachinePort + machines.length,
    machines: machines.map(({ name, address }, index) => ({ id: name, name, address, port: firstMachinePort + index, grantId: "grant-1", secret: "secret-1", fingerprint: null, plainHttpAccepted: false })),
    bar: [],
  }), { mode: 0o600 });
  const server = createServer({ script: "server/hub/hub-server.cjs", port, home: dir, env: { PI_WEB_HUB_MACHINE_UI: machineUI, PI_WEB_HUB_DIR: dir, PI_WEB_HUB_PASSWORD: HUB_PASSWORD, PI_WEB_NEXT_DIST_DIR: dist } });
  const { url } = server;
  return {
    url,
    start: server.start,
    signIn: async (request: APIRequestContext) => {
      const answer = await request.post(`${url}/api/auth/login`, { data: { password: HUB_PASSWORD }, headers: { Origin: url } });
      if (!answer.ok()) throw new Error(`sign-in: ${answer.status()}`);
    },
    /** A request to /api/hub with the browser's sign-in. */
    api: async <T = HubState>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> => {
      const answer = await request.fetch(`${url}/api/hub/${path}`, { method, data, headers: { Origin: url } });
      if (!answer.ok()) throw new Error(`${method} ${path}: ${answer.status()} ${await answer.text()}`);
      return answer.json();
    },
    dayLater: server.dayLater,
    stop: async () => {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The document in a machine's frame. */
export async function frameOf(page: Page, name: string): Promise<Frame> {
  const frame = await (await page.locator(`iframe[title="${name}"]`).elementHandle())?.contentFrame();
  if (!frame) throw new Error(`${name} has no page`);
  return frame;
}
