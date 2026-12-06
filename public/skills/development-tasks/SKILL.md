---
name: development-tasks
description: Applies to any non-trivial request (features, refactors, multi-file changes, anything that needs a plan). Trivial requests (a question, a single small edit) are handled directly without a draft. For non-trivial ones, ask once whether to use the full flow; if the user agrees, plan with them in chat (aligned draft, author and reviewer sub-agents, plan review), hand the plan to the user for confirmation in the card, then implement it spec by spec. Also continue an existing dev-tasks task.
---

# Development tasks

Judge the size of every request first. Trivial requests (a question, a single small edit in one file) are handled directly: no draft, no tools from this Skill. For a non-trivial request, ask exactly once: "这个要按完整流程走吗（对齐 → 方案评审 → 你确认 → 实施）？" Call `dev_task_draft_start` only after the user agrees; if they decline, handle the request directly.

Records live in the ignored `dev-tasks/` folder: drafts in `dev-tasks/drafts/<draftId>/` (`draft.md`, `plan.json`, `review.json`), confirmed tasks in `dev-tasks/<taskId>/` (`task.json`, `requirements.md`, `plan-review.md`, `specs/<specId>/spec.md`, `research.md`, `progress.md`, `summary.md`). Use the `dev_task_*` tools (`dev_task_status {draftId}` returns `{draft, plan: {plan, planVersion, errors, review, disputes}}`); every write checks a `version`, so pass the latest one and retry after a 409 conflict.

Rules that always apply:

- Start every turn that touches a draft or task with `dev_task_status` (with `draftId` or `taskId`). Disk state wins over chat memory.
- Only the user confirms a plan, by pressing Confirm in the card. Never say a task is confirmed or created. Never change a draft to confirmed yourself.
- Never commit `dev-tasks/` or push.
- Do not implement anything before the user has confirmed.

## 1. Align (draft state `aligning`)

- Once the user has agreed to the full flow, call `dev_task_draft_start {title}`. Keep the returned `draftId`.
- Ask exactly one question per message. Answer from the code first; ask only what changes the result.
- Write each decision into `dev-tasks/drafts/<draftId>/draft.md` immediately (sections: decisions, open questions, glossary, non-goals). Mark each one `用户定` or `AI 定`.
- When alignment seems complete, run a `reviewer` role (`dev_task_run_role`, role `reviewer`) with the draft path and a short task (keep `job.id` and wait with `tianforge_subagent_result {id, waitSeconds: 30}`): "Read draft.md and the code. List only gaps where a wrong guess would change the result. No style comments." Merge its findings into one round of questions for the user, still one question per message, and update `draft.md`.

## 2. Plan (state `planning`)

1. `dev_task_draft_state {draftId, version, state: "planning"}`.
2. `dev_task_run_role {draftId, role: "author", task}`. The author has no chat history, and `task` is limited to 16000 characters, so keep it short and point at files: the draft path (`dev-tasks/drafts/<draftId>/draft.md`), the repository paths to study, the output path `dev-tasks/drafts/<draftId>/plan.json`, and "read `dev-tasks/SKILL.md`, section 'plan.json contract', for the exact schema and rules". Tell the author to fill in `checks` too: derive the commands from `package.json` scripts and the existing CI (for example `npm ci`, `npm run lint`, `npm test`); the `test` command must run only the given test files through `{files}`. Keep the returned `job.id`.
3. Wait with `tianforge_subagent_result {id: job.id, waitSeconds: 30}` (at most 30), repeating until the job ends. Report progress to the user briefly between waits.

## 3. Review (state `reviewing`, at most 3 rounds)

