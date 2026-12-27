import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { fileUsageOf, parseSessionFile, readUsage, summarizeUsage } = await jiti.import("./usage-stats.ts");
const { formatActiveTime, formatTokenCount, usageBars, usageLine } = await jiti.import("./usage-summary.ts");

const T0 = Date.parse("2026-09-28T10:00:00.000Z");
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();
const jsonl = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

function write(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, jsonl(records));
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-usage-"));
  const roots = { pi: path.join(root, "pi"), claude: path.join(root, "claude"), codex: path.join(root, "codex") };
  write(path.join(roots.pi, "sessions", "--work-web--", "a.jsonl"), [
    { type: "session", id: "pi-1", timestamp: at(0), cwd: "/work/web" },
    { type: "message", id: "m1", timestamp: at(1), message: { role: "user", content: [{ type: "text", text: "Fix the build\nplease" }] } },
    { type: "message", id: "m2", timestamp: at(3), message: { role: "assistant", content: [], usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, cost: { total: 0.5 } } } },
    // 20 idle minutes are not run time.
    { type: "message", id: "m3", timestamp: at(23), message: { role: "user", content: "again" } },
    { type: "message", id: "m4", timestamp: at(24), message: { role: "assistant", content: [], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } } },
  ]);
  write(path.join(roots.claude, "projects", "-work-web-wt", "c1.jsonl"), [
    { type: "user", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(0), isMeta: true, message: { role: "user", content: "<command-name>/clear</command-name>" } },
    { type: "user", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(1), message: { role: "user", content: "Review the diff" } },
    // One reply split over two lines carries the same usage twice.
    { type: "assistant", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(2), message: { id: "msg_1", usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } } },
    { type: "assistant", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(2), message: { id: "msg_1", usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } } },
  ]);
  write(path.join(roots.claude, "projects", "-work-web-wt", "c1", "subagents", "agent-x.jsonl"), [
    { type: "assistant", sessionId: "c1", cwd: "/work/web-wt", isSidechain: true, timestamp: at(1), message: { id: "msg_2", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { type: "assistant", sessionId: "c1", cwd: "/work/web-wt", isSidechain: true, timestamp: at(4), message: { id: "msg_3", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ]);
  write(path.join(roots.codex, "sessions", "2026", "09", "28", "rollout-x.jsonl"), [
    { timestamp: at(0), type: "session_meta", payload: { id: "codex-1", cwd: "/work/api" } },
    { timestamp: at(1), type: "event_msg", payload: { type: "user_message", message: "Add tests" } },
    { timestamp: at(2), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } } } },
    // A repeated running total adds nothing.
    { timestamp: at(2), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } } } },
    { timestamp: at(3), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 250, cached_input_tokens: 140, output_tokens: 30 } } } },
  ]);
  return { root, roots };
}

test("sums Pi, Claude and Codex run time and tokens per session, project and CLI", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const since = T0 - 3_600_000;
  const files = await readUsage(roots, 0, new Map());
  assert.equal(files.length, 4);
  const report = summarizeUsage(files, since, (cwd) => cwd === "/work/web-wt" ? "/work/web" : cwd);

  const pi = report.sessions.find((session) => session.provider === "pi");
  assert.deepEqual({ id: pi.id, title: pi.title, activeMs: pi.activeMs, tokens: pi.tokens, cost: pi.cost }, {
    id: "pi-1", title: "Fix the build", activeMs: 4 * 60_000, tokens: { input: 110, output: 22, cacheRead: 5, cacheWrite: 1 }, cost: 0.75,
  });
  const claude = report.sessions.find((session) => session.provider === "claude");
  assert.equal(claude.title, "Review the diff");
  assert.equal(claude.path, path.join(roots.claude, "projects", "-work-web-wt", "c1.jsonl"));
  assert.deepEqual(claude.tokens, { input: 5, output: 11, cacheRead: 1000, cacheWrite: 50 });
  assert.equal(claude.childTokens, 4);
  assert.equal(claude.activeMs, 2 * 60_000, "subagent time is not added to the session's");
  const codex = report.sessions.find((session) => session.provider === "codex");
  assert.deepEqual({ id: codex.id, title: codex.title, tokens: codex.tokens }, { id: "codex-1", title: "Add tests", tokens: { input: 110, output: 30, cacheRead: 140, cacheWrite: 0 } });

  assert.deepEqual(report.sessions.map((session) => session.provider), ["claude", "codex", "pi"], "most tokens first");
  assert.deepEqual(report.projects.map((project) => [project.projectRoot, project.sessions]), [["/work/web", 2], ["/work/api", 1]]);
  assert.equal(report.providers.pi.cost, 0.75);
  assert.equal(report.providers.claude.sessions, 1);
  assert.equal(report.totals.sessions, 3);
  assert.equal(report.totals.tokens.cacheRead, 1145);
  // All sessions per hour, for the chart.
  const tokenSum = (tokens) => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  assert.deepEqual(report.hours.map((hour) => hour.hour), [T0]);
  assert.equal(report.hours[0].tokens, tokenSum(report.totals.tokens));
  assert.equal(report.hours[0].activeMs, report.totals.activeMs);
  assert.equal(report.hours[0].cost, 0.75);
});

