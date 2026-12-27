import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { listSessionInfos, forgetSessionInfo } = await jiti.import("./session-info-cache.ts");

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const line = (value) => `${JSON.stringify(value)}\n`;
const header = (id, extra = {}) => line({ type: "session", version: 3, id, timestamp: at(0), cwd: "/work", ...extra });
const message = (role, content, second, extra = {}) => line({
  type: "message", id: `${role}${second}`, parentId: null, timestamp: at(second), message: { role, content, ...extra },
});
const named = (name) => line({ type: "session_info", id: "name", parentId: null, name });

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "pi-web-session-info-"));
  const previous = process.env.PI_WEB_SESSION_INFO_FILE;
  const cacheFile = process.env.PI_WEB_SESSION_INFO_FILE = join(base, "private", "session-info.json");
  const restart = () => { globalThis.__piSessionInfoCache = undefined; };
  restart();
  t.after(() => {
    restart();
    if (previous === undefined) delete process.env.PI_WEB_SESSION_INFO_FILE;
    else process.env.PI_WEB_SESSION_INFO_FILE = previous;
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, "sessions");
  const dir = join(root, "--work--");
  mkdirSync(dir, { recursive: true });
  return {
    root, dir, cacheFile, restart,
    file: (name) => join(dir, name),
    list: () => listSessionInfos(root),
    one: async () => (await listSessionInfos(root))[0],
    /** Changes the saved first messages, so a result shows whether it came from the cache or the conversation. */
    markCache() {
      const saved = readFileSync(cacheFile, "utf8");
      const marked = saved.replaceAll("original", "from cache");
      assert.notEqual(marked, saved);
      writeFileSync(cacheFile, marked);
      restart();
    },
  };
}

test("lists the same sessions as the SDK", async (t) => {
  const { dir, file, list } = setup(t);
  writeFileSync(file("a.jsonl"), header("a", { parentSession: "/old/parent.jsonl" })
    + message("user", [{ type: "image", data: "x" }], 1)
    + message("user", [{ type: "text", text: "héllo" }, { type: "text", text: "世界" }], 2)
    + message("assistant", [{ type: "text", text: "answer" }], 9)
    + message("toolResult", [{ type: "text", text: "x".repeat(200_000) }], 30)
    + named("First") + named(" Second ") + "{torn\n\n"
    + message("user", "later", 5, { timestamp: Date.UTC(2026, 0, 2) }));
  writeFileSync(file("b.jsonl"), header("b") + named("Named") + named(""));
  writeFileSync(file("c.jsonl"), header("c") + message("user", "no final newline", 3).trimEnd());
  writeFileSync(file("not-a-session.jsonl"), message("user", "hi", 1));
  writeFileSync(file("empty.jsonl"), "");
  writeFileSync(file("other.txt"), header("ignored"));

  const expected = (await SessionManager.listAll(dir)).map((info) => ({
    path: info.path, id: info.id, cwd: info.cwd, name: info.name, parentSessionPath: info.parentSessionPath,
    created: info.created.toISOString(), modified: info.modified.toISOString(),
    messageCount: info.messageCount, firstMessage: info.firstMessage,
  }));
  assert.deepEqual(expected.map((info) => info.id), ["a", "c", "b"]);
  assert.deepEqual(await list(), expected);
});

test("reads unchanged sessions from the private cache after a restart", async (t) => {
  const { file, one, cacheFile, markCache } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "original", 1));
  const first = await one();
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
  markCache();
  assert.deepEqual(await one(), { ...first, firstMessage: "from cache" });
});

test("adds only the appended messages of a session that grew", async (t) => {
  const { file, one, markCache } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "original", 1));
  await one();
  markCache();
  appendFileSync(file("a.jsonl"), message("assistant", "more", 8) + named("Renamed"));
  const grown = await one();
  assert.deepEqual([grown.firstMessage, grown.messageCount, grown.name, grown.modified], ["from cache", 2, "Renamed", at(8)]);
});

test("completes a line that was only half written", async (t) => {
  const { file, one, restart } = setup(t);
  const added = message("user", "second", 2);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "first", 1) + added.slice(0, 40));
  assert.equal((await one()).messageCount, 1);
  restart();
  appendFileSync(file("a.jsonl"), added.slice(40));
  assert.equal((await one()).messageCount, 2);
});

test("counts a last line without a newline once", async (t) => {
  const { file, one } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "first", 1).trimEnd());
  assert.equal((await one()).messageCount, 1);
  appendFileSync(file("a.jsonl"), `\n${message("user", "second", 2)}`);
  assert.equal((await one()).messageCount, 2);
});

test("parses a rewritten session again", async (t) => {
  const { file, one, markCache } = setup(t);
  const path = file("a.jsonl");
  writeFileSync(path, header("a") + message("user", "original", 1));
  await one();
  markCache();
  writeFileSync(path, header("a", { parentSession: "/new/parent.jsonl" }) + message("user", "original", 1) + message("user", "x", 2));
  const longer = await one();
  assert.deepEqual([longer.firstMessage, longer.messageCount, longer.parentSessionPath], ["original", 2, "/new/parent.jsonl"]);

  // The same size with another modification time.
  markCache();
  writeFileSync(path, readFileSync(path, "utf8").replace("original", "replaced"));
  utimesSync(path, new Date(), new Date(Date.now() + 5_000));
  assert.equal((await one()).firstMessage, "replaced");
});

