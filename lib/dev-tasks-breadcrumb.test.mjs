import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": new URL("..", import.meta.url).pathname.replace(/\/$/, "") } });
const { stageBreadcrumb, DRAFT_STAGE_LINES } = await jiti.import("./dev-tasks-breadcrumb.ts");
const { GUIDES, GUIDE_TOPICS } = await jiti.import("./dev-tasks-guides.ts");

const draft = (state, overrides = {}) => ({ id: "d-1", title: "Demo draft", state, ...overrides });
const spec = (id, status) => ({ id, status });
const task = (overrides = {}) => ({ id: "t-1", title: "Demo task", status: "in_progress", stage: "implementation", targetBranch: "main", autoAdvance: false, paused: null, specs: [spec("a", "pending")], ...overrides });
const next = (_task, item) => `next-of-${item.id}`;
const note = (input) => stageBreadcrumb({ drafts: [], tasks: [], next, ...input });

test("no open draft or task means no note", () => {
  assert.equal(note({}), null);
  assert.equal(note({ drafts: [draft("confirmed"), draft("abandoned")], tasks: [task({ status: "completed" }), task({ status: "cancelled" }), task({ status: "reverted" })] }), null);
});

test("every open draft state has its own lines and a guide topic", () => {
  for (const state of ["aligning", "planning", "reviewing", "awaiting_confirmation"]) {
    const text = note({ drafts: [draft(state)] });
    assert.match(text, /^<dev-task-state>\n/);
    assert.match(text, /d-1「Demo draft」/);
    assert.match(text, /dev_task_guide \{topic: "/);
    assert.ok(text.includes(DRAFT_STAGE_LINES[state].lines[0]), state);
  }
  assert.match(note({ drafts: [draft("reviewing", { revisionOf: "t-1" })] }), /修订草稿 d-1/);
});

test("a pipeline task lists only unmerged specs with their next step, capped, plus the closing hint when all merged", () => {
  const specs = [spec("m", "merged"), spec("x", "dropped"), ...Array.from({ length: 8 }, (_, index) => spec(`s${index}`, "ready"))];
  const text = note({ tasks: [task({ specs })] });
  assert.match(text, /- s0 \[ready\] → next-of-s0/);
  assert.doesNotMatch(text, /- m \[|- x \[/);
  assert.match(text, /另有 2 个未合并子 Spec/);
  assert.match(text, /dev_task_guide \{topic: "pipeline"\}/);
  const closing = note({ tasks: [task({ specs: [spec("m", "merged")] })] });
  assert.match(closing, /dev_task_final_review/);
  assert.match(closing, /topic: "closing"/);
  assert.match(note({ tasks: [task({ specs: [spec("m", "merged")], finalReview: { blockedReason: "审查未通过" } })] }), /整体审查受阻：审查未通过/);
});

test("a paused, revising, non-pipeline or auto-advance task says what to do", () => {
  assert.match(note({ tasks: [task({ paused: { reason: "budget" } })] }), /预算用完[\s\S]*不要准备、派发/);
  assert.match(note({ tasks: [task({ paused: { reason: "revision", draftId: "d-9" } })] }), /需求修订中（草稿 d-9）/);
  assert.match(note({ tasks: [task({ targetBranch: undefined })] }), /主工作区[\s\S]*topic: "implement"/);
  assert.match(note({ tasks: [task({ autoAdvance: true })] }), /【自动推进】/);
});

test("the note stays small even for a busy task", () => {
  const specs = Array.from({ length: 20 }, (_, index) => spec(`spec-${index}`, "reviewing"));
  const text = note({ tasks: [task({ specs })], drafts: [draft("planning")] });
  assert.ok(text.length < 2500, `${text.length} characters`);
  assert.ok(Math.max(...text.split("\n").map((line) => line.length)) < 400);
});

test("every tool named in the notes and guides is a registered tool", () => {
  const registered = new Set();
  for (const file of ["dev-tasks-extension.ts", "dev-tasks-pipeline-tools.ts", "pi-subagent-extension.ts", "dev-tasks-submit-review.ts"]) {
    // A tool registered with `name: "x"` or exported as a constant (the reviewers' child-only submit tool).
    for (const match of readFileSync(new URL(`./${file}`, import.meta.url), "utf8").matchAll(/(?:name: |_TOOL = )"((?:dev_task|tianforge_subagent)_[a-z_]+)"/g)) registered.add(match[1]);
  }
  assert.ok(registered.has("dev_task_guide") && registered.has("dev_task_spec_merge") && registered.has("tianforge_subagent_result"));
  const texts = [
    ...Object.values(DRAFT_STAGE_LINES).flatMap((stage) => stage.lines),
    note({ tasks: [task({ paused: { reason: "budget" } }), task({ id: "t-2", targetBranch: undefined }), task({ id: "t-3", specs: [spec("m", "merged")] })], drafts: [draft("aligning")] }),
    ...GUIDE_TOPICS.map((topic) => GUIDES[topic]),
  ].join("\n");
  const unknown = [...new Set([...texts.matchAll(/\b((?:dev_task|tianforge_subagent)_[a-z_]+)\b/g)].map((match) => match[1]))].filter((name) => !registered.has(name));
  assert.deepEqual(unknown, []);
});

test("every guide topic named by a note exists", () => {
  const text = [note({ drafts: ["aligning", "planning", "reviewing", "awaiting_confirmation"].map((state, index) => draft(state, { id: `d-${index}` })) }), note({ tasks: [task({ paused: { reason: "user" } })] })].join("\n");
  for (const match of text.matchAll(/topic: "([a-z_]+)"/g)) assert.ok(GUIDE_TOPICS.includes(match[1]), match[1]);
});