test("only hours inside the window count, and unchanged files are read once", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = new Map();
  const files = await readUsage(roots, 0, cache);
  // From 10:20 on only the Pi reply at 10:24 and its minute of run time count.
  const late = summarizeUsage(files, T0 + 20 * 60_000, (cwd) => cwd);
  assert.equal(Math.floor((T0 + 20 * 60_000) / 3_600_000), Math.floor(T0 / 3_600_000), "same hour: the window starts at the hour");
  assert.equal(late.totals.sessions, 3);
  const afterward = summarizeUsage(files, T0 + 3_600_000, (cwd) => cwd);
  assert.equal(afterward.totals.sessions, 0);
  assert.deepEqual(afterward.sessions, []);

  const again = await readUsage(roots, 0, cache);
  assert.equal(again.find((file) => file.provider === "pi"), files.find((file) => file.provider === "pi"), "cached");
  // A file untouched since the window started is skipped.
  const future = Date.now() + 60_000;
  assert.deepEqual(await readUsage(roots, future, cache), []);
  assert.equal(cache.size, 4, "files still on disk stay cached");
  fs.rmSync(path.join(roots.pi, "sessions"), { recursive: true });
  await readUsage(roots, future, cache);
  assert.equal(cache.size, 3, "removed files leave the cache");
});

test("names Claude sessions by file, reads titles from text blocks and survives a Codex total reset", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-usage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = { pi: path.join(root, "pi"), claude: path.join(root, "claude"), codex: path.join(root, "codex") };
  write(path.join(roots.claude, "projects", "-work-web", "fork.jsonl"), [
    // A forked session's first records carry the parent's id.
    { type: "user", sessionId: "parent", cwd: "/work/web", timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }] } },
    { type: "user", sessionId: "parent", cwd: "/work/web", timestamp: at(1), message: { role: "user", content: [{ type: "image" }, { type: "text", text: "Explain this screenshot" }] } },
  ]);
  write(path.join(roots.claude, "projects", "-work-web", "fork", "subagents", "agent-y.jsonl"), [
    { type: "assistant", sessionId: "parent", cwd: "/work/web", isSidechain: true, timestamp: at(1), message: { id: "msg_9", usage: { input_tokens: 4, output_tokens: 0 } } },
  ]);
  write(path.join(roots.codex, "sessions", "2026", "09", "28", "rollout-y.jsonl"), [
    { timestamp: at(0), type: "session_meta", payload: { id: "turn-id", session_id: "codex-2", cwd: "/work/api" } },
    { timestamp: at(1), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10 } } } },
    // The running total restarts: all of it is new.
    { timestamp: at(2), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 30, output_tokens: 5 } } } },
  ]);
  const files = await readUsage(roots, 0, new Map());
  assert.deepEqual(files.filter((file) => file.provider === "claude").map((file) => file.sessionId).sort(), ["fork", "fork"]);
  const report = summarizeUsage(files, 0, (cwd) => cwd);
  const claude = report.sessions.find((session) => session.provider === "claude");
  assert.deepEqual({ id: claude.id, title: claude.title, input: claude.tokens.input }, { id: "fork", title: "Explain this screenshot", input: 4 });
  const codex = report.sessions.find((session) => session.provider === "codex");
  assert.deepEqual({ id: codex.id, input: codex.tokens.input, output: codex.tokens.output }, { id: "codex-2", input: 130, output: 15 });
});

