import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { changeProjectGroups, projectGroups, saveSessionGroup, sessionGroups, addFavoriteProject, favoriteProjects, archiveProject, restoreProject } = await jiti.import("./pi-web-archive.ts");
const { groupedProjects, sortProjectGroups } = await jiti.import("./project-groups.ts");
const { GET, PATCH } = await jiti.import("../app/api/project-groups/route.ts");
const file = process.env.PI_WEB_ARCHIVE_FILE;
test.beforeEach(() => rmSync(file, { force: true }));
const save = (name, projectRoots = [], group) => changeProjectGroups({ action: "save", name, projectRoots, ...(group ? { id: group.id, revision: group.revision } : {}) });

test("groups persist privately, preserve other metadata and survive project archive/restore", () => {
  addFavoriteProject({ path: "/repo/a", cwd: "/repo/a", label: "A" });
  saveSessionGroup({ name: "Feature", projectRoot: "/repo/a", sessionIds: ["session-a"] });
  save("  Work  projects ", ["/repo/a", "/repo/a/../a", "/repo/b"]);
  assert.equal(projectGroups()[0].name, "Work projects");
  assert.deepEqual(projectGroups()[0].projectRoots, ["/repo/a", "/repo/b"]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  archiveProject({ path: "/repo/a", cwd: "/repo/a", label: "A" }); restoreProject("/repo/a");
  assert.equal(favoriteProjects().length, 1);
  assert.equal(sessionGroups()[0].name, "Feature");
  assert.deepEqual(projectGroups()[0].projectRoots, ["/repo/a", "/repo/b"]);
});

test("moving projects updates source revisions and stale edits/deletes cannot undo another device", () => {
  save("Work", ["/repo/a", "/repo/b"]); save("Personal");
  const [work, personal] = projectGroups();
  changeProjectGroups({ action: "assign", projectRoot: "/repo/a", groupId: personal.id });
  assert.deepEqual(projectGroups().find((group) => group.id === work.id).projectRoots, ["/repo/b"]);
  assert.deepEqual(projectGroups().find((group) => group.id === personal.id).projectRoots, ["/repo/a"]);
  assert.throws(() => save("Old Work", ["/repo/a"], work), { status: 409 });
  assert.throws(() => changeProjectGroups({ action: "delete", id: personal.id, revision: personal.revision }), { status: 409 });
  const current = projectGroups().find((group) => group.id === personal.id);
  save("My projects", current.projectRoots, current);
  const renamed = projectGroups().find((group) => group.id === personal.id);
  assert.equal(renamed.name, "My projects");
  changeProjectGroups({ action: "delete", id: renamed.id, revision: renamed.revision });
  assert.equal(projectGroups().length, 1);
  assert.deepEqual(projectGroups()[0].projectRoots, ["/repo/b"]);
});

test("batch assignment moves projects once and ungrouping preserves the other members", () => {
  save("One", ["/repo/a", "/repo/b"]); save("Two", ["/repo/b", "/repo/c"]);
  assert.deepEqual(projectGroups()[0].projectRoots, ["/repo/a"]);
  changeProjectGroups({ action: "assign", projectRoot: "/repo/b", groupId: null });
  assert.deepEqual(projectGroups()[1].projectRoots, ["/repo/c"]);
  const before = readFileSync(file, "utf8");
  assert.throws(() => changeProjectGroups({ action: "assign", projectRoot: "/repo/a", groupId: "missing" }), { status: 404 });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("validation rejects duplicate names and malformed roots without writing partial changes", () => {
  save("Work");
  const before = readFileSync(file, "utf8");
  for (const body of [null, [], { action: "save", name: "", projectRoots: [] }, { action: "save", name: "x".repeat(61), projectRoots: [] },
    { action: "save", name: "Private", projectRoots: ["relative/path"] }, { action: "save", name: "Private", projectRoots: ["/bad\0path"] },
    { action: "delete", id: "id" }, { action: "assign", projectRoot: "/repo/a" }, { action: "replace", groups: [] }]) {
    assert.throws(() => changeProjectGroups(body), { status: 400 });
    assert.equal(readFileSync(file, "utf8"), before);
  }
  assert.throws(() => save("work"), { status: 409 });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("legacy archives upgrade safely, grouped views keep pins/order and ungrouped projects exactly once", () => {
  writeFileSync(file, JSON.stringify({ piSessions: ["existing"] }));
  assert.deepEqual(projectGroups(), []);
  save("Zeta", ["/repo/a", "/repo/c"]); save("Alpha", ["/repo/b"]);
  const workspaces = ["c", "a", "b", "d"].map((id) => ({ id: `/repo/${id}`, projectRoot: `/repo/${id}`, label: id }));
  const sections = groupedProjects(workspaces, projectGroups());
  assert.deepEqual(sections.map((section) => section.name), ["Alpha", "Zeta", "Ungrouped"]);
  assert.deepEqual(sections[1].projects.map((project) => project.label), ["c", "a"]);
  assert.equal(new Set(sections.flatMap((section) => section.projects.map((project) => project.id))).size, 4);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).piSessions, ["existing"]);
});

test("project group API is read-only on GET and rejects cross-origin/non-JSON mutations", async () => {
  const response = await GET(); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { groups: [] });
  const request = (body, headers = {}) => new Request("http://localhost/api/project-groups", { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body });
  assert.equal((await PATCH(request('{}', { origin: "https://other.example" }))).status, 403);
  assert.equal((await PATCH(request('{}', { "content-type": "text/plain" }))).status, 415);
  assert.equal((await PATCH(request('invalid'))).status, 400);
  const proxied = new Request("http://0.0.0.0:30141/api/project-groups", { method: "PATCH", headers: { host: "localhost:30141", origin: "http://localhost:30141", "content-type": "application/json" }, body: JSON.stringify({ action: "save", name: "Proxy group", projectRoots: [] }) });
  assert.equal((await PATCH(proxied)).status, 200);
  const saved = await PATCH(request(JSON.stringify({ action: "save", name: "API group", projectRoots: ["/repo/a"] })));
  assert.equal(saved.status, 200);
  assert.ok((await saved.json()).groups.some((group) => group.name === "API group"));
});

test("relative group ordering persists without changing membership or invalidating an open editor", () => {
  save("Zeta", ["/repo/z"]); save("Alpha", ["/repo/a"]); save("Middle", ["/repo/m"]);
  const zeta = projectGroups().find((group) => group.name === "Zeta");
  const alpha = projectGroups().find((group) => group.name === "Alpha");
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["Alpha", "Middle", "Zeta"]);
  changeProjectGroups({ action: "reorder", sourceId: zeta.id, targetId: alpha.id, position: "before" });
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["Zeta", "Alpha", "Middle"]);
  assert.deepEqual(projectGroups().find((group) => group.id === zeta.id).projectRoots, ["/repo/z"]);
  assert.equal(projectGroups().find((group) => group.id === zeta.id).revision, zeta.revision);
  save("Renamed Zeta", zeta.projectRoots, zeta);
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["Renamed Zeta", "Alpha", "Middle"]);
  save("AAA new group");
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["Renamed Zeta", "Alpha", "Middle", "AAA new group"]);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.projectGroups.find((group) => group.id === zeta.id).order, 0);
  const current = projectGroups().find((group) => group.id === zeta.id);
  changeProjectGroups({ action: "reorder", sourceId: current.id, targetId: alpha.id, position: "after" });
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["Alpha", "Renamed Zeta", "Middle", "AAA new group"]);
});