1. `dev_task_draft_state {draftId, version, state: "reviewing"}`.
2. `dev_task_run_role {draftId, role: "reviewer", task}`. `task` is limited to 16000 characters: give the reviewer only the draft path, the `plan.json` path and, from round 2, the previous issue list (or a file holding it). Keep `job.id` and wait as in section 2. Do not pass the author's reasoning. Ask it to return issues as `{id, severity: critical|important|minor, target: plan|tests, specId?, text}` plus a verdict (`resolved` true/false) for every earlier issue. Check: acceptance covered by tests, specs independent, dependencies and file conflicts, door classification, missing edge cases.
3. Record the result with `dev_task_plan_review_record {draftId, version, round, verdicts, issues, replies?}`. Round numbers are 1, 2, 3 in order; new issue ids must be unique across rounds.
4. If critical or important issues remain, set state `planning`, run the author again with the issues and the plan path ("change the plan or rebut with a reason"), then review again. Record the author's answer as `replies: [{issueId, action: "changed"|"rebutted", note}]` in the next round.
5. After round 3, stop. Unresolved critical/important issues stay as disputes that the user must rule on when confirming.

## 4. Hand over

- Call `dev_task_plan_ready {draftId, version}` (state must be `reviewing` with at least one recorded round).
- If it returns `errors`, set state `planning`, pass the errors to the author and review again. Do not edit `plan.json` yourself to hide problems.
- On success tell the user: "请在卡片中确认" and summarize specs, doors, test coverage and any disputes. Stop; wait for the user. Do not claim confirmation. If the user sends the draft back, it returns to `planning` or `reviewing`; resume from step 2 or 3.
- `dev_task_draft_state {state: "abandoned"}` only when the user asks to drop the draft.

## 5. Implement (after the user confirmed)

- The card gives you `taskId`. Read `dev-tasks/<taskId>/task.json`, `requirements.md`, `plan-review.md` and each `specs/<specId>/spec.md`.
- If `task.json` has a `targetBranch`, it is a pipeline task: follow section 6 instead of the rest of this section. Its spec statuses move only through the pipeline tools; `dev_task_spec_update` may only update steps and tick acceptance there (a `status` is refused with 409).
- Work in the main workspace, spec by spec in `dependsOn` order. Write the tests listed in each spec's test cases first, watch them fail, then implement.
- Update progress with `dev_task_spec_update {taskId, version, specId, patch}` where patch holds `status` (`pending|in_progress|completed|blocked`), `steps` (`{id,text,status}`) and/or `checklist` (`{id,text,done}`). Keep step ids stable; changed step text resets the step.
- Acceptance items were confirmed by the user: send the existing checklist with the same ids and texts and only toggle `done`. Adding, removing or rewriting an item is refused (403); if one is wrong, ask the user.
- Tick an acceptance item only with evidence: a command you ran and its observed result. Agent finishing, a reply or a process exit is not evidence. A spec can complete only when all its steps and acceptance items are done.
- When every spec is completed the task moves to status `review`, not completed. Stop there and tell the user: "请在任务标签中确认完成". Only the user marks the task complete (确认完成); never say the task is finished or completed yourself.
- Doors only go up: `dev_task_spec_door {taskId, version, specId, door: "one-way"}` when you discover a spec is hard to undo. You cannot lower a door; ask the user.
- Record findings in `research.md` and a handoff in `progress.md` (changes, checks run and results, open issues, next action). When all specs finish, write `summary.md`.
- Never commit `dev-tasks/`, never push.

## 6. 实施流水线 (pipeline tasks, `targetBranch` set)

Each sub-spec runs in its own worktree (small tasks: in the target workspace) through server-gated steps. Every pipeline tool returns the task summary and a `next` hint; `dev_task_status {taskId}` also returns `next` per spec. Follow `next`; the server refuses steps out of order. Drive the pipeline from the task's main chat (its runtime owns the sub-agents). You coordinate only: never edit the spec's code yourself.

Per sub-spec, in this order:

