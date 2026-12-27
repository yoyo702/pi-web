import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PATCH } = await jiti.import("../app/api/projects/route.ts");
const { getProjectCatalog } = await jiti.import("./project-catalog.ts");
const { createProjectCatalogClient } = await jiti.import("./project-catalog-client.ts");
const { projectCatalogChanges } = await jiti.import("./project-catalog-sync.ts");
const { PATCH: archive } = await jiti.import("../app/api/archive/projects/route.ts");
const bus = createRequire(import.meta.url)("../server/workspace-status.cjs");

const root = (name, label = name) => ({ projectRoot: `/${name}`, label });
const workspace = (name, extra = {}) => ({ id: `/${name}`, ...root(name), cwd: `/${name}`, sessionId: null, lastActive: 0, ...extra });
const patch = (changes) => PATCH(new Request("http://localhost/api/projects", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ changes }) }));
const change = async (changes) => { const response = await patch(changes); assert.equal(response.status, 200); return response.json(); };
const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 2)); }
  assert.fail("Project sync did not settle");
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-project-catalog-"));
  process.env.PI_WEB_PROJECTS_FILE = join(dir, "projects.json");
  process.env.PI_WEB_ARCHIVE_FILE = join(dir, "archive.json");
  bus._resetForTests();
  bus.registerProvider("projects", () => ({ catalog: getProjectCatalog() }));
  t.after(() => { bus._resetForTests(); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function device(workspaces, activeId = workspaces[0]?.id ?? null, storage = new Map()) {
  const local = { workspaces, activeId };
  let problem = null;
  let recoveries = 0;
  let failGet = false;
  let failPatch = false;
  let hold = null;
  const requests = [];
  const sync = createProjectCatalogClient({
    fetch: async (_url, init) => {
      if (init.method === "PATCH") {
        const body = JSON.parse(init.body);
        requests.push(body);
        if (failPatch) return new Response("", { status: 503 });
        const response = await patch(body.changes);
        if (hold) { const captured = hold; hold = null; await captured; }
        return response;
      }
      if (failGet) throw new Error("offline");
      return GET();
    },
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
    current: () => local,
    apply: (next) => { local.workspaces = next; },
    recover: async () => { recoveries++; return [workspace("recovered")]; },
    onError: (message) => { problem = message; },
  });
  return {
    sync, local, storage, requests,
    error: () => problem,
    recoveries: () => recoveries,
    offlineGet: (value) => { failGet = value; },
    offlinePatch: (value) => { failPatch = value; },
    holdNext: (promise) => { hold = promise; },
    edit(next) { const before = local.workspaces; local.workspaces = next; sync.enqueue(projectCatalogChanges(before, next)); },
  };
}

test("project sync works in browsers without AbortSignal.timeout", async (t) => {
  fixture(t);
  const original = AbortSignal.timeout;
  const phone = device([workspace("legacy-phone")]);
  t.after(() => phone.sync.stop());
  try {
    AbortSignal.timeout = undefined;
    await phone.sync.refresh();
    assert.equal(phone.error(), null);
    assert.deepEqual(getProjectCatalog().projects, [root("legacy-phone")]);
  } finally { AbortSignal.timeout = original; }
});

test("two legacy devices merge directories without replacing a server rename or reviving a closed project", async (t) => {
  fixture(t);
  await change([{ type: "merge", projects: [root("pc", "My PC project")] }]);
  await change([{ type: "rename", ...root("pc", "Renamed on PC") }, { type: "remove", projectRoot: "/old" }]);
  const result = await change([{ type: "merge", projects: [root("pc", "Stale phone name"), root("phone"), root("old")] }]);
  assert.deepEqual(result.projects, [root("pc", "Renamed on PC"), root("phone")]);
  await change([{ type: "add", ...root("pc", "Stale open name") }]);
  assert.equal(getProjectCatalog().projects[0].label, "Renamed on PC");
  await change([{ type: "add", ...root("old") }]);
  assert.ok(getProjectCatalog().projects.some((project) => project.projectRoot === "/old"));
  assert.equal(statSync(process.env.PI_WEB_PROJECTS_FILE).mode & 0o777, 0o600);
});

test("API validates a whole batch before writing, keeps stable catalog IDs and refuses damaged files", async (t) => {
  fixture(t);
  const initial = await GET();
  assert.equal(initial.headers.get("cache-control"), "no-store");
  const id = (await initial.json()).id;
  const bad = await patch([{ type: "add", ...root("valid") }, { type: "remove", projectRoot: "relative" }]);
  assert.equal(bad.status, 400);
  assert.deepEqual(getProjectCatalog().projects, []);
  assert.equal((await patch([])).status, 400);
  await change([{ type: "add", ...root("kept"), cwd: "/other-device-worktree", sessionId: "private-session", pinned: true }]);
  assert.deepEqual(getProjectCatalog().projects, [root("kept")]);
  assert.equal(getProjectCatalog().id, id);
  const stored = readFileSync(process.env.PI_WEB_PROJECTS_FILE, "utf8");
  assert.ok(!stored.includes("private-session"));
  writeFileSync(process.env.PI_WEB_PROJECTS_FILE, "not json");
  const oldError = console.error;
  console.error = () => {};
  try { assert.equal((await patch([{ type: "add", ...root("lost") }])).status, 500); }
  finally { console.error = oldError; }
  assert.equal(readFileSync(process.env.PI_WEB_PROJECTS_FILE, "utf8"), "not json");
});

test("SSE snapshots carry server project changes and archive visibility has an ordered revision", async (t) => {
  fixture(t);
  const updates = [];
  const unsubscribe = bus.subscribe((event) => updates.push(event));
  t.after(unsubscribe);
  const first = await change([{ type: "add", ...root("shared") }]);
  await waitFor(() => updates.length > 0);
  assert.equal(updates[0].type, "projects");
  assert.deepEqual(updates[0].catalog.projects, [root("shared")]);
  const archived = await archive(new Request("http://localhost/api/archive/projects", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "/shared", cwd: "/shared", label: "shared", archived: true }) }));
  assert.equal(archived.status, 200);
  assert.deepEqual(getProjectCatalog().projects, []);
  assert.ok(getProjectCatalog().revision > first.revision);
  await change([{ type: "merge", projects: [root("shared")] }]);
  assert.deepEqual(getProjectCatalog().projects, []);
});

