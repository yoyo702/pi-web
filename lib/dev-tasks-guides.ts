// Detailed rules of the development-tasks flow, delivered on demand instead of living in the Skill:
// the Skill stays a one-page entry, `dev_task_guide {topic}` returns one topic, the per-turn state
// breadcrumb (dev-tasks-breadcrumb.ts) names the topic that matches the current state, and the
// plan author's task gets `plan_contract` appended by the server. Moved verbatim from the former
// SKILL.md sections; edit the wording here.
export const GUIDE_TOPICS = ["align", "plan", "handover", "implement", "pipeline", "control", "closing", "plan_contract"] as const;
export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export const GUIDES: Record<GuideTopic, string> = {
  align: `- Once the user has agreed to the full flow, call \`dev_task_draft_start {title}\`. Keep the returned \`draftId\`. If the result has a \`notice\` (the folder is not a Git repository, so there will be no sub-agents, worktrees or parallel work), tell the user that first, in your own words, before aligning.
- Keep alignment cheap: every round trip re-reads the whole chat and every file write is another one. Answer from the code first; ask only what changes the result.
- Ask in batches: put 3–5 related questions in ONE message, numbered, each with your recommended answer ("建议：…") so the user can reply "都按建议" or only correct some. Ask a single question on its own only when the answer decides what you ask next.
- If the request is already specific (goal, scope and acceptance are clear from it and the code), do not interrogate: restate what you understood in a few lines, ask for one confirmation, then go straight to the plan.
- If you started the draft with a placeholder title, rename it as soon as the goal is clear (usually after the first answered batch): \`dev_task_draft_state {draftId, version, title}\` with a short real task name (no \`state\`). The card and the task list show this title. The server refuses to leave alignment (planning, author/reviewer roles) while the title is still a placeholder such as "需求对齐（待明确目标）"; the user can also rename the draft in the 任务 tab.
- Record decisions in \`dev-tasks/drafts/<draftId>/draft.md\` in checkpoints, not after every answer: once after each answered batch (write all of that batch's decisions together) and once in full before you leave alignment (sections: decisions, open questions, glossary, non-goals). Mark each one \`用户定\` or \`AI 定\`. The draft is the recovery point if the chat is compacted or the server restarts, so never leave an answered batch unrecorded when you move on.
- When alignment is clear, tell the user once that they can switch the rest to hands-off (无人介入) in the task card if they do not want to be involved any more; only the user can switch it on, never you. When it is on, \`dev_task_plan_ready\` confirms the plan for you (the result says so), one-way specs are approved after their review, and \`dev_task_finish\` completes the task: go on without waiting for them, and stop only where a person is still needed (spent budget, blocked or conflicting spec, failed review, dirty target, a final review that cannot complete).
- When alignment seems complete, run a \`reviewer\` role (\`dev_task_run_role\`, role \`reviewer\`) with the draft path and a short task (keep \`job.id\` and wait with \`tianforge_subagent_result {id, waitSeconds: 30}\`): "Read draft.md and the code. List only gaps where a wrong guess would change the result. No style comments." Merge its findings into ONE batch of questions for the user and update \`draft.md\` once.`,
  plan: `1. \`dev_task_draft_state {draftId, version, state: "planning"}\`.
2. \`dev_task_run_role {draftId, role: "author", task}\`. The author has no chat history, and \`task\` is limited to 16000 characters, so keep it short and point at files: the draft path (\`dev-tasks/drafts/<draftId>/draft.md\`), the repository paths to study, the output path \`dev-tasks/drafts/<draftId>/plan.json\`, and nothing about the schema: the server appends the plan.json contract (guide topic \`plan_contract\`) to the author's task itself. Tell the author to fill in each spec's \`context\` (the conventions and interface files its implementer must follow) and \`checks\` too: derive the commands from \`package.json\` scripts and the existing CI (for example \`npm ci\`, \`npm run lint\`, \`npm test\`); the \`test\` command must run only the given test files through \`{files}\`. Keep the returned \`job.id\`.
3. Wait with \`tianforge_subagent_result {id: job.id, waitSeconds: 30}\` (at most 30), repeating until the job ends. Report progress to the user briefly between waits.

1. \`dev_task_draft_state {draftId, version, state: "reviewing"}\`.
2. \`dev_task_run_role {draftId, role: "reviewer", task}\`. \`task\` is limited to 16000 characters: give the reviewer only the draft path, the \`plan.json\` path and, from round 2, the previous issue list (or a file holding it). Keep \`job.id\` and wait as in section 2. Do not pass the author's reasoning. Ask it to return issues as \`{id, severity: critical|important|minor, target: plan|tests, specId?, text}\` plus a verdict (\`resolved\` true/false) for every earlier issue. Check: acceptance covered by tests, specs independent, dependencies and file conflicts, door classification, missing edge cases; and that the plan is readable for a person: few specs, acceptance written as observable behavior (3 to 6 per spec), no splitting by technical layer.
3. Record the result with \`dev_task_plan_review_record {draftId, version, round, verdicts, issues, replies?}\`. Round numbers are 1, 2, 3 in order; new issue ids must be unique across rounds.
4. If critical or important issues remain, set state \`planning\`, run the author again with the issues and the plan path ("change the plan or rebut with a reason"), then review again. Record the author's answer as \`replies: [{issueId, action: "changed"|"rebutted", note}]\` in the next round.
5. After round 3, stop. Unresolved critical/important issues stay as disputes that the user must rule on when confirming.`,
  handover: `- Call \`dev_task_plan_ready {draftId, version}\` (state must be \`reviewing\` with at least one recorded round).
- If it returns \`errors\`, set state \`planning\`, pass the errors to the author and review again. Do not edit \`plan.json\` yourself to hide problems.
- On success tell the user: "请在卡片中确认" and summarize specs, doors, test coverage and any disputes. Stop; wait for the user. Do not claim confirmation. If the user sends the draft back, it returns to \`planning\` or \`reviewing\`; resume from step 2 or 3.
- \`dev_task_draft_state {state: "abandoned"}\` only when the user asks to drop the draft.`,
  implement: `- The card gives you \`taskId\`. Read \`dev-tasks/<taskId>/task.json\`, \`requirements.md\`, \`plan-review.md\` and each \`specs/<specId>/spec.md\`.
- If \`task.json\` has a \`targetBranch\`, it is a pipeline task: follow the \`pipeline\` guide (\`dev_task_guide {topic: "pipeline"}\`) instead of the rest of this section. Its spec statuses move only through the pipeline tools (a \`status\` through \`dev_task_spec_update\` is refused with 409). 合并后服务器会自动勾选该子 Spec 的步骤和验收项；不要手动勾选（an agent cannot untick a merged spec either).
- Work in the main workspace, spec by spec in \`dependsOn\` order; the server refuses (409) to start, tick or complete a spec whose dependency is not finished, so finish the dependency first. Write the tests listed in each spec's test cases first, watch them fail, then implement.
- Record progress as you go, not at the end: the user watches the card, which shows only what \`dev_task_spec_update\` recorded. After each finished step update it right away (the server reminds you after a long stretch without one).
- Update progress with \`dev_task_spec_update {taskId, version, specId, patch}\` where patch holds \`status\` (\`pending|in_progress|completed|blocked\`), \`steps\` (\`{id,text,status}\`) and/or \`checklist\` (\`{id,text,done}\`). Keep step ids stable; changed step text resets the step.
- Acceptance items were confirmed by the user: send the existing checklist with the same ids and texts and only toggle \`done\`. Adding, removing or rewriting an item is refused (403); if one is wrong, ask the user.
- Tick an acceptance item only with evidence: a command you ran and its observed result. Agent finishing, a reply or a process exit is not evidence. A spec can complete only when all its steps and acceptance items are done.
- When every spec is completed the task moves to status \`review\`, not completed. Stop there and tell the user: "请在任务标签中确认完成". Only the user marks the task complete (确认完成); never say the task is finished or completed yourself. Exception: a task the user set to hands-off (the note says so): call \`dev_task_finish {taskId}\` once all specs are done and summary.md exists; it completes the task on their pre-authorization.
- Doors only go up: \`dev_task_spec_door {taskId, version, specId, door: "one-way"}\` when you discover a spec is hard to undo. You cannot lower a door; ask the user.
- Record findings in \`research.md\` and a handoff in \`progress.md\` (changes, checks run and results, open issues, next action). When all specs finish, write \`summary.md\`.
- Never commit \`dev-tasks/\`, never push.`,
  pipeline: `Each sub-spec runs in its own worktree (small tasks: in the target workspace) through server-gated steps. Every pipeline tool returns the task summary and a \`next\` hint; \`dev_task_status {taskId}\` also returns \`next\` per spec. Follow \`next\`; the server refuses steps out of order. Drive the pipeline from the task's main chat (its runtime owns the sub-agents). You coordinate only: never edit the spec's code yourself.

Per sub-spec, in this order:

1. \`dev_task_spec_prepare {taskId, specId}\` — dependencies must be merged first. Creates the worktree, links or installs dependencies (Next.js projects and \`checks.linkDependencies: false\` always install; without \`checks.install\` they are blocked) and runs the baseline checks. Small tasks run the baseline in the target workspace, which must have no uncommitted changes: on a 409 ask the user to commit or stash, never do it yourself.
2. \`dev_task_spec_dispatch {taskId, specId, phase: "tests"}\` — the implementer writes only the tests and commits them. Wait with \`tianforge_subagent_result {id: job.id, waitSeconds: 30}\` until it ends, then \`dev_task_spec_job_ended {taskId, specId, jobId}\`.
3. \`dev_task_spec_red_check {taskId, specId}\` — the tests must fail before the implementation. If they pass, dispatch \`tests\` again with a \`note\` saying so.
4. \`dev_task_spec_review {taskId, specId, kind: "tests"}\` — wait, job_ended, then \`dev_task_spec_review_record {taskId, version, specId, kind: "tests"}\`. The server reads the verdict from the reviewer's own submission (its \`dev_task_submit_review\` call, else the last JSON object of its reply); you do not pass or restate it. A substantive review that came in neither form is recorded as not passed with its text as the issue (never as a pass). Record every finished review before starting another one of the same kind: a new review is refused (409) while a finished one is unrecorded, so a verdict you dislike cannot be replaced. If the output has no usable verdict (409, unparsable or truncated), it is marked unusable and you run the review again; the third unusable output blocks the spec (\`blockedBy: "unusable_reviews"\`): stop and tell the user; only the user's rejection in the dev-tasks tab lets it go on (a revision frees it only for a spec it restarts or drops), never dispatch it yourself. Rejected tests go back to step 2; the review issues are passed to the implementer automatically.
5. \`dev_task_spec_dispatch {phase: "implement"}\` — wait, job_ended.
6. \`dev_task_spec_green_check {taskId, specId}\` — the spec's tests must pass (exit 0) on the committed HEAD. If they fail, dispatch the same phase again with a \`note\` naming the failing tests. Code reviews only review the green commit.
7. \`dev_task_spec_review {kind: "code"}\` — wait, job_ended, then \`dev_task_spec_review_record {taskId, version, specId, kind: "code"}\` (verdict read from the reviewer's output, as in step 4). A failing review starts a fix round: \`dev_task_spec_dispatch {phase: "fix"}\` (the latest issues are passed automatically), then green check and review again. At most 5 fix rounds; rounds 4–5 use one higher thinking level.
8. \`dev_task_spec_merge {taskId, specId}\` — squash-merges the reviewed commit into the target branch and runs the post-merge checks. A commit after the review needs a new green check and review (and a new approval for one-way doors). A failing check rolls the target back only if nothing else changed there; otherwise the merge commit stays and the user decides (revert or keep). 合并后服务器会自动勾选该子 Spec 的步骤和验收项；不要手动勾选.

Documentation sub-spec (\`kind: "docs"\`, id \`docs\`, or \`docs-2\`, \`docs-3\`, … after a revision that changes a merged one): full tasks whose plan has \`docs\` get it automatically; it depends on every other spec. After all code specs are merged, run it in this order: \`dev_task_spec_prepare\` → \`dev_task_spec_dispatch {phase: "implement"}\` (the implementer updates only the listed doc paths against the merged code) → \`dev_task_spec_review {kind: "code"}\` + \`dev_task_spec_review_record\` → \`dev_task_spec_merge\` (one \`docs: …\` commit). It has no tests: skip the tests dispatch, red check, test review and green check (the server refuses them). Its change may only touch the listed doc paths: the review and the merge are refused (409, naming the other paths) otherwise. Fix rounds, one-way approval and the merge gates work as for other specs.

Main workspace mode (the task says \`workspace: "main"\`, chosen by the user when confirming): no worktrees; each spec is prepared, implemented, reviewed and squashed into one commit directly on the target branch in the project directory, one spec at a time (preparing a second one is refused until the first is merged or handled). The target workspace must stay clean: stop and tell the user when it is dirty.

Parallel work: specs without unmerged dependencies may be prepared and dispatched at the same time, but at most 2 sub-agents run per chat (4 across the server); start the next one when a job ends. Merge one spec at a time.

Stop and hand over to the user (explain the reason and the log path) when a spec is:

- \`blocked\` — preparation, a check or a merge failed (\`blockedReason\` has the log path);
- \`conflict\` — the squash merge conflicted; only after the user agrees, dispatch \`phase: "merge_target"\` (the implementer merges the target branch inside the worktree), then green check and review code again;
- \`review_failed\` — 5 fix rounds did not pass the code review;
- \`awaiting_approval\` — a one-way door passed review and waits for the user's approval in the dev-tasks tab, then merge;
- \`rejected\` — the user rejected it; dispatch \`fix\` (the user's reason is passed to the implementer automatically).

\`interrupted\` means a sub-agent or step was lost (for example a server restart); \`next\` names the step to repeat. Re-dispatching starts a new sub-agent; the worktree is kept. When every spec (the docs spec included) is merged the task waits in \`review\`: continue with the \`closing\` guide.`,
  control: `- A user message that begins with \`【自动推进】\` is an automatic wake (the task's \`autoAdvance\` is on): call \`dev_task_status {taskId}\` first, then continue the pipeline only for the listed reasons (specs and events). Stop for anything the user must decide.
- When \`dev_task_status\` shows the task paused (\`paused.reason\` \`user\`, \`budget\` or \`revision\`), over budget, \`cancelled\` or \`reverted\`, stop and tell the user why. Do not prepare, dispatch, review or merge; the server refuses it anyway. Cancelled and reverted tasks are read-only.
- Pause, resume, cancel, budget changes, 整体撤回 (revert), 改需求 (revise), approvals and the auto-advance switch are user actions in the card or tab only. Never do them yourself or claim they were done.
- During a revision (\`paused.reason: "revision"\`), \`dev_task_status {taskId}\` also returns the open revision draft (\`revision: {draft, plan}\`). Follow the \`align\`, \`plan\` and \`handover\` guides on that draft (\`dev_task_status {draftId}\`); \`draft.md\` starts as the task's current requirements. In the revised \`plan.json\`, keep spec ids, copy the task's current \`size\` and each live spec's current \`door\` (a revision never lowers a door), remove dropped specs and add new ones with new ids. A merged spec cannot be changed: drop it and add the change under a new id. Never list the docs sub-spec in \`specs\`: edit \`docs\` instead and the server keeps, restarts, re-adds (as \`docs-<n>\` when the old one is merged) or drops it. The user confirms the revision in the card; only the user can abandon it, never you.`,
  closing: `Final review, once every spec is merged, nothing runs and the target workspace is clean on the locked branch:

1. \`dev_task_final_review {taskId}\` — starts the read-only \`finalReviewer\` on the whole task diff. Wait with \`tianforge_subagent_result {id: job.id, waitSeconds: 30}\` until it ends.
2. \`dev_task_final_review_record {taskId, version}\` — the server reads the verdict (\`can_complete\`, \`cannot_complete\`, \`fix_then_complete\`) from the reviewer's own submission (\`dev_task_submit_review\`, else the last JSON object of its reply). Never state, pass or guess a verdict. Record every finished final review before running another: step 1 is refused (409) while a finished review is unrecorded. On a 409 without a usable verdict (unparsable or truncated) the output is marked unusable: run step 1 again; the third unusable output in a cycle blocks the task.
3. \`fix_then_complete\`: add exactly ONE fix spec with \`dev_task_add_fix_spec {taskId, version, title, reason, goal, acceptance, steps, testCases}\` (\`reason\` names the review issues it fixes). When an issue is a stale or missing document, the fix spec may update that documentation too (list it in its steps and acceptance). Run it through the full pipeline (\`pipeline\` guide) (tests, red check, test review, implement, green check, code review, merge), then call \`dev_task_final_review\` again. One fix round per review cycle.
4. \`cannot_complete\`, or a second verdict that is not \`can_complete\`, blocks the task (\`finalReview.blockedReason\`). Stop and tell the user why, with the issue list: only the user can accept the result as it is (按现状接受) or revise the requirements (改需求). Do not add fix specs, re-review or work around it.
5. A new commit on the target after a passing review needs a new final review before completion (after a user acceptance, a new acceptance).

Rulings: for every non-trivial call you make on the user's behalf without asking (a scope interpretation, a trade-off, a skipped option), record \`dev_task_ruling {taskId, decision, reason, cost}\` — what you decided, why, and what it costs if it is wrong. At most 100 per task; merge wording when full. Questions that need the user stay questions: a ruling never replaces asking.

Summary: after a \`can_complete\` verdict, or after the user accepted a blocked final review (按现状接受), and before telling the user the task is ready, write \`summary.md\` (\`node dev-tasks/task.cjs write TASK_ID summary --version V --file F\`) with these sections:

\`\`\`
# 总结
## 最终行为        what the feature does now, for the user
## 关键决定        main design decisions and why
## 代码入口        files and functions to start reading from
## 验证证据        checks and tests run, with their results
## 遗留限制        known gaps and follow-ups
## 裁定清单        every ruling: decision, reason, cost
\`\`\`

Then tell the user: "请在任务标签中确认完成". Only the user presses 确认完成, except for a hands-off task, where you call \`dev_task_finish {taskId}\` instead and report the result.`,
  plan_contract: `The author writes this to \`dev-tasks/drafts/<draftId>/plan.json\`:

\`\`\`
{ "schemaVersion": 1,
  "size": "small" | "full",              // "small" iff exactly one spec
  "specs": [ 1-20 of {
    "id": "^[a-z0-9][a-z0-9_-]{0,89}$", "title": ≤120, "position": ≤500 (may be ""),
    "goal": ≤4000, "scope": ≤4000,
    "acceptance": [1-8 strings ≤500],   // what a person can check, in plain words
    "steps": [1-12 strings ≤500],
    "files": [0-200 of {"path": ≤300, "action": "create"|"modify"|"test"}],
    "interfaces": {"consumes": [0-50 ≤500], "produces": [0-50 ≤500]},
    "constraints": [0-50 ≤500], "reviewFocus": [0-50 ≤500],
    "context": [0-20 of {"path": ≤300 repo-relative file or "dir/", "reason": ≤300}],   // optional
    "door": "one-way" | "two-way", "doorReason": ≤500,
    "dependsOn": [spec ids, ≤20, no cycles, no self],
    "testCases": [1-12 of {"id": segment, "acceptance": index into acceptance, "given","when","then": ≤500,
                 "kind": "unit"|"api"|"browser", "file": ≤300}] } ],
  "conflicts": [0-50 of {"path": ≤300, "specIds": [existing ids], "note": ≤2000}],
  "docs": [0-50 of {"path": ≤300, "change": ≤2000,   // path relative to the repository top level, unique, not under dev-tasks/
             "action": "modify"|"create",          // optional, default modify
             "door": "one-way"|"two-way"}],        // optional; only counts outside AGENTS.md and docs/
                                                    // spec ids docs / docs-<n> are always reserved for the server; specs never carry a "kind";
                                                    // full plans with docs: at most 19 specs
  "checks": {                           // commands the pipeline runs, each ≤2000 characters
    "install": "npm ci",                 // optional: installs dependencies in a new worktree
    "baseline": [0-10 commands],         // must pass before any work, e.g. "npm run lint"
    "test": "node --test {files}",       // runs only the spec's test files: {files} is replaced by them
    "postMerge": [0-10 commands],        // run in the target after each merge, e.g. "npm test"
    "timeoutSeconds": 60-3600,           // optional, default 900
    "linkDependencies": false } }        // optional: never link node_modules (Next.js projects never are)
\`\`\`

Write the plan for a person first. The user confirms goals and acceptance criteria; steps, files, interfaces and test cases are for the agents and are folded away in the confirmation view.

- Few specs: usually 1 to 3. Split only into slices that can be built and reviewed on their own (or in parallel), never by technical layer alone (model / service / UI of the same feature).
- \`goal\`: one or two plain sentences. \`acceptance\`: 3 to 6 per spec, each one observable behavior in the user's words (what someone can do or see; no file or function names); never implementation tasks or restated steps.
- \`testCases\`: one per acceptance item; fold edge cases into that case's \`then\` text instead of adding more cases. \`steps\`: 4 to 8 coarse steps. The server refuses a spec with more than 8 acceptance items, 12 steps or 12 test cases.

Rules: \`context\` lists the few files the implementer and reviewers must follow (the AGENTS.md or docs that state the conventions, the interface file the spec builds on, one good example); the server inlines them in the briefs (12 KB per file, 32 KB in total, directories only as a name list), so keep it to about 8 and never list files the spec itself changes; derive \`checks\` from the project's \`package.json\` scripts and existing CI, never invent commands; the \`test\` command must accept \`{files}\` (for a Node project typically \`node --test {files}\` or \`npx vitest run {files}\`, with \`npm test\` as a post-merge check); every acceptance item needs at least one test case; two specs that create or modify the same file need a dependsOn order; one-way door means hard to undo (public API, data format, migration, deletion); each spec should be a coherent, independently verifiable slice; write strings as UTF-8 JSON.`,
};
