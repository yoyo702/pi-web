import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SUB_AGENT_STALL_MS, runningSubAgents, stalledLabel, subAgentDuration, subAgentStalled, subAgentStatus } = await jiti.import("./sub-agents.ts");

test("a running sub-agent without events for five minutes is stalled", () => {
  const agent = { status: "running", startedAt: 0, updatedAt: 1_000 };
  assert.equal(subAgentStalled(agent, 1_000 + SUB_AGENT_STALL_MS - 1), false);
  assert.equal(subAgentStalled(agent, 1_000 + SUB_AGENT_STALL_MS), true);
  assert.equal(stalledLabel(agent, 1_000 + 7 * 60_000 + 59_000), "No activity for 7m");
  assert.equal(subAgentStalled({ ...agent, status: "completed" }, 10 * SUB_AGENT_STALL_MS), false);
});

test("durations run to now while running and to the last event once finished", () => {
  assert.equal(subAgentDuration({ status: "running", startedAt: 0, updatedAt: 0 }, 42_000), "42s");
  assert.equal(subAgentDuration({ status: "running", startedAt: 0, updatedAt: 0 }, 3 * 60_000 + 5_000), "3m");
  assert.equal(subAgentDuration({ status: "failed", startedAt: 0, updatedAt: 65 * 60_000 }, 99 * 60_000), "1h 5m");
  assert.deepEqual([subAgentStatus({ status: "completed" }).label, subAgentStatus({ status: "interrupted" }).id], ["Done", "ended"]);
  assert.equal(runningSubAgents([{ status: "running" }, { status: "failed" }, { status: "running" }]), 2);
  assert.equal(runningSubAgents(undefined), 0);
});
