---
name: development-tasks
description: Plan a development task collaboratively in chat, then create project-local task records only after the user explicitly confirms the agreed goal, scope and acceptance criteria. Also continue or summarize an existing dev-notes task. Do not require task records for ordinary questions or small edits.
---

# Development tasks

## Discuss first

The chat is the planning workspace. The task panel displays the results; it is not a separate form the user must fill in.

When the user invokes this skill to plan work, read relevant code and use the conversation to understand what they want. Draft the goal, scope, bounded implementation tasks and verifiable acceptance criteria yourself. Resolve repository-answerable questions through inspection. Ask about missing product decisions only when the answer affects the result.

Show the proposed plan in chat and revise it with the user. Do not create a task card, task directory, PRD or implementation plan file while the discussion is still open. Do not implement the proposed feature merely because the user asked to discuss it. Wait for explicit confirmation to generate the agreed task, such as “按这个生成任务”. Existing authorization for implementation still applies after task creation; task creation alone does not expand scope or permissions.

## Create the confirmed task

After explicit confirmation, assemble a temporary UTF-8 JSON file inside the ignored `dev-notes/` directory containing:

- `title`: a short task name, up to 120 characters.
- `goal`: the agreed goal, scope, exclusions and any ordered subtasks, up to 8000 characters.
- `acceptance`: 1–100 concrete acceptance criteria, each up to 500 characters.
- `steps`: 1–100 agreed development steps as strings, each up to 500 characters. The helper creates stable IDs and pending statuses. For older tasks without steps, do not invent a completion percentage.
- Optional `sessions`: known conversation references as `{engine: "pi" | "claude" | "codex", id}`. Use actual IDs only; omit unknown references.

Then run the project-local helper:

```sh
node dev-notes/task.cjs create --file dev-notes/.confirmed-plan.json --confirmed
```

The `--confirmed` flag records the explicit creation intent; never pass it before the user's confirmation. The helper writes the task JSON and Markdown into a new directory under `dev-notes/` and prints the real task ID and version. Report the created task briefly; an inline card above the chat composer will find it from disk. Known session references associate it with this chat; without a reference it appears explicitly as a project task. All records stay local and excluded from Git.

## Continue an existing task

Read `dev-notes/<id>/task.json`, `requirements.md`, `research.md` and `progress.md`. Check the actual code and validation; previous notes are context, not proof of current behavior. Do not pick an unrelated task automatically.

Set `in_progress` when work begins, `review` when implementation is ready for remaining verification, or `blocked` when missing input or an external change prevents progress. Keep `nextAction` concrete. Update `steps` at meaningful milestones: `pending`, `in_progress`, or `completed`. Keep step IDs stable. Development progress and evidence-backed acceptance progress are distinct; do not check acceptance merely because a coding step finished.

Keep requirements in `requirements.md`, findings and decisions in `research.md`, and a concise handoff in `progress.md`: changes, checks actually run and their results, unresolved issues, and the next useful action. Update at meaningful milestones and before stopping. Preserve useful existing content without copying the conversation or tool output wholesale.

Use the helper for versioned, atomic updates shared with the web panel:

```sh
node dev-notes/task.cjs show TASK_ID
node dev-notes/task.cjs update TASK_ID --version VERSION --status in_progress --next "Next useful action"
node dev-notes/task.cjs update TASK_ID --version VERSION --file /absolute/path/to/task-patch.json
node dev-notes/task.cjs check TASK_ID ITEM_ID --version VERSION --done true
node dev-notes/task.cjs read TASK_ID progress
node dev-notes/task.cjs write TASK_ID progress --version FILE_VERSION --file /absolute/path/to/draft.md
```

`show` returns the task's `version`; `read` returns a document's independent `version`. Re-read and reconcile conflicts rather than bypassing them. `update --file` accepts `title`, `status`, `nextAction`, `checklist`, `steps` or `sessions`. Steps have `id`, `text`, `status`; new or renamed steps start pending. Checklist items have `id`, `text`, `done`; preserve existing IDs, creation time, session links and unrelated fields. New or changed acceptance items start unchecked. Keep the card and requirement document aligned after an agreed scope change.

Task status is `planned`, `in_progress`, `blocked`, `review` or `completed`. Acceptance progress measures evidence-backed passed criteria, not elapsed time, completed coding steps, an assistant's claims or a process exit. Mark passed only after verification; invalidate it when its evidence no longer applies.

## Finish

Write `summary.md` with resulting behavior, important decisions, implementation entry points, validation evidence and remaining limitations. Set `completed` only when agreed criteria pass.

Update existing formal project documentation only when the finished work changes documented behavior and the user's scope supports it. Do not export every summary, stage process records, or commit automatically. Keep existing project instructions and permissions. This skill does not authorize other agents, external messages or unrelated work.