test("reordering applies to the latest groups and does not replace concurrent additions or edits", () => {
  save("A", ["/repo/a"]); save("B", ["/repo/b"]);
  const [a, b] = projectGroups();
  save("C", ["/repo/c"]);
  save("B edited elsewhere", ["/repo/b", "/repo/other"], b);
  changeProjectGroups({ action: "reorder", sourceId: a.id, targetId: b.id, position: "after" });
  assert.deepEqual(sortProjectGroups(projectGroups()).map((group) => group.name), ["B edited elsewhere", "A", "C"]);
  assert.deepEqual(projectGroups().find((group) => group.id === b.id).projectRoots, ["/repo/b", "/repo/other"]);
  const views = groupedProjects([{ id: "/repo/none", projectRoot: "/repo/none" }], projectGroups());
  assert.equal(views[views.length - 1].name, "Ungrouped");
});

test("invalid/no-op group moves never write or discard the current order", () => {
  save("A"); save("B");
  const [a, b] = projectGroups();
  const before = readFileSync(file, "utf8");
  for (const body of [{ action: "reorder", sourceId: a.id, targetId: b.id }, { action: "reorder", sourceId: null, targetId: b.id, position: "before" }, { action: "reorder", sourceId: a.id, targetId: b.id, position: "invalid" }]) {
    assert.throws(() => changeProjectGroups(body), { status: 400 });
  }
  assert.throws(() => changeProjectGroups({ action: "reorder", sourceId: a.id, targetId: "gone", position: "before" }), { status: 404 });
  changeProjectGroups({ action: "reorder", sourceId: a.id, targetId: a.id, position: "before" });
  changeProjectGroups({ action: "reorder", sourceId: a.id, targetId: b.id, position: "before" });
  assert.equal(readFileSync(file, "utf8"), before);
});