test("reads only appended lines, and all of a rewritten file", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeFile = path.join(roots.claude, "projects", "-work-web-wt", "c1.jsonl");
  const codexFile = path.join(roots.codex, "sessions", "2026", "09", "28", "rollout-x.jsonl");
  const cache = new Map();
  await readUsage(roots, 0, cache);
  const firstOffset = cache.get(claudeFile).parse.offset;
  assert.equal(firstOffset, fs.statSync(claudeFile).size);

  // msg_1 goes on growing after the first read; a new reply is still being written.
  const more = { type: "assistant", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(3), message: { id: "msg_1", usage: { input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } } };
  const next = JSON.stringify({ type: "assistant", sessionId: "c1", cwd: "/work/web-wt", timestamp: at(4), message: { id: "msg_4", usage: { input_tokens: 1, output_tokens: 1 } } });
  fs.appendFileSync(claudeFile, jsonl([more]) + next.slice(0, 20));
  fs.appendFileSync(codexFile, jsonl([{ timestamp: at(4), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 140, output_tokens: 31 } } } }]));
  const fresh = async () => summarizeUsage(await readUsage(roots, 0, new Map()), 0, (cwd) => cwd);
  const read = async () => summarizeUsage(await readUsage(roots, 0, cache), 0, (cwd) => cwd);
  const byProvider = (report, provider) => report.sessions.find((session) => session.provider === provider);

  let report = await read();
  assert.ok(cache.get(claudeFile).parse.offset > firstOffset);
  assert.equal(cache.get(claudeFile).parse.offset, fs.statSync(claudeFile).size - 20, "the unfinished line waits");
  assert.deepEqual(byProvider(report, "claude").tokens, { input: 5, output: 22, cacheRead: 1000, cacheWrite: 50 }, "msg_1 counted once, at its latest usage");
  assert.deepEqual(byProvider(report, "codex").tokens, { input: 160, output: 31, cacheRead: 140, cacheWrite: 0 });
  assert.deepEqual(report, await fresh());

  fs.appendFileSync(claudeFile, next.slice(20) + "\n");
  report = await read();
  assert.equal(byProvider(report, "claude").tokens.input, 6);
  assert.deepEqual(report, await fresh());

  // Rewritten (a repaired session): read again from the start.
  const lines = fs.readFileSync(claudeFile, "utf8").split("\n");
  fs.writeFileSync(claudeFile, [...lines.slice(0, 1), ...lines.slice(2)].join("\n") + "\n" + jsonl([{ type: "system", timestamp: at(5), content: "x".repeat(500) }]));
  assert.ok(fs.statSync(claudeFile).size > cache.get(claudeFile).parse.offset, "longer than before: only the bytes before the old end tell");
  report = await read();
  assert.equal(byProvider(report, "claude").title, null, "the first prompt was removed");
  assert.deepEqual(report, await fresh());
});

test("CRLF lines and characters split across read chunks read the same", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-usage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "a.jsonl");
  // A long first prompt puts the multi-byte title of the next session well past the first 64 KB chunk.
  const records = [
    { type: "session", id: "pi-crlf", timestamp: at(0), cwd: "/work/web" },
    { type: "custom", timestamp: at(0), data: "长".repeat(40_000) },
    { type: "session_info", timestamp: at(1), name: "用量统计" },
    { type: "message", id: "m1", timestamp: at(2), message: { role: "assistant", content: [], usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } } } },
  ];
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\r\n") + "\r\n");
  const usage = fileUsageOf(await parseSessionFile("pi", file));
  assert.deepEqual({ id: usage.sessionId, title: usage.title, input: usage.hours.get(Math.floor(T0 / 3_600_000)).input }, { id: "pi-crlf", title: "用量统计", input: 3 });
});

