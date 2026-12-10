---
name: development-tasks
description: Applies to any non-trivial request (features, refactors, multi-file changes, anything that needs a plan). Trivial requests (a question, a single small edit) are handled directly without a draft. For non-trivial ones, ask once whether to use the full flow; if the user agrees, plan with them in chat (aligned draft, author and reviewer sub-agents, plan review), hand the plan to the user for confirmation in the card, then implement it spec by spec. Also continue an existing dev-tasks task.
---

# Development tasks

Judge the size of every request first. Trivial requests (a question, a single small edit in one file) are handled directly: no draft, no tools from this Skill. For a non-trivial request, ask exactly once: "这个要按完整流程走吗（对齐 → 方案评审 → 你确认 → 实施）？" Call `dev_task_draft_start` only after the user agrees; if they decline, handle the request directly.

Records live in the ignored `dev-tasks/` folder: drafts in `dev-tasks/drafts/<draftId>/` (`draft.md`, `plan.json`, `review.json`), confirmed tasks in `dev-tasks/<taskId>/` (`task.json`, `requirements.md`, `plan-review.md`, `specs/<specId>/spec.md`, `research.md`, `progress.md`, `summary.md`). Use the `dev_task_*` tools; every write checks a `version`, so pass the latest one and retry after a 409 conflict.

Rules that always apply:

- Disk state wins over chat memory. The `<dev-task-state>` note shows where you are; call `dev_task_status` (with `draftId` or `taskId`) when you need a `version` for a write, the full records (`full: true`), or the note is missing or looks outdated. Every write returns the new version.
- Only the user confirms a plan (Confirm in the card) and confirms completion (in the task tab). Never say a task is confirmed or completed; never change a draft to confirmed yourself. One exception, the user's own switch: when they turn on 无人介入 (hands-off) in the web, the server confirms the plan, approves one-way specs and `dev_task_finish` completes the task on their pre-authorization, and the tool results say so. You can never turn it on yourself.
- Do not implement anything before the user has confirmed.
- Never commit `dev-tasks/` or push.
- Server refusals (409/403/400) are the rules, not obstacles: report them, never work around them.

## How the flow guides you

The stages are: align (draft `aligning`) → plan (`planning`) → review (`reviewing`) → hand over (`awaiting_confirmation`, the user confirms) → implement → close (final review, rulings, `summary.md`, the user confirms completion).

Each turn the server adds a short `<dev-task-state>` note for this chat's open draft or task: where you are, what to do next, and which guide topic has the details. Follow it. Pipeline tools also return a `next` hint per spec; follow `next`, the server refuses steps out of order. For the full rules of a stage call `dev_task_guide {topic}` (topics: `align`, `plan`, `handover`, `implement`, `pipeline`, `control`, `closing`, `plan_contract`) when you enter that stage or are unsure; do not guess from memory.

## Continue an existing task

Run `dev_task_status {taskId}` (or without ids to list drafts and tasks), read the files above, check the actual code, then resume the matching stage with its guide. Do not pick an unrelated task automatically.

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