1. `dev_task_spec_prepare {taskId, specId}` — dependencies must be merged first. Creates the worktree, links or installs dependencies (Next.js projects and `checks.linkDependencies: false` always install; without `checks.install` they are blocked) and runs the baseline checks. Small tasks run the baseline in the target workspace, which must have no uncommitted changes: on a 409 ask the user to commit or stash, never do it yourself.
2. `dev_task_spec_dispatch {taskId, specId, phase: "tests"}` — the implementer writes only the tests and commits them. Wait with `tianforge_subagent_result {id: job.id, waitSeconds: 30}` until it ends, then `dev_task_spec_job_ended {taskId, specId, jobId}`.
3. `dev_task_spec_red_check {taskId, specId}` — the tests must fail before the implementation. If they pass, dispatch `tests` again with a `note` saying so.
4. `dev_task_spec_review {taskId, specId, kind: "tests"}` — wait, job_ended, then `dev_task_spec_review_record {taskId, version, specId, kind: "tests"}`. The server reads the verdict from the reviewer's own output (its last JSON object); you do not pass or restate it. If the output has no verdict (409), run the review again. Rejected tests go back to step 2; the review issues are passed to the implementer automatically.
5. `dev_task_spec_dispatch {phase: "implement"}` — wait, job_ended.
6. `dev_task_spec_green_check {taskId, specId}` — the spec's tests must pass (exit 0) on the committed HEAD. If they fail, dispatch the same phase again with a `note` naming the failing tests. Code reviews only review the green commit.
7. `dev_task_spec_review {kind: "code"}` — wait, job_ended, then `dev_task_spec_review_record {taskId, version, specId, kind: "code"}` (verdict read from the reviewer's output, as in step 4). A failing review starts a fix round: `dev_task_spec_dispatch {phase: "fix"}` (the latest issues are passed automatically), then green check and review again. At most 5 fix rounds; rounds 4–5 use one higher thinking level.
8. `dev_task_spec_merge {taskId, specId}` — squash-merges the reviewed commit into the target branch and runs the post-merge checks. A commit after the review needs a new green check and review (and a new approval for one-way doors). A failing check rolls the target back only if nothing else changed there; otherwise the merge commit stays and the user decides (revert or keep).

Parallel work: specs without unmerged dependencies may be prepared and dispatched at the same time, but at most 2 sub-agents run per chat (4 across the server); start the next one when a job ends. Merge one spec at a time.

Stop and hand over to the user (explain the reason and the log path) when a spec is:

- `blocked` — preparation, a check or a merge failed (`blockedReason` has the log path);
- `conflict` — the squash merge conflicted; only after the user agrees, dispatch `phase: "merge_target"` (the implementer merges the target branch inside the worktree), then green check and review code again;
- `review_failed` — 5 fix rounds did not pass the code review;
- `awaiting_approval` — a one-way door passed review and waits for the user's approval in the dev-tasks tab, then merge;
- `rejected` — the user rejected it; dispatch `fix` (the user's reason is passed to the implementer automatically).

`interrupted` means a sub-agent or step was lost (for example a server restart); `next` names the step to repeat. Re-dispatching starts a new sub-agent; the worktree is kept. When every spec is merged the task waits in `review`: write `summary.md` and ask the user to confirm completion in the dev-tasks tab.

## 7. 自动推进、暂停、预算与修订

- A user message that begins with `【自动推进】` is an automatic wake (the task's `autoAdvance` is on): call `dev_task_status {taskId}` first, then continue the pipeline only for the listed reasons (specs and events). Stop for anything the user must decide.
- When `dev_task_status` shows the task paused (`paused.reason` `user`, `budget` or `revision`), over budget, `cancelled` or `reverted`, stop and tell the user why. Do not prepare, dispatch, review or merge; the server refuses it anyway. Cancelled and reverted tasks are read-only.
- Pause, resume, cancel, budget changes, 整体撤回 (revert), 改需求 (revise), approvals and the auto-advance switch are user actions in the card or tab only. Never do them yourself or claim they were done.
- During a revision (`paused.reason: "revision"`), `dev_task_status {taskId}` also returns the open revision draft (`revision: {draft, plan}`). Follow sections 1–4 on that draft (`dev_task_status {draftId}`); `draft.md` starts as the task's current requirements. In the revised `plan.json`, keep spec ids, copy the task's current `size` and each live spec's current `door` (a revision never lowers a door), remove dropped specs and add new ones with new ids. A merged spec cannot be changed: drop it and add the change under a new id. The user confirms the revision in the card; only the user can abandon it, never you.

## plan.json contract

The author writes this to `dev-tasks/drafts/<draftId>/plan.json`:

```
{ "schemaVersion": 1,
  "size": "small" | "full",              // "small" iff exactly one spec
  "specs": [ 1-20 of {
    "id": "^[a-z0-9][a-z0-9_-]{0,89}$", "title": ≤120, "position": ≤500 (may be ""),
    "goal": ≤4000, "scope": ≤4000,
    "acceptance": [1-50 strings ≤500],
    "steps": [1-100 strings ≤500],
    "files": [0-200 of {"path": ≤300, "action": "create"|"modify"|"test"}],
    "interfaces": {"consumes": [0-50 ≤500], "produces": [0-50 ≤500]},
    "constraints": [0-50 ≤500], "reviewFocus": [0-50 ≤500],
    "door": "one-way" | "two-way", "doorReason": ≤500,
    "dependsOn": [spec ids, ≤20, no cycles, no self],
    "testCases": [1-100 of {"id": segment, "acceptance": index into acceptance, "given","when","then": ≤500,
                 "kind": "unit"|"api"|"browser", "file": ≤300}] } ],
  "conflicts": [0-50 of {"path": ≤300, "specIds": [existing ids], "note": ≤2000}],
  "docs": [0-50 of {"path": ≤300, "change": ≤2000}],
  "checks": {                           // commands the pipeline runs, each ≤2000 characters
    "install": "npm ci",                 // optional: installs dependencies in a new worktree
    "baseline": [0-10 commands],         // must pass before any work, e.g. "npm run lint"
    "test": "node --test {files}",       // runs only the spec's test files: {files} is replaced by them
    "postMerge": [0-10 commands],        // run in the target after each merge, e.g. "npm test"
    "timeoutSeconds": 60-3600,           // optional, default 900
    "linkDependencies": false } }        // optional: never link node_modules (Next.js projects never are)
```

Rules: derive `checks` from the project's `package.json` scripts and existing CI, never invent commands; the `test` command must accept `{files}` (for a Node project typically `node --test {files}` or `npx vitest run {files}`, with `npm test` as a post-merge check); every acceptance item needs at least one test case; two specs that create or modify the same file need a dependsOn order; one-way door means hard to undo (public API, data format, migration, deletion); each spec should be a coherent, independently verifiable slice; write strings as UTF-8 JSON.

## Continue an existing task

Run `dev_task_status {taskId}` (or without ids to list drafts and tasks), read the files above, check the actual code, then resume the matching phase. Do not pick an unrelated task automatically.

## CLI fallback

If the tools are unavailable, use the helper from the project root. It prints JSON and has no confirm command.

```sh
node dev-tasks/task.cjs draft-start --title "Title" --session SESSION_ID
node dev-tasks/task.cjs draft-show DRAFT_ID
node dev-tasks/task.cjs draft-state DRAFT_ID --version V --state planning|reviewing|abandoned
node dev-tasks/task.cjs review DRAFT_ID --version V --file round.json
node dev-tasks/task.cjs plan-ready DRAFT_ID --version V
node dev-tasks/task.cjs show TASK_ID
node dev-tasks/task.cjs spec-update TASK_ID SPEC_ID --version V --file patch.json
node dev-tasks/task.cjs spec-door TASK_ID SPEC_ID --version V --door one-way
node dev-tasks/task.cjs read|write TASK_ID requirements|research|progress|summary [--version V --file F]
```