test("phone and PC share directory names while retaining their own selected project, worktree, session and pins", async (t) => {
  fixture(t);
  const pc = device([workspace("pc", { cwd: "/pc-feature", sessionId: "pc-chat", pinned: true, lastActive: 100 })]);
  const phone = device([workspace("phone", { sessionId: "phone-chat" })]);
  t.after(() => { pc.sync.stop(); phone.sync.stop(); });
  await Promise.all([pc.sync.refresh(), phone.sync.refresh()]);
  const catalog = getProjectCatalog();
  pc.sync.receive(catalog);
  phone.sync.receive(catalog);
  assert.deepEqual(new Set(pc.local.workspaces.map((project) => project.id)), new Set(["/pc", "/phone"]));
  assert.deepEqual(new Set(phone.local.workspaces.map((project) => project.id)), new Set(["/pc", "/phone"]));
  assert.equal(pc.local.activeId, "/pc");
  assert.equal(phone.local.activeId, "/phone");
  assert.equal(pc.local.workspaces[0].cwd, "/pc-feature");
  assert.equal(pc.local.workspaces[0].sessionId, "pc-chat");
  assert.equal(pc.local.workspaces[0].pinned, true);
  assert.equal(phone.local.workspaces.find((project) => project.id === "/pc").sessionId, null);
  pc.edit(pc.local.workspaces.map((project) => project.id === "/pc" ? { ...project, label: "Shared new name" } : project));
  await waitFor(() => getProjectCatalog().projects.some((project) => project.label === "Shared new name"));
  phone.sync.receive(getProjectCatalog());
  assert.equal(phone.local.workspaces.find((project) => project.id === "/pc").label, "Shared new name");
  assert.equal(phone.local.activeId, "/phone");
});

test("fresh browser loads non-Pi projects from the catalog without querying Pi history", async (t) => {
  fixture(t);
  await change([{ type: "add", ...root("claude-only") }]);
  const fresh = device([]);
  t.after(() => fresh.sync.stop());
  await fresh.sync.refresh();
  assert.equal(fresh.recoveries(), 0);
  assert.deepEqual(fresh.local.workspaces.map((project) => project.id), ["/claude-only"]);
  assert.equal(fresh.local.activeId, null);
});

test("local order, pin, selected session and worktree changes generate no server writes", () => {
  const original = [workspace("a"), workspace("b")];
  assert.deepEqual(projectCatalogChanges(original, [{ ...original[1], pinned: true }, { ...original[0], cwd: "/a-worktree", sessionId: "new", lastActive: 999 }]), []);
});

test("a late PATCH response cannot overwrite a newer SSE rename and queued edits survive in-flight changes", async (t) => {
  fixture(t);
  const pc = device([workspace("a")]);
  t.after(() => pc.sync.stop());
  await pc.sync.refresh();
  let release;
  pc.holdNext(new Promise((resolve) => { release = resolve; }));
  pc.edit([workspace("a", { label: "First edit" })]);
  await waitFor(() => getProjectCatalog().projects[0].label === "First edit");
  const newer = await change([{ type: "rename", ...root("a", "Remote latest") }]);
  pc.sync.receive(newer);
  // The queued local operation remains visible until acknowledged.
  release();
  await waitFor(() => pc.local.workspaces[0].label === "Remote latest");
  let releaseSecond;
  pc.holdNext(new Promise((resolve) => { releaseSecond = resolve; }));
  pc.edit([workspace("a", { label: "Second edit" })]);
  await waitFor(() => getProjectCatalog().projects[0].label === "Second edit");
  pc.edit([workspace("a", { label: "Third edit" })]);
  releaseSecond();
  await waitFor(() => getProjectCatalog().projects[0].label === "Third edit");
  await waitFor(() => pc.local.workspaces[0].label === "Third edit");
});