test("an earlier read is left as it was", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(roots.pi, "sessions", "--work-web--", "a.jsonl");
  const first = await parseSessionFile("pi", file);
  const before = fileUsageOf(first);
  fs.appendFileSync(file, jsonl([{ type: "message", id: "m5", timestamp: at(25), message: { role: "assistant", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 1 } } } }]));
  const second = await parseSessionFile("pi", file, first);
  assert.equal(fileUsageOf(first).hours.get(Math.floor(T0 / 3_600_000)).cost, before.hours.get(Math.floor(T0 / 3_600_000)).cost);
  assert.equal(fileUsageOf(second).hours.get(Math.floor(T0 / 3_600_000)).cost, 1.75);
});

test("groups hours into hourly bars for 24 hours and local days otherwise", () => {
  const HOUR = 3_600_000;
  const now = new Date(2026, 8, 28, 15, 20).getTime();
  const hour = (date, tokens) => ({ hour: date.getTime(), activeMs: 60_000, tokens, cost: 0 });
  const hours = [hour(new Date(2026, 8, 27, 23), 5), hour(new Date(2026, 8, 28, 0), 7), hour(new Date(2026, 8, 28, 15), 1)];

  const hourly = usageBars(hours, now - 24 * HOUR, 24, now);
  assert.equal(hourly.length, 25, "from the window's first hour to the current one");
  assert.equal(hourly[0].start, new Date(2026, 8, 27, 15).getTime());
  assert.deepEqual(hourly.filter((bar) => bar.tokens).map((bar) => [new Date(bar.start).getHours(), bar.tokens]), [[23, 5], [0, 7], [15, 1]]);

  const daily = usageBars(hours, now - 168 * HOUR, 168, now);
  assert.equal(daily.length, 8, "the window's first, partial day to today");
  assert.equal(daily[0].start, new Date(2026, 8, 21).getTime());
  assert.deepEqual(daily.slice(-2).map((bar) => [bar.tokens, bar.activeMs]), [[5, 60_000], [8, 120_000]]);
  assert.equal(daily.reduce((sum, bar) => sum + bar.tokens, 0), 13);
  assert.ok(daily.every((bar, index) => index === 0 || bar.start === daily[index - 1].end), "days follow each other, 23 or 25 hours on DST days");

  const monthly = usageBars(hours, now - 720 * HOUR, 720, now);
  assert.equal(monthly.length, 31);
  assert.equal(monthly.at(-1).tokens, 8);
  // An hour after the last bar (another clock) is left out, not added to today.
  assert.equal(usageBars([hour(new Date(2026, 8, 29, 1), 9)], now - 720 * HOUR, 720, now).reduce((sum, bar) => sum + bar.tokens, 0), 0);
});

test("formats run time, tokens and cost", () => {
  assert.equal(formatActiveTime(44 * 60_000), "44m");
  assert.equal(formatActiveTime(190 * 60_000), "3h 10m");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(12_400), "12k");
  assert.equal(formatTokenCount(3_400_000), "3.4M");
  assert.equal(usageLine({ activeMs: 125 * 60_000, tokens: { input: 1_000_000, output: 200_000, cacheRead: 0, cacheWrite: 0 }, cost: 0.4 }), "2h 5m · 1.2M tokens · $0.40");
  assert.equal(usageLine({ activeMs: 0, tokens: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }), "0m · 5 tokens");
});

test("usage retains the latest reported Codex windows independently of token totals", async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"usage-quota-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"sample.jsonl");
  write(file,[1,2].map(i=>({type:"event_msg",timestamp:at(i),payload:{type:"token_count",rate_limits:{
    primary:{used_percent:i*10,resets_at:T0/1000+600,window_minutes:300},secondary:{used_percent:105}
  }}})));
  const data=fileUsageOf(await parseSessionFile("codex",file));
  assert.deepEqual(summarizeUsage([data],T0,()=>"/").codexQuota,[{at:T0+120000,window:"primary",minutes:300,remaining:80,resetsAt:T0+600000}]);
  assert.equal(summarizeUsage([data],T0+180000,()=>"/").codexQuota,undefined);
});
