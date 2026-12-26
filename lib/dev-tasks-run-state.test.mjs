import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { devTaskRunState, durationText, STALL_AFTER_MS } = await createJiti(import.meta.url).import("./dev-tasks-run-state.ts");

const NOW = Date.parse("2026-12-15T10:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const step = (status) => ({ id: "s", text: "t", status });
const spec = (id, status, extra = {}) => ({ id, title: `Spec ${id}`, status, steps: [step("completed"), step("pending")], jobs: [], ...extra });
const task = (overrides = {}) => ({ schemaVersion: 2, status: "in_progress", updatedAt: at(1), autoAdvance: true, paused: null, specs: [spec("a", "implementing")], ...overrides });
const ctx = (overrides = {}) => ({ now: NOW, mainRunning: false, waiting: 0, ...overrides });

test("durations read naturally", () => {
  assert.equal(durationText(20_000), "Less than a minute");
  assert.equal(durationText(5 * 60_000), "5 min");
  assert.equal(durationText(65 * 60_000), "1 h 5 min");
  assert.equal(durationText(120 * 60_000), "2 h");
});

test("a running sub-agent says what it does, for which spec and for how long, plus the progress", () => {
  const state = devTaskRunState(task({ specs: [spec("a", "implementing", { jobs: [{ phase: "implement", status: "running", startedAt: at(4) }] }), spec("b", "merged")] }), ctx());
  assert.equal(state.kind, "running");
  assert.equal(state.headline, "Running · Implementer coding (Spec a)");
  assert.deepEqual(state.parts, ["Elapsed 4 min", "Spec 1/2 · Steps 2/4"]);
  assert.equal(state.stalled, false);
  const two = devTaskRunState(task({ specs: [spec("a", "implementing", { jobs: [{ phase: "implement", status: "running", startedAt: at(4) }] }), spec("b", "reviewing", { jobs: [{ phase: "code_review", status: "running", startedAt: at(1) }] })] }), ctx());
  assert.match(two.parts.join(" "), /Plus 1 other active subagent/);
  assert.match(two.headline, /Implementer coding/, "the oldest one is described");
});

test("the final review's job counts", () => {
  const state = devTaskRunState(task({ specs: [spec("a", "merged")], finalReview: { cycleStart: 1, rounds: [], job: { phase: "final_review", status: "running", startedAt: at(2) } } }), ctx());
  assert.equal(state.headline, "Running · Reviewer checking the entire task (Entire task)");
});

test("without a pipeline job, the main chat running counts as running", () => {
  const state = devTaskRunState(task(), ctx({ mainRunning: true }));
  assert.equal(state.kind, "running");
  assert.equal(state.headline, "Main chat running");
  assert.match(state.parts[0], /Last update · 1 min ago/);
});

test("stopped for a reason: paused, held by a Stop or waiting for the person", () => {
  assert.match(devTaskRunState(task({ paused: { reason: "budget" } }), ctx()).headline, /Paused \(Budget exhausted\)/);
  assert.match(devTaskRunState(task({ paused: { reason: "user" } }), ctx()).headline, /paused by you/);
  assert.equal(devTaskRunState(task(), ctx({ wakeStatus: { state: "held", since: at(3) } })).kind, "held");
  assert.equal(devTaskRunState(task(), ctx({ waiting: 2 })).headline, "Needs attention · 2 items");
  // A pause explains the silence even while a job is still finishing.
  assert.equal(devTaskRunState(task({ paused: { reason: "user" }, specs: [spec("a", "implementing", { jobs: [{ phase: "implement", status: "running", startedAt: at(1) }] })] }), ctx()).kind, "paused");
});

test("idle: nothing running and nothing explains it; stalled after ten quiet minutes", () => {
  const quiet = devTaskRunState(task({ updatedAt: at(3) }), ctx());
  assert.equal(quiet.kind, "idle");
  assert.equal(quiet.headline, "Idle");
  assert.equal(quiet.stalled, false);
  assert.match(quiet.parts.join(" "), /Auto-advance resumes/);
  const stuck = devTaskRunState(task({ updatedAt: at(STALL_AFTER_MS / 60_000 + 2) }), ctx());
  assert.equal(stuck.stalled, true);
  assert.match(stuck.headline, /Idle for 12 min. May be stalled./);
  assert.match(devTaskRunState(task({ updatedAt: at(3), autoAdvance: false }), ctx()).parts.join(" "), /Auto-advance off/);
});

test("the last activity is the newest of the record and every job", () => {
  const state = devTaskRunState(task({ updatedAt: at(30), specs: [spec("a", "implementing", { jobs: [{ phase: "tests", status: "completed", startedAt: at(20), endedAt: at(2) }] })] }), ctx());
  assert.match(state.parts[0], /Last update · 2 min ago/);
});

test("an ended task shows its outcome and nothing else", () => {
  assert.deepEqual(devTaskRunState(task({ status: "completed" }), ctx()), { kind: "ended", headline: "Completed", parts: [], stalled: false });
});

test("a task waiting for the person's completion is waiting, not stalled", () => {
  const merged = [spec("a", "merged")];
  const state = devTaskRunState(task({ status: "review", specs: merged, updatedAt: at(30) }), ctx());
  assert.equal(state.kind, "waiting-you");
  assert.equal(state.headline, "Awaiting completion confirmation");
  assert.equal(state.stalled, false);
  // A final review that has not passed is still the agents' turn.
  const pending = devTaskRunState(task({ status: "review", specs: merged, updatedAt: at(30), finalReview: { cycleStart: 1, rounds: [] } }), ctx());
  assert.equal(pending.kind, "idle");
  const passed = devTaskRunState(task({ status: "review", specs: merged, updatedAt: at(30), finalReview: { cycleStart: 1, rounds: [{ round: 1, verdict: "can_complete" }] } }), ctx());
  assert.equal(passed.kind, "waiting-you");
  // Hands-off finishes itself.
  assert.equal(devTaskRunState(task({ status: "review", specs: merged, updatedAt: at(30), autonomy: "hands-off" }), ctx()).kind, "idle");
});

test("a paused task with sub-agents still running says they finish", () => {
  const running = spec("a", "implementing", { jobs: [{ phase: "implement", status: "running", startedAt: at(2) }] });
  const state = devTaskRunState(task({ paused: { reason: "user" }, specs: [running] }), ctx());
  assert.equal(state.kind, "paused");
  assert.match(state.headline, /1 running subagent will finish/);
});