test("failed writes persist through reload and resume on reconnect without losing remote projects", async (t) => {
  fixture(t);
  const old = device([workspace("a")]);
  await old.sync.refresh();
  old.offlinePatch(true);
  old.edit([workspace("a", { label: "Offline name" }), workspace("offline-added")]);
  await waitFor(() => old.error() !== null);
  assert.equal(old.local.workspaces[0].label, "Offline name");
  old.sync.stop();
  await change([{ type: "add", ...root("remote-added") }]);
  const resumed = device(old.local.workspaces, "/a", old.storage);
  t.after(() => resumed.sync.stop());
  await resumed.sync.refresh();
  assert.equal(resumed.error(), null);
  assert.equal(getProjectCatalog().projects.find((project) => project.projectRoot === "/a").label, "Offline name");
  assert.deepEqual(new Set(resumed.local.workspaces.map((project) => project.id)), new Set(["/a", "/offline-added", "/remote-added"]));
});

test("closing elsewhere preserves the current conversation until this device switches away", async (t) => {
  fixture(t);
  const phone = device([workspace("a"), workspace("b")]);
  t.after(() => phone.sync.stop());
  await phone.sync.refresh();
  const closed = await change([{ type: "remove", projectRoot: "/a" }]);
  phone.sync.receive(closed);
  assert.equal(phone.local.activeId, "/a");
  assert.ok(phone.local.workspaces.some((project) => project.id === "/a"));
  phone.local.activeId = "/b";
  phone.sync.reconcile();
  assert.deepEqual(phone.local.workspaces.map((project) => project.id), ["/b"]);
  const legacy = device([workspace("a"), workspace("c")], "/c");
  t.after(() => legacy.sync.stop());
  await legacy.sync.refresh();
  assert.ok(!getProjectCatalog().projects.some((project) => project.projectRoot === "/a"));
});

test("first offline load retains local projects and queued opens migrate when the server returns", async (t) => {
  fixture(t);
  const pc = device([workspace("cached")]);
  t.after(() => pc.sync.stop());
  pc.offlineGet(true);
  await pc.sync.refresh();
  pc.edit([...pc.local.workspaces, workspace("new-offline")]);
  assert.deepEqual(pc.local.workspaces.map((project) => project.id), ["/cached", "/new-offline"]);
  pc.offlineGet(false);
  await pc.sync.refresh();
  assert.equal(pc.error(), null);
  assert.deepEqual(new Set(getProjectCatalog().projects.map((project) => project.projectRoot)), new Set(["/cached", "/new-offline"]));
});

test("an SSE reconnect retries queued changes without a focus or online event", async (t) => {
  fixture(t);
  const pc = device([workspace("a")]);
  t.after(() => pc.sync.stop());
  await pc.sync.refresh();
  pc.offlinePatch(true);
  pc.edit([workspace("a", { label: "Waiting for reconnect" })]);
  await waitFor(() => pc.error() !== null);
  pc.offlinePatch(false);
  pc.sync.receive(getProjectCatalog());
  await waitFor(() => pc.error() === null);
  assert.equal(getProjectCatalog().projects[0].label, "Waiting for reconnect");
});

test("migration runs once per device and catalog; incoming snapshots never write back", async (t) => {
  fixture(t);
  const first = device([workspace("a")]);
  await first.sync.refresh();
  const saved = first.storage;
  first.sync.stop();
  const resumed = device([workspace("a")], "/a", saved);
  t.after(() => resumed.sync.stop());
  await resumed.sync.refresh();
  resumed.sync.receive(await change([{ type: "rename", ...root("a", "Remote only") }]));
  assert.equal(resumed.requests.length, 0);
  assert.equal(resumed.local.workspaces[0].label, "Remote only");
});

test("a Bot's folder is never a shared project, and each browser remembers its own chat there", async (t) => {
  fixture(t);
  const folder = "/home/me/.tianforge/bots/lead-0a1b2c/workspace";
  const bot = { id: folder, projectRoot: folder, cwd: folder, label: "Lead", sessionId: "chat", lastActive: 1 };
  assert.deepEqual((await change([{ type: "add", projectRoot: folder, label: "workspace" }, { type: "add", ...root("web") }])).projects, [root("web")]);
  const one = device([workspace("web")]);
  await one.sync.refresh();
  one.edit([...one.local.workspaces, bot]);
  one.local.activeId = "/web";
  await change([{ type: "add", ...root("api") }]);
  await one.sync.refresh();
  assert.deepEqual(one.local.workspaces.map(({ id, sessionId }) => [id, sessionId]), [["/web", null], [folder, "chat"], ["/api", null]]);
  assert.ok(!JSON.stringify(one.requests.filter(({ changes }) => changes[0].type !== "merge")).includes("bots"), "nothing about it is sent");
  one.sync.stop();
});