test("forgets deleted sessions", async (t) => {
  const { file, list, cacheFile } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "keep", 1));
  writeFileSync(file("b.jsonl"), header("b") + message("user", "secret", 1));
  assert.equal((await list()).length, 2);
  rmSync(file("b.jsonl"));
  assert.deepEqual((await list()).map((info) => info.id), ["a"]);
  assert.doesNotMatch(readFileSync(cacheFile, "utf8"), /secret/);
});

test("ignores a damaged or unknown cache file", async (t) => {
  const { file, one, cacheFile, restart } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "original", 1));
  const expected = await one();
  const saved = JSON.parse(readFileSync(cacheFile, "utf8"));
  const record = Object.values(saved.files)[0];
  for (const content of [
    "{torn", "null", JSON.stringify({ ...saved, version: 999, files: { [file("a.jsonl")]: { ...record, state: { ...record.state, firstMessage: "wrong" } } } }),
    JSON.stringify({ ...saved, files: null }),
    JSON.stringify({ ...saved, files: { [file("a.jsonl")]: { ...record, state: { id: 7 } } } }),
    JSON.stringify({ ...saved, files: { [file("a.jsonl")]: null } }),
  ]) {
    writeFileSync(cacheFile, content);
    restart();
    assert.deepEqual(await one(), expected, content);
  }
});

test("ignores records another version of the code left in memory", async (t) => {
  const { file, one, cacheFile } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "original", 1));
  const expected = await one();
  const [[path, record]] = Object.entries(JSON.parse(readFileSync(cacheFile, "utf8")).files);
  const files = new Map([[path, { ...record, state: { ...record.state, firstMessage: "wrong" } }]]);
  // A bare Map is what the first version of the cache kept.
  for (const left of [files, { version: 999, files }]) {
    globalThis.__piSessionInfoCache = left;
    assert.deepEqual(await one(), expected);
  }
});

test("overlapping lists parse a session once and each see earlier changes", async (t) => {
  const { file, list } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "first", 1));
  const handle = await open(file("a.jsonl"));
  const parse = t.mock.method(Object.getPrototypeOf(handle), "createReadStream");
  await handle.close();
  const before = list();
  const same = list();
  writeFileSync(file("b.jsonl"), header("b") + message("user", "second", 2));
  const after = list();
  await before;
  assert.ok((await same).some((info) => info.id === "a"));
  assert.deepEqual((await after).map((info) => info.id), ["b", "a"]);
  assert.equal(parse.mock.callCount(), 2);
});

test("keeps the records of sessions that cannot be read for a moment", { skip: process.getuid?.() === 0 }, async (t) => {
  const { root, dir, file, list, one, markCache, restart } = setup(t);
  const path = file("a.jsonl");
  writeFileSync(path, header("a") + message("user", "original", 1));
  await one();
  markCache();
  for (const folder of [dir, root]) {
    chmodSync(folder, 0);
    try {
      assert.deepEqual(await list(), []);
    } finally {
      chmodSync(folder, 0o755);
    }
    restart();
    assert.equal((await one()).firstMessage, "from cache");
  }

  appendFileSync(path, message("assistant", "more", 2));
  chmodSync(path, 0);
  assert.deepEqual(await list(), []);
  chmodSync(path, 0o600);
  restart();
  const grown = await one();
  assert.deepEqual([grown.firstMessage, grown.messageCount], ["from cache", 2]);
});

test("still lists sessions when the cache cannot be written", async (t) => {
  const { root, file, one } = setup(t);
  writeFileSync(file("a.jsonl"), header("a") + message("user", "original", 1));
  process.env.PI_WEB_SESSION_INFO_FILE = join(root, "--work--", "a.jsonl", "cache.json");
  assert.equal((await one()).id, "a");
});

test("unreadable times in a session do not break the list", async (t) => {
  const { file, one } = setup(t);
  writeFileSync(file("a.jsonl"), header("a", { timestamp: "never" }) + message("user", "hi", 4)
    + message("user", "broken", 5, { timestamp: 1e20 }));
  assert.equal((await one()).created, at(4));
});

test("returns nothing without a sessions folder", async (t) => {
  const { root } = setup(t);
  assert.deepEqual(await listSessionInfos(join(root, "missing")), []);
});

test("forget removes a deleted title from the disk cache without waiting for another list",async t=>{
 const {file,list,cacheFile}=setup(t);
 const target=file("removed.jsonl");
 writeFileSync(target,header("removed")+message("user","private title",1));
 await list();
 assert.ok(readFileSync(cacheFile,"utf8").includes("private title"));
 rmSync(target);
 await forgetSessionInfo(target);
 assert.ok(!readFileSync(cacheFile,"utf8").includes("private title"));
});
