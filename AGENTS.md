# TianForge pi - Development Notes

## Quick Start

```bash
npm run dev   # port 30141
```

Typecheck: `node_modules/.bin/tsc --noEmit`  
Lint: `npm run lint`  
**Never run `next build` during dev** — pollutes `.next/` and breaks `npm run dev`.

Pi runtime packages (`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) are pinned together at **0.87.1** in `package.json` and `package-lock.json`. Restart the server after dependency upgrades so existing in-process sessions do not retain the old SDK. This version adds built-in Opus 5.5 support; an intermediary's Claude Code version rejection can still occur independently of the installed Pi version.

---

## Architecture

```
Browser                Next.js Server              AgentSession (in-process)
  │                        │                               │
  ├─ GET /api/sessions ────▶ reads ~/.pi/agent/sessions/   │
  ├─ GET /api/sessions/[id] reads .jsonl file directly     │
  ├─ GET /api/agent/running/events ───▶ running ids + bounded background events
  │                        │                               │
  ├─ send message ─────────▶ POST /api/agent/[id]          │
  │                        │   startRpcSession() ─────────▶│ createAgentSession()
  │                        │   session.send(cmd) ─────────▶│ session.prompt()
  │                        │                               │
  ├─ SSE connect ──────────▶ GET /api/agent/[id]/events    │
  │                        │   session.onEvent() ◀─────────│ session.subscribe()
  │◀── data: {...} ─────────│                               │
```

**Session browsing** (read-only): reads `.jsonl` files through SDK `SessionManager` helpers and `lib/session-reader.ts` — no AgentSession created.  
**Sending a message**: `startRpcSession()` in `lib/rpc-manager.ts` creates an AgentSession in-process.

---

## File Map

```
app/api/
  sessions/route.ts               GET  list all sessions
  session-groups/route.ts         GET/PATCH project-scoped Pi feature groups (save/assign/delete); assign supports includeDescendants, archive overlay and revision conflicts
  sessions/new/route.ts           POST {cwd, groupId}: persist an empty grouped Pi session without starting an agent or sending a prompt
  sessions/[id]/route.ts          GET/PATCH/DELETE session; GET supports paged context; PATCH {name?, archived?}
  sessions/[id]/context/route.ts  GET ?leafId=&limit=&beforeEntryId= — paged branch context
  sessions/[id]/meta/route.ts     GET cheap stat() probe { modified, size }
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET dedicated SSE stream with coalesced message updates
  agent/running/events/route.ts   GET running ids + bounded background session events
  agent/running/route.ts          GET workspace status snapshots after a workspace_refresh hint; read-only, no runtime startup
  auth/all-providers/route.ts     GET API-key provider list
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  archive/projects/route.ts       GET archived projects | PATCH {path, cwd, label, archived:true} / {path, archived:false}
  favorites/route.ts              GET starred conversations | PATCH {kind, id, title, cwd, projectRoot?, favorite:true} / {kind, id, favorite:false}
  favorites/projects/route.ts     GET starred projects | PATCH {path, cwd, label, favorite:true} / {path, favorite:false}
  favorites/files/route.ts        GET starred files | PATCH {path, projectRoot, favorite:true} / {path, favorite:false} / {from, to} (rename)
  favorites/groups/route.ts       PATCH {target:{type:conversation,kind,id}|{type:project|file,path}, group|null} / {from, to|null} (rename/ungroup) → every favorite list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  access/route.ts                 GET LAN/Tailscale access origins and reachability
  git/repositories/route.ts       GET Git repositories found under a workspace
  message-search/route.ts         GET ?q= → {results, truncated}: sessions whose messages contain q, archived ones left out
  git/overview/route.ts           POST {cwds} (≤30) → {repositories: GitOverviewEntry[]} branch/changes/ahead-behind per project, read-only (no fetch); a folder that is not a repository gets `nested` entries for the repositories inside it (≤20)
  home/route.ts                   GET user home directory
  models/route.ts                 GET { models, modelList, defaultModel }
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/test/route.ts     POST test a configured model/provider
  instructions/route.ts          GET/PUT native Pi/Claude/Codex global/project instruction files; version conflicts (409), private backups and atomic saves
  projects/route.ts              GET/PATCH shared project catalog (membership/names); per-project changes, one-time local migration, SSE snapshots
  project-groups/route.ts        GET/PATCH project group metadata (save/assign/delete/reorder); revision conflicts, private archive storage; never starts a runtime
  plugins/route.ts                GET/POST package plugin management
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/search/route.ts          GET/POST skills.sh search
  worktrees/route.ts              GET/POST/DELETE git worktrees

server/
  workspace-status.cjs process-wide bus for terminal/Codex run status; coalesces notify() calls and forwards snapshots to the running-status SSE
  server-code.cjs      notes the server's own modules changed on disk since they were loaded (5 s scan of require.cache) and publishes `server_code` on the status bus for the restart notice
  memory-diagnostics.cjs bounded numeric memory history (30 s / 240 samples, 120 cleanup records), process-global sampler, five-minute numeric logs; no request/session object retention
  memory-attribution.cjs fixed operation/source labels with process memory/resource deltas and rate-limited growth logs; opt-in 1–120 s sampling heap profile, top allocation stacks/files only, no debugger port or object values
  notifications.cjs    activity notification log (~/.pi-web/notifications.json, PI_WEB_NOTIFICATIONS_FILE); each new entry is also sent by web-push.cjs
  web-push.cjs         Web Push to subscribed devices: VAPID key + subscriptions in ~/.pi-web/push.json (0600, PI_WEB_PUSH_FILE; VAPID sub PI_WEB_PUSH_SUBJECT), RFC 8291/8292 with node:crypto + global fetch (no redirects); endpoints limited to the browser push services (no SSRF), drops devices on 404/410; each device keeps its own `events` (approval/failed/completed, default all) and only hears those
  terminal-hook.cjs    run by the Claude Code hooks of a Claude terminal (`working|waiting|approval|idle`); POSTs {token, activity, detail} to /api/terminal-hook (loopback-only, the terminal's own token instead of a login), always exits 0 silently
  terminal-hook-api.cjs  POST /api/terminal-hook: token check via terminal-manager reportHookActivity; this-machine peers only (403)
  task-templates.cjs   saved Claude/Codex terminal launches (~/.pi-web/task-templates.json, 0600, PI_WEB_TASK_TEMPLATES_FILE; tests and e2e always set it); read on every call, max 100, `cwd` null = every workspace; permission modes and model/prompt rules come from `agents/launch-options.cjs`, shared with terminal-manager so a saved template is valid exactly when it can run
  task-templates-api.cjs GET /api/task-templates?cwd= · POST · PUT/DELETE /:id (400/404/405/409); mutations cross-origin rejected even without a password
  task-schedules.cjs   private atomic schedule snapshots + 200 ended run records (~/.pi-web/task-schedules.json, PI_WEB_TASK_SCHEDULES_FILE); workspace scopes, version conflicts, file locks; task settings are copied from a saved template
  task-schedule-time.cjs once/interval/daily/weekly occurrence calculation in an explicit IANA time zone; missing DST times skipped, repeated times run once
  task-scheduler.cjs   process-wide scheduler with a cross-process leader lock, durable claims, two active jobs, overlap/missed-run skips and bounded timeouts; starts after listen, stops before terminal shutdown
  task-schedules-api.cjs GET/POST /api/task-schedules?cwd= · PUT/DELETE /:id · POST /:id/run and /:runId/stop; same-origin writes and authorized workspaces only
  web-push-api.cjs     POST /api/push {endpoint?} → {publicKey, subscribed, events}; /api/push/subscribe {subscription, events?}; /api/push/events {endpoint, events}; /api/push/unsubscribe {endpoint}; JSON only, cross-origin rejected even without a password

lib/
  access-links.ts      classifies and formats LAN/Tailscale addresses
  agent-client.ts      typed fetch helper for /api/agent commands
  draft-store.ts       draft snapshots, persisted through chat-storage.ts (IndexedDB text + images)
  chat-storage.ts      browser-local recovery for drafts and chat queues; AppShell waits for hydration, recovered queues pause
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  file-index-listing.ts file listing behind /api/file-index (streamed git ls-files, async walk fallback); one shared, cancelable build per project with progress (?progress=1)
  explorer-drop.ts     Explorer drag and drop: drag data type, target folder for a drop (null when it would do nothing)
  markdown.ts          shared markdown helpers
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  session-diagnosis.ts pure check of session JSONL (torn/malformed lines, duplicates, broken parent links) + repaired content
  session-file-repair.ts backup (.bak) + atomic rewrite of a damaged session file; refuses if the file changed meanwhile
  session-file-cache.ts incremental parsed-entry cache for read-only session loads
  session-snapshot-cache.ts bounded recent-session memory + IndexedDB cache
  session-background-sync.ts reduces background events into cached snapshots
  background-session-event.ts bounds events broadcast to inactive sessions
  git-repositories.ts discovers nested Git repositories within an allowed workspace
  git-overview.ts     cross-project Git overview: one `git --no-optional-locks status --porcelain=v2 --branch` per project, 4 at a time
  git-overview-summary.ts GitOverviewEntry type, row badges and attention order (client-safe)
  task-template-variables.ts `{{project}}` `{{cwd}}` `{{branch}}` `{{file}}` `{{date}}` in template names/prompts: find, expand, missing-value messages
  git-repository-selection.ts selectGitRepository(): pick the repository Git Review shows for a project (localStorage + window event)
  tool-presets.ts     PRESET_NONE/DEFAULT/FULL + getPresetFromTools()
  types.ts            shared TypeScript types
  normalize.ts        normalizeToolCalls() — field name mismatch between file format and our types
  workspace-status-store.ts client store applying pushed terminals/codex_runtimes/claude_runtimes/running snapshots
  rail-activity.ts    project rail activity items (running / ended / recently completed) grouped per workspace, plus projects not open in the rail
  activity-center.ts  activity center sections (current workspace first), summaries, totals, new-notification diffing
  sub-agents.ts       RuntimeSubAgent (codex_runtimes `agents`), stall rule (5 min without events), durations and status labels
  favorite-groups.ts  favorite group names: normalize, shared name list, ungrouped-first sections
  project-groups.ts   ProjectGroup metadata and grouped rail ordering; independent of session/favorite groups
  recent-files.ts     recently opened files (this browser, localStorage) and path rename/removal helpers shared with starred files
  recent-conversations.ts newest Pi/Claude/Codex conversations for the activity center and quick switcher (merge, match, live state, loading)
  usage-stats.ts      GET /api/usage: run time, tokens and Pi cost from Pi/Claude/Codex session files, hourly buckets cached per file (size+mtime), appended lines read on their own
  usage-summary.ts    UsageReport types and token/cost/time formatting (client-safe)
  session-records.ts  Pi/Claude/Codex session folders (CLAUDE_CONFIG_DIR, CODEX_HOME) and record helpers shared by usage and message search
  message-search.ts   GET /api/message-search: `git grep` finds session files containing the query, the newest are parsed for user/assistant message matches (tool output skipped), ~2.5s budget; PI_WEB_MESSAGE_SEARCH_ROOT (e2e) replaces the real folders
  message-search-summary.ts MessageSearchResult types and messageQueryReady() (3 chars, 2 non-ASCII; client-safe)
  pi-web-archive.ts   archived Pi session ids and projects, starred conversations, projects and files (~/.pi-web/archive.json, 0600, PI_WEB_ARCHIVE_FILE; tests and e2e always set it); Pi's session files are never touched
  push-support.ts     whether this browser can use Web Push and why not (insecure origin, iOS Home Screen); VAPID key helpers
  worktree.ts         project/worktree resolution and git worktree operations
  workspace/
    tabs.ts           type definitions for tab kinds
    tab-kinds.ts      registry of tab kinds with slot and parse
    panel-state.ts    pure reducer for panel state
    panel-storage.ts  localStorage persistence with legacy-compatible keys

components/
  AppShell.tsx        layout + URL state + tab management
  ActivityCenter.tsx  "Workspace activity" panel opened by the rail bell and toolbar button (bottom sheet on phones): global overview, projects not in the rail, Git overview (GitOverview.tsx)
  ProjectGroups.tsx   project group editor and move picker; empty groups, bulk members, rename/remove; ProjectRail renders collapsible groups and drag targets
  RecentProjects.tsx  project rail history icon dialog: searchable browser-local recent projects, validates paths before reopening
  SubAgentList.tsx    a chat's sub-agents under its activity-center row (status, latest action, duration, "No activity for Nm")
  RecentConversations.tsx "Recent conversations" list in the activity center (starred ones first, then top 20 of all kinds, click to open)
  UsageOverview.tsx   "Usage" in the activity center: 24h/7d/30d totals, tokens per hour/day chart, per CLI, per project, top sessions (collapsed by default)
  ExplorerShortcuts.tsx collapsible "Starred" / "Recent" file lists above the Explorer tree
  FavoriteButton.tsx  star toggle for a Pi/Claude/Codex conversation (FAVORITE_COLOR)
  FavoriteGroups.tsx  FavoriteGroupButton (group menu for a starred item) + FavoriteGroupHeading (rename/ungroup)
  ServerRestartNotice.tsx "Server code changed … Restart the pi-web server" banner from the `server_code` status (dismissed per file set for the tab)
  ServerMemoryDiagnostics.tsx on-demand memory trend, resource counts, cleanup baselines and copied JSON in the pressure notice and Settings → Status & indicators
  PushNotificationsToggle.tsx "Notify this device" switch: permission, pushManager.subscribe, /api/push*; per-device event checkboxes while on
  MobileAccessDialog.tsx Settings-embedded LAN/Tailscale URL picker, copy action, and QR code
  SignedInDevices.tsx Settings → Devices: signed-in browsers (lib/device-label.ts names them), sign out one or all others
  SessionSidebar.tsx  session tree + FileExplorer
  SessionGroups.tsx   feature group view, grouped new session, activity counts, bulk membership editor, single/tree move action
  ChatWindow.tsx      chat composition + completion sound wrapper
  NoticeShelf.tsx     multiline selectable chat notices, scrollable recent list, copy/dismiss per item or all
  CopyTextButton.tsx  shared clipboard helper button with success/failure feedback
  ReplyReminder.tsx  persistent Pi reply hints above the composer and across workspaces; ReplyQuestion.tsx renders bounded Markdown previews
  ChatInput.tsx       input bar + model/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  ProductBrand.tsx    TianForge wordmark with smaller pi foundation mark
  BranchNavigator.tsx in-session branch switcher
  ChatMinimap.tsx     scroll minimap alongside the message list
  MarkdownBody.tsx    markdown renderer
  SettingsPanel.tsx   single settings shell for appearance, remote access, devices, models, skills, plugins, and status help
  ProductStatus.tsx   shared semantic status indicator and settings guide
  ModelsConfig.tsx    models.json editor (standalone or embedded in Settings)
  PluginsConfig.tsx   package plugin manager (standalone or embedded in Settings)
  SkillsConfig.tsx    loaded/search/installable skills (standalone or embedded in Settings)
  FileExplorer.tsx    file tree inside sidebar (drag rows onto folders to move, Alt/Ctrl copies; POST /api/workspace-files move/copy)
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          shared tab strip for center and right-panel tabs (close/lock/context menu)
  agents/
    TaskTemplateDialog.tsx New/Edit task template dialog; shared Claude/Codex terminal permission choices (`permissionOptions`) used by NewAgentDialog and AgentsPanel
    TaskTemplateBatchDialog.tsx "Run in projects…": starts an all-workspaces template in chosen rail projects; task-template-run.ts `runTaskTemplate(template, cwds)` fills variables per folder (branch via POST /api/git/overview, file from recent files) and POSTs /api/terminals one by one
    TaskSchedulesDialog.tsx Agents → Templates clock / template menu → Schedule…; next occurrence, pause/resume, run once, stop, edit/delete and run history/output; uses shared workspace SSE revision hints, not another polling loop
    use-dialog-escape.ts Escape closes the top dialog (capture phase, so the dialog underneath stays open)
  workspace/
    tab-views.tsx     view renderers for each tab kind
    CenterWorkspace.tsx keeps mounted Terminal/Codex tabs alive (Pi tab rendered by AppShell)
    SidePanel.tsx     renders the active right-panel tab or the "No file open" placeholder
    WorkspaceActions.tsx useWorkspaceActions hook for opening tabs
    TopBar.tsx        Pi session top bar (history, auto-name, branches, system prompt, stats)
    SessionFileCheck.tsx Session info → check/repair the session file (GET/POST /api/sessions/[id]/diagnose)

hooks/
  useAgentSession.ts  messages + streaming + SSE + fork/navigate/reconciliation logic
  useWorkspaceStatus.ts shared EventSource for /api/agent/running/events; feeds workspace-status-store
  useSessionListCollapse.ts bounded browser-local group/tree collapse preferences; temporary search expansion restores the prior layout
  useWorkspaceActivity.ts per-workspace (and not-in-rail project) activity computed once in AppShell, shared by the rail and the activity center
  useAudio.ts         completion sound + browser AudioContext unlock
  useDragDrop.ts      shared drag/drop state
  useIsMobile.ts      responsive breakpoint hook
  useMobileOverlayHistory.ts mobile back-button history for overlays; consume the temporary entry before session navigation to avoid a back/replace race
  usePanelResize.ts   drag-resizable panel widths + persistence
  useProjectWorkspaces.ts project rail workspace list + active project (localStorage)
                          membership/names sync through lib/project-catalog-client.ts and /api/projects; local selection/worktrees/session/pins/order stay in localStorage; SSE projects snapshots, focus/online reconcile, persistent pending edits
  server-list-store.ts createServerListStore: shared client copy of a server archive list (optimistic change, begin/set/refresh for other routes, only the latest request publishes, refetch on failure and when the tab returns)
  useArchivedProjects.ts shared client store of archived projects (server archive, optimistic changes)
  useFavoriteConversations.ts starred Pi/Claude/Codex conversations (server archive)
  useFavoriteProjects.ts starred projects (server archive), listed under Favorites in project search while closed
  useFavoriteFiles.ts starred files (server archive); Explorer, file viewer and quick switcher
  useFavoriteGroups.ts set/rename favorite groups across the three favorite stores (optimistic, server lists win)
  useProjectGroups.ts shared project group snapshot; bounded mutations, visibility/focus and existing rail refresh cadence
  useRecentFiles.ts   recently opened files (localStorage, synced across tabs), recorded by AppShell handleOpenFile
  useSessionMeta.ts   top-bar session stats, context usage, copy feedback, auto-name
  useTheme.ts         theme state
```

---

## Key Design Decisions & Traps

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Next.js hot-reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)
- `destroy()` must call the SDK's `inner.dispose()`: it aborts in-flight prompts/bash/compaction and detaches the agent. Without it a destroyed wrapper keeps streaming and appending to its session file, which recreates a file the user just deleted.
- `destroy()` first aborts work, then awaits `session_shutdown` while the extension ctx is valid, and finally calls `inner.dispose()` (5 s cleanup deadline). Otherwise plugins retain timers that access invalidated contexts. It returns a shared Promise; deletion, fork disposal and repair await it. `__piStopLocks` blocks reopening a session while cleanup still owns its file. Server shutdown awaits `__piShutdownSessions` alongside terminal cleanup.
- `onDestroy(cb)` supports multiple listeners, returns an unsubscribe function, and fires immediately if the wrapper is already dead. The registry uses it to drop the entry; `/api/agent/[id]/events` uses it to send `{ type: "session_closed" }` and end the SSE stream. The client closes its `EventSource` on that event instead of letting it auto-reconnect (which would immediately restart the idle session); the next prompt reconnects via `ensureEventsConnected`.

### Fork creates the branch from a separate SessionManager
`send("fork")` builds the new session file with a fresh `SessionManager` (`SessionManager.create` or `SessionManager.open(...).createBranchedSession`), so the wrapper's own `inner` session is never mutated. Older code called `AgentSession.fork()`, which mutated `inner` in place and forced an immediate `destroy()`; do not reintroduce it.

After forking, an idle source wrapper is destroyed so the next request reloads it cleanly. A wrapper that is still running is kept alive — destroying it would abort the running prompt — and its idle timer disposes it once the run finishes.

### Two kinds of branching — don't confuse them
- The composer's **Fork** button sends `fork_current`: copy the active branch **including its current leaf/latest reply** via `lib/session-fork.ts`, then open the independent session with an empty composer. It refuses while the source is running. Message-level `fork` retains its existing before-the-selected-message behavior.
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file. Shown as a child in the sidebar tree via `parentSession` header field.
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Session files can be fully rewritten
`parentSession` in the header is **display metadata only** — has zero effect on chat content. Safe to `writeFileSync` the entire file (pi does this itself during migrations). Used when cascade-reparenting children on delete.

### ToolCall field normalization
Pi stores toolCall blocks as `{type:"toolCall", id, name, arguments}` but `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeToolCalls()` in `lib/normalize.ts` handles this — called in both `session-reader.ts` (file load) and `ChatWindow.handleAgentEvent()` (streaming).

### New session tool preset
Tool names are passed at session creation (`POST /api/agent/new` → `toolNames[]`). For existing sessions, the active preset is inferred on mount via `get_tools` → `getPresetFromTools()`. When tools are fully disabled (`toolNames = []`), `rpc-manager.ts` passes an empty tool allow-list and forces `agent.state.systemPrompt = ""` after startup/reload/resource discovery.

### Model defaults for new sessions
`GET /api/models` returns `defaultModel` read from `~/.pi/agent/settings.json`. `ChatWindow` pre-selects this on mount for new sessions.

Before `set_model`, always refresh the session's ModelRuntime with `allowNetwork:false`, even when the model ID is already known. Saving or rotating a key in models.json otherwise leaves existing runtimes using an old credential configuration while the model picker, which loads a fresh runtime, already lists the provider. Refresh auth/model configuration without reloading extensions or clearing pending questions. Regression tests use temporary models/auth files and never send provider requests.

### SSE reconnect on page refresh mid-stream
On `ChatWindow` mount, `GET /api/agent/[id]` is called. If `state.isStreaming === true`, SSE is reconnected automatically. `thinkingLevel` and `isCompacting` are also synced from this response.

Pi SSE has no replay: subsequent `connected` frames must reload paged history and read-only state to fill missed messages. `lib/page-resume.ts` handles visible focus/online/pageshow/visibility bursts; resume forces selected/global SSE replacement even if the old stream still reports OPEN. `lib/session-read.ts` bounds history/state/meta reads to 10 s including JSON reception, uses no-store and cancellation; newer loads invalidate old reads, and local run/branch changes invalidate their results. Global run mismatches also reconcile the selected Pi view. Keep idle runtime release and explicit historical branch semantics. See docs/product/session-sync.md.

### Compaction SSE events
Newer pi emits `compaction_start` / `compaction_end`; older versions emitted `auto_compaction_start` / `auto_compaction_end`. `handleAgentEvent` accepts both sets to keep `isCompacting` in sync. Manual compact is a blocking POST — the button stays disabled until the response returns.

ChatWindow gives `isCompacting` priority over model waiting, tools and stale streaming drafts, including compaction-only sessions. Wrapper `context_recovery` progress travels on the selected session SSE (not the global background stream); get_state restores it after reload. Reconcile while either the model or compaction is active, so a missed compaction_end cannot leave the label stuck. Prompt settlement must not treat active compaction as idle. Clear old streaming drafts at compaction_start and ignore late deltas during compaction. A previous manual recovery's terminal status must not label a new native auto-compaction as failed.

### Cross-process session sync (terminal `pi` ↔ TianForge pi)
The same `.jsonl` can be edited by the terminal `pi` while it sits idle in the browser. There is no shared live channel, so:
- **Read**: when the tab regains focus/visibility *and* on a low-frequency poll (`IDLE_SESSION_POLL_MS`, visible + idle only), `useAgentSession` hits `GET /api/sessions/[id]/meta` (a single `stat()`, no parse). Only if `modified` differs from the last-loaded value does it do a full `loadSession` to the current tip. This keeps refreshes flicker-free when nothing changed. `lastLoadedModifiedRef` tracks the loaded mtime; `loadSession` sets it from the `modified` field the detail route already returns.
- **AppShell external refresh**: git panel + file tree + open-file diffs (`explorerRefreshKey`) and the session list (`refreshKey`) are bumped on tab focus and on a 20s visible-only poll, throttled to 1.5s. The file-content viewer already live-syncs via its own `fs.watch` SSE, so it is excluded.
- **Write**: `AgentSessionWrapper` caches `lastKnownMtimeMs` (captured on `start`/`agent_end`/`reload`). Before a `prompt`, `reloadIfChangedExternally()` reloads the in-process session if the on-disk mtime jumped >500ms past our last write — otherwise a stale in-memory tip would fork the tree and make external messages look "lost" in the linear view.
- **Hard limit**: pi session files are single-writer. Simultaneous prompts from both sides can still fork; the guards only cover "edit one side, then switch".

### Failure turns surface as assistant `errorMessage`, not a rejected prompt
Provider/API errors (e.g. a 400) do **not** reject `AgentSession.prompt()`. pi's `handleRunFailure` emits a normal assistant message with empty content, `stopReason: "error"`, and `errorMessage`, then resolves — so `rpc-manager` emits `prompt_done`, never `prompt_error`. The error lives on the message. `MessageView` renders a red "Request failed" banner (via `formatErrorMessage()`), and both the `blocks.length === 0` null-guard and `ChatWindow`'s group/final-answer split are relaxed so an empty-content error message is never folded away.

The error's **View request** button (`components/FailedRequestButton.tsx`) reads `/api/sessions/[id]/request?timestamp=&provider=&model=` without starting a runtime. `lib/request-diagnostics.ts` chains the SDK's `agent.onPayload` after extension edits, preserving its return value; only a matching assistant error saves the bounded body privately in agentDir/request-diagnostics (0700 directory, 0600 files). Keep one in-flight snapshot, clear it on turn boundaries/success/cancel/dispose, and never include it in SSE or conversation JSONL. Structured credentials and image/file bytes are omitted; text is capped at 2 MiB with an explicit truncated flag. Retain up to 100 failed requests / 64 MiB total. Old/evicted/external requests are unavailable, never reconstructed from today's instructions. Tests isolate storage with `PI_WEB_REQUEST_DIAGNOSTICS_DIR`; idle HMR wrappers reload through `requestDiagnosticsVersion`, active writers/questions/queues stay owned by their current wrapper.

### Pending Pi questions can be collapsed
`ExtensionDialog` keeps its input/checkbox state mounted when **View conversation** (or Escape outside IME composition) replaces the modal with a small **Continue answering** bar. Collapsing is browser UI state only: never send `extension_ui_response`, cancel, or abort for this action. The component is keyed by session id and request id, so a different question starts expanded with a fresh draft.

Pi prose replies that explicitly ask for confirmation use `replyPending` notification metadata, independently of read receipts. Keep the hint until a new ordinary prompt, a newer outcome, or explicit dismissal; this is an inferred reply request, never a tool approval or an automatic answer. The workspace waiting item does not keep a runtime alive. Reply Markdown keeps newlines; preview links/media are inert. Automatic remembered leaves use `followLeaf=1` on detail reads to follow a unique continuation even after a background turn finished; explicitly pinned historical nodes stay exact. Never guess a branch across a fork. See docs/product/reply-reminders.md.

### Custom instructions
Settings → Custom instructions (`components/CustomInstructions.tsx`) edits native files through `/api/instructions` and `lib/instruction-files.ts`: Pi's agent directory, `$CODEX_HOME`/`~/.codex`, or `$CLAUDE_CONFIG_DIR`/`~/.claude` for global rules; the displayed project cwd for project rules. Existing overrides/fallback files and symlinks are preserved, with private backups under Pi's agent directory (`instruction-backups/`, outside project Git trees) and a loaded-version check before atomic writes. Pi and Codex can share a project's AGENTS.md. The two scopes keep independent drafts and unsaved versions; saving one never replaces the other's draft/version. Main source files are discovered separately from a live Pi runtime's loaded files and resource-change status. Clearing a Codex override may switch the active source; its returned text and version must change together. Pi fingerprints instruction/system files at global and ancestor scopes and reloads on the next idle prompt (never during an active turn); Claude/Codex require a new session or runtime restart. Never start/stop an agent just to read or save these settings. Tests use temporary agent/config homes and allowed-root files, never real user instructions.

### Pi context overflow recovery
Bounded summaries must use `agent.streamFunction` with SDK `normalizeContext()` when available, preserving request/header hooks and provider settings; use `cacheRetention:none` and a separate routing id per summary request. At the output cap, length retries shrink only the new transcript chunk, reserving the previous rolling summary and system prompt. Explicit recovery races `session_compact` and `session_compact_failed` hooks against its cancellation/deadline, then awaits SDK unwinding before releasing the writer; never race and abandon the entire SDK compact operation.
Apply SDK `convertToLlm()` before serializing summary transcripts too, not only when estimating tokens; `!!` / `excludeFromContext` commands and output must never enter a summary request or checkpoint. Explicitly pass the current `agent.onPayload` to summary request options: calling `agent.streamFunction` alone does not invoke it. Preserve asynchronous mutations and replacement payloads from `before_provider_request`.
Rolling summary requests aim for under 2000 tokens, start with an 8192-token output allowance, and reserve input space in small-context models. On `length`, retry the same unconsumed input at most twice, raising output only up to the model/context-safe 16384 cap and reducing the segment when already capped. Never checkpoint or feed a truncated summary forward. Report segment/attempt/output limit; per-request and total recovery deadlines still apply. Prompt changes invalidate older summary fingerprints. Idle HMR wrappers with an older recovery version reload; active tasks/questions/queues remain owned by their original writer.
Compaction failures have a persistent `CompactionFailure` card with multiline selectable/copyable diagnostics; keep transient Notices' five-second behavior. `context-recovery-status-store.ts` stores only bounded terminal status fields privately per hashed session id. Native SDK compaction events feed `observeCompaction`; do not override a forced recovery's first error. Read-only agent/session state routes restore saved terminal status after runtime release without starting one. Test status storage under `PI_WEB_CONTEXT_RECOVERY_STATUS_DIR`, never real user agent files. Old failures that were never recorded cannot be reconstructed from summary checkpoints alone.
Estimate only model-facing content after SDK `convertToLlm()`. Never serialize full AgentMessages for token estimates: tool `details` can contain tens of KB of local edit metadata behind a tiny model-visible result. Keep real tool arguments (including fields named `data`), system sections and tool schemas in the estimate; skip excluded bash messages and transport-only signatures/usage/diagnostics. The early compaction threshold and final request input budget are separate. Local guard errors/logs include the estimate and budget and are not provider-measured overflow. Compare measured input with input+cacheRead+cacheWrite, excluding output.
`lib/context-recovery.ts` uses the SDK context meter's current usage-backed projection before idle sends: require a successful measured response from the same model/provider on the active branch, with no later context edit/compaction invalidating it. Unknown/stale/mismatched usage falls back to model-facing text estimates. Plugins may retain raw history that they have already removed from requests; never force compaction just because that raw text is large while valid live usage is small. Do not invoke context hooks speculatively to measure history. The independent guard still checks final context after package transforms. Explicit recovery can compact retained history regardless of the live reading. Bounded rolling summaries use the session's ModelRuntime, with UTF-8 chunk budgets including the previous summary; empty/error/length/aborted summaries never checkpoint. SDK remains responsible for firstKeptEntryId, persistence and the single overflow retry. The compatibility bridge tags exact cancellation objects returned by @cortexkit/pi-magic-context's public loaded handlers; never bypass unrelated extension cancellations merely because Magic Context is installed. Install the hidden no-op compaction hook so native-only sessions also use bounded summaries. Reinstall runner/transform guards after resource reload. Intermediate recoverable overflow message/agent_end events are deferred until agent_settled, or discarded when recovery starts a new attempt. `recover_context` refuses a running session and saves a private backup under agentDir/context-recovery-backups before recovering in place. See docs/product/context-recovery.md. All automated recovery tests use temporary sessions and faux providers, not real credentials or personal session files.

Web recovery uses `recover_context` with `background:true`; acknowledgement is not completion. Read `get_state.contextRecovery` for progress and terminal errors, including when reopening the panel on another device. Summary requests time out after 120 seconds without new output, with a separate 10-minute maximum duration; only nonempty text/thinking deltas renew the idle timer (the first response also grants time for initial output), never pings/empty deltas. Provider `timeoutMs` must use the longer absolute limit. Total budget scales with history segments (15–60 minutes) using the maximum request duration. Timeout changes keep the existing summary fingerprint so completed segments can resume. Persist completed rolling summaries and cursors privately under agentDir/context-recovery-progress, fingerprinted against the exact history/prompt/model; retry can resume, mismatches restart, and native checkpoint success removes the temporary journal. Retry transient connection/provider failures (both thrown and assistant error responses) at most twice per segment with abortable 1s/2s backoff, separate from the two length retries; preserve cursors, reject partial output and do not retry auth/billing/validation/cancellation or expired deadlines. Publish retry_wait/retryAt and the actual summaryAttempt; diagnostic requestErrorCode contains only bounded standard codes, never nested error objects. Race cancellation against non-cooperative providers and discard late results. Prefer streamSimple to track response/output stages; metadata-only logs must never include transcript, summary or credentials. Preserve the first request error even if SDK cleanup later hits the overall deadline. `abort_compaction` cancels recovery too. Keep the writer busy until SDK compaction settles. Idle wrappers retained by HMR are recreated when `contextRecoveryVersion` changes; never replace an active writer. Browser status reads have deadlines and show connection failures separately from recovery failures.

### Running state SSE + reconciliation
- Global `server_memory` snapshots and `/api/server-memory` expose actual heap/admission and last cleanup counters without loading an agent. AppShell's ServerMemoryNotice persists while work is paused, supports same-origin JSON cleanup and copied diagnostics, and updates on recovery; ordinary chat notices still expire after five seconds. At 85% or explicit cleanup skip only the idle grace period, never active command/work/question guards. Refused submissions do not refresh lastWorkAt. Controller/monitor changes require restarting the actual Node process; do not replace an old live global controller or claim HMR upgraded its CJS monitor.
- `server/memory-diagnostics.cjs` records numeric-only samples every 30 s (max 240) and cleanup events (max 120), sharing one unreferenced timer across HMR. Record through a fixed numeric allow-list and clone reports; never retain wrappers, requests, module exports, paths, messages or arbitrary caller objects. New controllers record each cleanup; an older live controller exposes only its latest cleanup per sample (`cleanupHistoryMode:sampled`) until restart. `/api/server-memory?diagnostics=1` returns the bounded report; default GET/SSE never include history. View/copy in the pressure notice or Settings → Status & indicators, with no browser polling or task submission. Five-minute `[pi-web memory-sample]` logs are numerical only; growth is evidence for diagnosis, never automatic proof of a leak.
- For code attribution, use `node scripts/diagnose-memory.mjs --url https://127.0.0.1:30141 --capture 60` (omit `--capture` for a read). It authenticates privately using `PI_WEB_PASSWORD`, `PI_WEB_PASSWORD_FILE` or the dev password file. `server/memory-attribution.cjs` records only fixed operation/source labels and numerical before/after deltas for session start/read/list/disposal, service/resource loads, heavy commands and the entire prompt Promise. Keep 200 completed / 128 active records; never retain callback arguments, wrappers or error objects. Deltas are process-wide correlation: tracked overlap and background Pi flags do not account for every concurrent task or GC, and nested totals cannot be added. GET `/api/server-memory/attribution` is read-only; same-origin JSON POST `{action:"start",durationSeconds:60}` / `{action:"stop"}` controls a single process-global `node:inspector.Session` sampling capture (1 MiB interval, auto-stop within 120 s, disconnect on errors/timeouts). Do not open a debugger port, take a full heap snapshot or collect GC to obtain attribution. Return only bounded sanitized relative/dependency locations, functions and stacks; discard raw profiles and retain one summarized result. Sampling sees new live JS allocations, not pre-existing objects, retaining paths or native/Buffer payloads. Preserve active HMR wrappers; their pre-existing prompts do not gain operation traces retroactively. Tests use an isolated 64 MiB child with named retained allocations, never user sessions.
- Both Pi SSE routes use `lib/bounded-sse.ts`: 1 MiB byte-counted queue plus at most 256 KiB / 32 pending progress keys. Coalesce tool/context progress too; never enqueue unlimited critical events into a paused browser. Overflow errors the stream and cleans its listeners without aborting the task. Oversized events become `session_refresh`, restored through paged history/live state. Do not let unrelated completion events discard pending global status snapshots. `server/memory-pressure.cjs` samples every 5 seconds: at 75% heap usage clear the read cache and release Pi wrappers idle for at least 60 seconds through their guarded `tryReleaseForMemoryPressure()` / normal shutdown; at 85% finish idle shutdown and request async major GC, then reject new Pi runtime loads/heavy commands only if the resampled heap remains at 90%. Share recovery across requests, rate-limit collections to once per 10 seconds, and return JSON 503 with used/limit plus Retry-After. Hold a command lease before awaiting cleanup so its own wrapper cannot be evicted. Supported npm/HTTPS/CLI/Docker entry points share `server/node-options.cjs` (npm/Docker use `server/launch.cjs`), defaulting to --expose-gc --max-old-space-size=8192; honor explicit NODE_OPTIONS or launcher heap arguments; page refresh cannot add this startup flag. Preserve accepted work, pending questions/custom UI, queued messages, binding/reload and commands in flight. Read-only polling must not keep idle history resident. Never clear live SDK registries or conversation files. Pressure logs are numerical only, at most once per minute; active work/Next.js/native allocations still require diagnosis if growth persists.
- Global snapshots use `workspace_refresh` for oversized/evicted status, handled by `lib/workspace-status-refresh.ts` with one event-driven GET `/api/agent/running`. Coalesce hints during the request, keep newer SSE per kind, cancel on last unsubscribe and use the existing reconnect backoff on failure. This is not polling; a single-session `session_refresh` cannot repair global state.
- The sidebar listens to `/api/agent/running/events`, backed by `subscribeRunningSessions()` and `subscribeRpcSessionEvents()` in `lib/rpc-manager.ts`, so running badges and inactive-session snapshots update without polling.
- `useAgentSession` still treats per-session SSE as primary for chat events, but while a run is active it periodically calls `GET /api/agent/[id]` and also reconciles on `visibilitychange`/`online`. This fixes missed `agent_end` events from background tabs or half-open connections.
- Prompt runs use a monotonic run id; late SSE or slow reconciliation responses from an old run must be ignored so they cannot resurrect stale streaming bubbles.
- Pi's `isBashRunning` only covers user `!command` execution, not model tool calls. `AgentSessionWrapper` therefore tracks `tool_execution_start`/`tool_execution_update`/`tool_execution_end` and exposes `activeTools` so reopening a running conversation restores the command, bounded output tail, elapsed time, timeout, and last-output activity instead of showing only a generic tool name. Keep command/output snapshots bounded through `lib/tool-progress.ts`.
- The running SSE also carries `terminals`, `codex_runtimes`, `claude_runtimes` and `server_code` snapshots from `server/workspace-status.cjs`. State owners call `workspaceStatus.notify(kind)` on every change (throttled for output-driven changes). Browsers share one connection via `hooks/useWorkspaceStatus.ts`, which reopens it with backoff (1–30 s) when an HTTP error closes it. Do not add polling for terminal, Codex or Claude Chat run state. `CodexChatPanel` keeps its per-thread SSE primary and, while working, reconciles via `GET /api/codex/chat/<threadId>` once on start, when this thread's pushed `codex_runtimes` state changes (read with `useWorkspaceStatusSelector` so unrelated pushes don't re-render it), on `visibilitychange`/`online`, and on a 15 s fallback — not on a short poll. The Codex session catalog (disk state) keeps a 30 s poll and refreshes once when a terminal or Codex runtime starts, ends, or changes run state — not on output-driven pushes.
- Codex sub-agents (`server/agents/codex-subagents.cjs`): a runtime's app-server also streams every event of the sub-agent threads its thread spawns, tagged with the child's `threadId`. `handleProtocolMessage` feeds them to the tracker and then drops them (not buffered, not sent to the chat) so a child's `turn/started`/`turn/completed` never touches `activeTurnId` or fires a completion notification; child requests (approvals) and their `serverRequest/resolved` still go through. A parent `turn/completed` clears `incoming` except requests of child threads, which are re-broadcast right after it because the chat drops every card at turn end. Running agents keep the runtime up until 30 min without an event (`quietAt`), so a crashed child cannot pin it forever. Only `thread_spawn` threads count (guardian review threads are sub-agent threads too). The chat shows `collabAgentToolCall` items as `kind: "agents"` cards (`CodexAgentsCard`); spawn prompts in rollouts are often encrypted (`gAAAA…`) and are hidden.
- Codex fork (`codex-app-server.cjs` `fork`) runs `thread/fork` in its own short-lived app-server process and waits for it to exit. An app-server stays the writer of every thread it has loaded, forks included, even after `thread/unsubscribe`; forking inside the source's runtime makes the fork's own runtime fail with "already has an active writer". Chat forks always open a new tab; forking from a user message passes the previous turn id as `lastTurnId` (inclusive) and drafts the message in the fork. The panel's `turnOrder` (saved turn ids plus `turn/started`) decides which user message starts which turn, so turns without a user message (compact, review) don't shift it.
- A chat event stream the server refuses (non-200) closes the EventSource without exposing the response. Both chat panels then call `streamFailure` (`lib/agents/stream-failure.ts`): one `fetch` of the same events URL, reading its JSON `error`/`code`, aborting at once if the stream opens. The error banner shows that reason next to "Reconnect". Keep refusals as JSON errors (not an opened-then-ended stream), or the browser retries forever and no reason reaches the user.
- Codex `turn/plan/updated` is not saved in the thread, so the Tasks card only exists while the runtime's event buffer has it; the idle reconcile in `CodexChatPanel` rebuilds items from the saved turns and must keep the todo items it already has (`keepTodos`). Claude task lists come from `TaskCreate`/`TaskUpdate` (Claude Code 2.x) or `TodoWrite` in `lib/agents/claude-conversation.ts`; a `TaskUpdate` for a task created on an unloaded history page is ignored.
- Claude/Codex replay buffers share `server/agents/event-replay.cjs`: 2,000 events / 8 MiB serialized UTF-8 per runtime. Keep `incoming` approvals independent and recompute accounting when filtering finished deltas. Their native HTTP SSE routes share `event-stream.cjs` (1 MiB writable queue); disconnect slow viewers without aborting work, and reset/reload history on oversized events or evicted cursors. Codex history includes the runtime sequence high-water mark so omitted oversized events cannot cause a reset loop.
- `server/agents/codex-sessions.cjs` runs synchronously inside the one server process, and Codex session files reach hundreds of MB. Never read a whole session file: read only the first line (metadata) or a bounded tail, and reuse the per-file cache keyed on size + mtime. `requireSession` runs on every Codex chat request.
- `server/agents/claude-sessions.cjs` lists Claude Code sessions from `$CLAUDE_CONFIG_DIR` (default `~/.claude`) `/projects/<cwd with non-alphanumerics as "-">/<uuid>.jsonl`. The same rules apply: read the head only up to the first real prompt (max 4 MiB, lines over 1 MiB skipped) and a 256 KiB tail for titles and the last message time. `updatedAt` is that time, not the mtime: a Claude left open rewrites its mode and last-prompt records, moving the mtime without a turn (Codex likewise dates by the last `response_item`). The delete busy check compares terminals with `modifiedAt` (the mtime), which is not sent to the browser. The tail is cached on size + mtime; a head that found its prompt is kept while the file only grows. Tests get a temp `CLAUDE_CONFIG_DIR` (and notifications, push and task-templates files) per test-file process from `server/test-env.cjs` — shared ones made parallel files see each other's notifications; never point them at the real `~/.claude`. Deleting refuses while a `resume` terminal owns the session or any earlier-started Claude terminal in the folder may be writing it (`/clear` and `/resume` switch sessions inside any terminal).
- Claude Chat (`server/agents/claude-chat-runtime.cjs`, `claude-chat-api.cjs`, UI `components/agents/claude/`, item mapping `lib/agents/claude-conversation.ts`) runs one `claude --print` stream-json process per session; see the PRD section "Claude 聊天运行时". Keep these rules:
  - `--permission-prompt-tool stdio` is required, or Claude auto-denies permission prompts. Answers are `control_response` `{behavior:"allow", updatedInput, updatedPermissions?}` / `{behavior:"deny", message}`; `allowSession` passes Claude's `permission_suggestions` as `updatedPermissions`.
  - The process starts on the first send, not on open, and stops 30 s after the last viewer leaves while idle (`idleMs`, tests shorten it). Background sub-agents keep the process alive after their foreground turn ends; `runtime.agents` retains their latest progress even after event eviction, and the workspace runtime stays `running` until they finish. A model/permission restart is refused with `agents_running` while they run. An explicit interrupt with only background work left stops the process and emits `pi/stopped`. A send whose model or permission mode differs from the process restarts it; compare against `launchModel` (the alias we passed), not `model` (the full name Claude reports), or every send restarts.
  - Only one sender at a time: a send while running, or while a send restarts the process (`starting`, also counted by `isBusy` so idle shutdown waits), is 409 `session_busy`, so the client queues (`canSteer={false}`).
  - Keep the `child.stdin` `error` listener (also in `codex-app-server.cjs`): an EPIPE from a process that just exited is otherwise an uncaught error that takes the server down.
  - Claude Chat reconciles snapshots on its pushed runtime changes, visibility/online, and a visible active-only 15 s fallback (10 s request timeout). Snapshot responses are ignored if newer SSE or local mutations arrived; history pages already loaded are retained. `runtime.lastEventSeq` bounds replay after a snapshot. Background task events carry `updatedAt`/`background`; 5 min quiet shows a notice and an explicit Stop, never auto-kills.
  - The event buffer keeps 2000 events. A client resuming (`after`) from before the dropped ones gets `pi/reset` and reloads the snapshot; so does a client whose known `runtimeId` differs from `pi/connected`. The panel's `running` follows events only, never a successful POST, or it can outlive the turn's `result`.
  - Ownership: a `resume` terminal of the session makes send 409 `terminal_owns_session` (`claim` stops it); creating a `resume` terminal stops an idle chat process and refuses a busy one. Terminals of unknown sessions (`new`/`fork`, `/resume` inside them) and folders reached through symlinks (no realpath) are not detected.
  - Images: the API takes Codex-style data URLs and the runtime writes `image` blocks (base64 `source`) before the text; events sent to browsers carry only `{type:"image"}` so the event buffer and SSE replays never hold image data. Each image is capped at 5,000,000 base64 characters (the API's 5 MB limit): an oversized image saved in a session fails every later `--resume`.
  - Fork: `POST /api/claude/chat` with `fork: {sessionId, at?}` opens the new session with `fork` set; `spawnChild` adds `--resume <source> --fork-session [--resume-session-at <message before prompt at>] --session-id <new>` until the new session file exists. `--session-id` does apply with `--fork-session` (checked on Claude Code 2.1.273), so the new id is known up front. `catalog.forkPoint` resolves `at` to the nearest earlier `user`/`assistant` message (Claude only resumes at a message; `system`/`attachment` entries in between are skipped) and refuses a prompt followed by a `compact_boundary`; it relies on Claude keeping the uuid we send with each prompt. A first process that exits before writing the fork emits `pi/closed` with `code: "fork_failed"`. `GET` reports `session.created` until the file exists, and the panel reloads after the first `result`.
  - `readHistory` in `claude-sessions.cjs` pages the transcript backwards in 512 KiB windows; a window with no whole line widens (up to 32 MiB lines, larger ones skipped). Do not go back to a fixed window: a line longer than the window made it loop forever.
  - Slash commands: `commandsFor(cwd)` probes with `claude --print` + stream-json and no session flags, sending only an `initialize` control request (answers in ~0.2 s, writes no session). Every chat spawn also sends `initialize` before the first user message and emits `pi/commands`. The list drops `__*`, terminal-only commands (`terminal_slash_commands` from `system/init`) and `/clear` with its aliases: `/clear` emits `conversation_reset` and continues under a new session id, so `send` refuses `/clear`, `/reset` and `/new`. Probe processes are killed on server exit; a failed probe answers `[]` and is cached for a minute. `/clear`-like commands we don't know about are caught by `system/init` reporting another `session_id`: the process is stopped with `pi/closed` `code: "session_changed"`.
  - Local commands and compaction: `/context` output arrives as a synthetic `assistant` (random `message.id`) but is saved as `system/local_command` with the same uuid; `compactRecord` (also applied to live records) gives both `message.id = uuid` and `piBlockIndex: 0`, so they are one item. `compactRecord` skips `isSynthetic`/`isCompactSummary` summaries and keeps `compact_boundary`; the runtime turns `system/status` into `{compacting}` and only emits it when that or the permission mode changes (Claude sends a status with every request).
  - Sub-agents: live records carry `parent_tool_use_id` → `parentToolUseId` (no `piBlockIndex`; their `stream_event`s are dropped) and `task_*` system events carry `tool_use_id`. Saved steps live in `<session>/subagents/agent-<agentId>.jsonl`, found through the `toolUseId` in `agent-<agentId>.meta.json` (`catalog.agentTranscript`); forks don't copy that directory. Sub-agent records are one block per record, so `ClaudeAgentSteps` keys them by uuid.
  - Tests use `server/agents/fixtures/fake-claude.cjs` via `configure({command, args})`; never spawn the real `claude` from tests.
- Read-only session loads in request handlers go through `openSessionForRead()` / `readSessionFileEntries()` (`lib/session-file-cache.ts`), not `SessionManager.open()`. The cache keeps parsed entries per file (LRU, 6 files / 128 MB of file data) and parses only appended bytes. The browser reloads the open session after every turn, so a full parse of a long session would block the server each time. The cache falls back to a full parse when a file was replaced, shrunk, or its first/last-read bytes changed. Never append through the returned manager; writes still use `SessionManager.open()`.

### Model Bash watchdog
- Pi's built-in Bash schema accepts an optional timeout but intentionally has no default. TianForge injects the hidden inline extension from `lib/bash-watchdog.ts`, which fills in a 300-second timeout only when the model omitted one.
- The built-in Pi Bash backend remains responsible for aborting and killing the detached process group. Explicit model timeouts win. `TIANFORGE_BASH_TIMEOUT_SECONDS=<seconds>` changes the default; `0` disables the host safeguard.
- Steering remains Pi-native: a steer waits until the current assistant turn finishes its tool calls. The queue UI must explain this and point users to Stop when a tool is stuck.

### Bounded streaming and background session snapshots
- Next 16.2.9's React development async timeline can retain completed Promise graphs through `pendingOperations`, `previous`/`awaited` and `lastRanAwait`. `server/react-async-debugging.cjs` guards this specific hook before loading Next in dev; do not disable general async hooks, AsyncLocalStorage, HMR or agent work. Explicit authenticated diagnostics (`GET /api/server-memory/attribution?reactAsync=1`) inspect only fixed Node hook roots; same-origin JSON POST `{action:"release_react_async_debug"}` disables a positively identified existing React hook and drops its private debug history without restarting tasks. Startup/live inspection share the same four-callback signature, including the known before/tag-0 reset, and never re-run callback getters. This uses implementation-sensitive scope inspection, returns numeric bounded counts only and fails closed on unsupported internals or more than 128 active hooks. Treat Inspector `exceptionDetails` as failure even with a successful protocol response; count a release only after its single synchronous cleanup call explicitly confirms success. Bound the whole inspection to 10 s plus up to 3 s cleanup, release Inspector roots and clear the busy lock even if connection construction/disconnection fails. No heap dump, debug port, pause or forced GC. Already-installed CJS startup guards require an actual process restart to replace their closure; do not claim HMR upgraded them. Regression: `server/agents/react-async-debugging.test.cjs` loads the actual compiled React runtime in isolated small-heap children and verifies retained history is released, startup prevents growth, unrelated hooks/ALS still work, and fault/timeout/late-callback retries recover without false release reports.
- Dedicated `/api/agent/[id]/events` streams coalesce `message_update` frames to at most one every 75ms and keep only the latest pending frame under backpressure. State transitions clear superseded progress frames; completion events remain lossless.
- The app-wide running stream sends only events projected by `projectBackgroundSessionEvent()`. It never broadcasts token-level updates. Completed messages larger than 128 KiB become `session_refresh` hints so a slow browser cannot accumulate unbounded serialized responses.
- `lib/session-snapshot-cache.ts` retains an LRU of 5 desktop or 3 mobile sessions in memory and IndexedDB. Persisted snapshots are trimmed to 160/80 recent messages; reopening always reconciles with live state and disk.
- `SessionSidebar` applies background events even when a project's chat component is unmounted. This keeps running work warm without mounting every conversation and duplicating its full resources.

### Paginated session context
- Session info lazily reads `/api/sessions/[id]/usage?leafId=` for numeric usage on the exact selected branch. `lib/session-usage-reader.ts` separates projected context occupancy from cumulative tool-loop consumption, invalidates old provider usage after context edits/compaction, requires the measured provider/model to match the selected model, and never borrows a live branch's capacity. Estimates and compaction receipts share `lib/context-token-estimate.ts`: SDK `convertToLlm()` excludes hidden shell output, and `getCurrentSystemMessage()` replays every system section/tool delta before estimation. Model capacity uses saved measurements or local model configuration without network/catalog/auth refresh or an AgentSession.
- `lib/usage-recording.ts` is a hidden inline extension recording per-request elapsed time from SDK `turn_start` through assistant `message_end` (includes preparation/waiting, excludes tools). Metadata is persisted as `message.piWebUsage`; compaction estimates are numeric custom entries keyed to their compaction. Legacy timing/after-compaction data stays unknown. Idle HMR wrappers reload via `usageRecordingVersion`, preserving active runs/questions/queues. Tests use faux providers and temporary homes only.
- Session detail/context routes accept `limit` and `beforeEntryId`. Initial loads request 80 messages on desktop and 40 on mobile; scrolling to the top prepends older pages while preserving scroll position.
- `SessionContext.page` carries `{ hasMore, beforeEntryId, totalMessages }`, while `SessionContext.stats` covers the full session so UI totals do not shrink to the rendered page.
- Thinking and media-heavy blocks can stay deferred on paged reads. Do not restore eager full-file context loading in the client; large linear JSONL files previously pushed the dev server past the V8 heap limit.

### Session sidebar views
- The Pi session pane supports project-scoped feature groups, a fork tree and a flat recent view. Groups are the default without a saved `pi-web:session-view` preference. Group and nested fork collapse preferences persist independently in this browser; search temporarily expands matching ancestry without changing those preferences.
- Groups live in the private archive overlay, independently of fork ancestry and favorite groups. Group creation/editing uses revisions; deleting a group keeps its conversations. Row moves default to one session; `includeDescendants` recomputes the same-project subtree on the server, including archived forks and members of other groups, and moves it atomically.
- Group-header Plus creates a durable empty SDK session via `lib/session-group-session.ts`; provider requests wait for a user prompt. Both `fork` and `fork_current` inherit the source group. A metadata save failure removes only the newly owned file. Idle wrappers reload through `sessionGroupsVersion`; active writers/questions/queues retain ownership.
- Group headers show running and awaiting-reply counts even while collapsed. Counts use the full active/archived scope independently of search; running takes precedence over a stale reply hint. Read receipts do not clear pending replies. See docs/product/session-groups.md.
- Recent view sorts every session by `modified` descending instead of grouping children beneath old roots. Each row shows its direct fork source and known lineage depth; the tooltip carries the original or earliest available ancestor. Missing/deleted parents must remain explicit rather than making the fork look like an original session.
- Resolve lineage against `allSessions`, not only the currently selected project, because a fork can retain a parent outside the filtered set.

### Worktrees and project grouping
- `lib/worktree.ts` resolves linked worktree top-levels back to the main repo `projectRoot`; `listAllSessions()` attaches that to each `SessionInfo` so all worktrees for one repo are grouped together in the sidebar.
- Worktree operations are served by `/api/worktrees` and guarded by the same allowed-root rules as `/api/files`.
- New worktrees are created under `<repoRoot>-worktrees/<sanitized-branch>`. Existing branches are reused; otherwise `git worktree add -b` creates the branch.
- Removing a dirty worktree returns `409` with `{ dirty: true }` so the UI can ask before retrying with `force`.
- Sessions whose cwd points at a removed worktree are inferred back into the main project instead of becoming a phantom project row.
- Git dirtiness is a per-project status, unrelated to agent activity. Expanded project rows and the mobile project menu show `<count> Git changes` only on the affected project. The yellow dot is reserved for the collapsed rail where text cannot fit; never show a global dirty legend that could be mistaken for the active project's state.

### Unified settings and product statuses
- The `TianForge pi` brand in the session sidebar opens the application menu containing global Settings and app/Pi versions. The project rail header also exposes a visible gear shortcut beside search and activity; both entries open the same Settings shell. Project and session/file sidebars have no Settings row because that adds visual weight and implies module-local scope. `SettingsPanel` keeps Appearance, Remote access, Devices, Models, Skills, Plugins, and Status & indicators as peer navigation items and renders their content in one persistent shell; do not reintroduce separate footer buttons or nested configuration modals.
- `ModelsConfig`, `SkillsConfig`, and `PluginsConfig` support an `embedded` mode for the settings shell while preserving standalone mode for reuse. Embedded views must fill the settings content area and omit their own backdrop/close controls.
- `lib/product-status.ts` is the authoritative registry for semantic status ids, labels, descriptions, colors, and guide grouping. Tabs, projects, files, sessions, and agent activity use `ProductStatusDot` or values derived from `getProductStatus()` instead of redefining status colors locally.
- Status explanations live under `Settings → Status & indicators`; do not add isolated help/legend buttons to individual modules. Color remains supplemental to visible text, accessible labels, or tooltips.

### File access allow-list
- The allow-list is a UX scope, not an isolation boundary: an authenticated user already has the server user's full access through terminals and agents. Do not rely on it to protect data, and do not add friction (e.g. refusing `/` or `$HOME`) in its name without a matching boundary on terminals and agents.
- `/api/files` is intentionally not a general filesystem browser. Allowed roots come from session cwds, their resolved project roots, `~/pi-cwd-*`, and roots explicitly added with `allowFileRoot()`.
- Archiving is pi-web state only (`lib/pi-web-archive.ts`): archived Pi sessions get `archived: true` in `GET /api/sessions` and stay out of the Active list, Recent conversations and the quick switcher; archived projects (keyed by project root) leave the rail, recent projects and project search results, their conversations leave the recent lists, and the activity center keeps only their running/approval items. Any explicit activation of a project (`recordProjectWorkspace`, `activateProjectWorkspace`) restores it. Deleting a Pi session drops its archive entry.
- Favorites are pi-web state too (same archive file). Starred conversations (`kind:id`) keep a title/cwd snapshot so Claude/Codex ones beyond the fetched window still list; a starred Pi session that no longer exists drops out. Starred projects are separate from Pin: Pin is this browser's rail order (`ProjectWorkspace.pinned`), a favorite survives closing the project and syncs across devices. Project search and the mobile switcher have All / Favorites / Archived tabs. Starred files (`favoriteFiles`, keyed by path, with the project root) and recent files (browser-only) follow Explorer renames and deletes by path prefix (`FileExplorer` wraps its rename/delete callbacks). The quick switcher searches file names in every rail project via `/api/file-index`; opening a file of another project goes through `handleOpenProjectFile` (activate the project, then open once the side panel is hydrated for that switch token; `openInProject` in AppShell, shared with the Git overview's `handleOpenProjectGit`). Favorite groups: an optional `group` name on any favorite; one shared name set across conversations, projects and files (`lib/favorite-groups.ts`), a group exists only while something is in it, rename merges, ungroup keeps items starred. Lists show ungrouped favorites first, then groups by name.
- Explicit roots are persisted in `~/.pi-web/allowed-roots.json`, not only held in `globalThis`: Next.js route handlers can execute in separate workers, and restored workspaces must remain authorized across workers and server restarts.
- Claude/Codex terminals carry `activity` (`working` / `waiting` / `approval`, null when unknown) in the terminal snapshot; see the PRD section "Terminal 活动状态". Claude gets it from hooks passed with `--settings` (never edit the user's `~/.claude` settings); Codex from its OSC 0/2 window title (spinner = working, "Action Required" = approval). Do not use Codex `-c notify=…`: it replaces the user's own `notify` setting. Codex title parsing must survive sequences split across PTY chunks (`titleTail`). Tests use a fake node-pty and fake `claude`/`codex` scripts (`server/agents/terminal-activity.test.cjs`); `claude-sessions.test.cjs` strips the leading `--settings` pair from spawn args. The hook token is in the environment of everything Claude runs, so treat hook detail as untrusted text (it is capped at 300 chars and only affects that terminal). Count "busy" terminals with `terminalIsBusy` (lib/rail-activity.ts), not `state === "running"`, wherever the count means work in progress.
- Terminal/Codex authorization (`server/agents/terminal-api.cjs` `authorizedCwd`) caches the realpath'd granted roots: keyed on the grants file's mtime/size/inode (revocations apply as soon as the file changes) plus a 5 s TTL for the `~/pi-cwd-*` scan and realpath results. A cached miss is rechecked uncached before denying, so fresh grants work immediately. Do not go back to realpathing every root per request — roots on a sleeping external drive stall the whole server.
- `/api/cwd/validate`, `/api/default-cwd`, and `/api/worktrees` call `allowFileRoot()` when they make a new location browsable.
- Project restoration and rail polling revalidate saved roots before protected File/Git requests. Do not treat a browser-side "authorized" flag as durable proof: the Next.js worker may have restarted.

### Explorer, tabs, and nested repositories
- Pi replies show recorded per-turn file edits through `lib/turn-changes.ts` and `components/TurnChanges.tsx`. Native edit patches are reused; `lib/tracked-write.ts` decorates only the SDK's local built-in write definition, captures bounded text inside its original mutation queue, and persists `details.piWebChange` without changing model-visible output. Reinstall after SDK reloads (including external session changes and extension commands), and after the last pre-prompt preparation; reloads replace built-in tool definitions. Extension-owned write tools keep their implementation. Idle HMR wrappers reload through `turnChangesVersion`; active writers, questions and queues retain ownership.
- `GET /api/sessions/[id]/changes?entryId=&path=` follows the selected reply's parent chain to its user message and serves saved patches only, never today's Git diff or a new runtime. The `turn-changes` side tab persists references, not patch bodies. Line totals count recorded operations (repeated edits can count the same line more than once). Shell changes and old writes without a preimage have no reconstructed diff. Tests isolate files and use no provider requests. The Pi composer collapses controls by its actual available width, including beside the review panel.
- Codex/Claude Chat share that summary through `lib/agents/turn-changes.ts`; only completed turns with a loaded user prompt qualify. Codex uses each native file-change result (including delete/rename, excluding failed/declined changes); steering inside one native turn stays together. Claude requires a paired successful tool result, preserves actual `structuredPatch` metadata through `claude-recorded-change.cjs`, labels input-only replacement fragments, and leaves old Write preimages unknown. Child-agent steps and unconfirmed/cancelled tools are excluded.
- `/api/agent-changes/[provider]/[id]?cwd=&entryId=&path=` validates workspace ownership and lazily reads saved changes. Codex uses only the existing catalog's `thread/read` with `includeTurns:true` (no resume/turn/runtime); Claude pages the saved transcript up to 32 pages / 16 MiB. Review tab ids include provider; stored references also carry cwd, preserving old Pi tab ids. Preview responses are bounded to 50 operations / 512 KiB. No Git reconstruction or additional run-state poll is used. Tests use fake catalog responses/temporary transcripts, not real CLIs or personal history.
- Explorer hides dotfiles plus generated/dependency directories by default. Its visibility toggle reveals these entries and includes them in non-Git walking search; `.git`, `node_modules`, and macOS `._*` metadata remain bounded/filtered as appropriate.
- File tabs support wheel-to-horizontal scrolling and a context menu for reveal, path copy, lock/unlock, and close-left/right/others/all. Locked tabs survive bulk-close actions and are persisted with the project panel state.
- `GET /api/git/repositories` discovers a root repository and nested repositories under the allowed workspace. `GitReviewPanel` scopes all status/diff/history/write operations to the selected repository and persists that choice per workspace.
- Line-level stage / unstage / discard: `POST /api/git/lines` → `applyGitLineSelection` (lib/git-changes.ts). The browser sends changed-line ids plus the diff's `fingerprint` (sha256 of the patch, only set when line actions are possible: staged/unstaged/untracked scope, no rename, no U+FFFD from non-UTF-8 text). The diff is generated with fixed `a/`/`b/` prefixes and `--no-textconv` so user config can't break `git apply`. The server regenerates the diff, refuses a changed fingerprint with 409, and rebuilds the partial patch itself with `lib/git-partial-patch.ts` (`git add -p` editing rules; mode changes are dropped and a no-newline line that stops being last gets its newline), applied through a temp file with `git apply [--cached] [-R]`. Untracked partial staging writes a blob (`hash-object -w` + `update-index --cacheinfo`) instead. `components/GitLineDiffView.tsx` is the selectable diff; Explorer keeps the plain `DiffView`. Tests: `lib/git-partial-patch.test.mjs` (random selections checked against real `git apply`) and `lib/git-line-staging.test.mjs` (temp repos). Command timeouts are determined by `gitCommandTimeout` in `lib/git-exec.ts`: commit, push, fetch, pull, switch, and stash (Discard saves to a stash, which can be slow for large untracked files) allow 5 minutes; all others have a 10-second timeout.
- Pre-commit checks (`components/PrecommitChecks.tsx`, above the commit box; hints only, never block Commit): `GET /api/git/precheck` → `getGitPrecheck` (lib/git-precheck.ts) scans the added lines of a `--unified=0` staged diff with fixed rules (conflict markers, debug statements, TODO/FIXME, secret shapes — reported without their text — and staged blobs ≥ 1 MiB) and returns `stagedFingerprint` (sha256 of `git diff --cached --raw --no-abbrev`). Sizes come from one `cat-file --batch-check` that skips unmerged (all-zero) entries; header paths are C-unquoted; a subfolder workspace limits every diff with a `:(top,literal)` pathspec. `POST /api/git/review` asks the Pi default model (`completeWithDefaultModel` in lib/pi-default-model.ts, shared with commit-message generation) for `{summary, issues}` JSON; the client marks a review stale when its fingerprint no longer matches the latest precheck. "Open work" comes from the workspace status stream via `openWorkReminders` (lib/open-work-reminders.ts), matched against both Git's real root and the workspace path. Tests: `lib/git-precheck.test.mjs`, `lib/open-work-reminders.test.mjs`.

### Workspace panels and tab kinds
- Center tabs (Pi, Terminal, Codex Chat, terminal split) persist per **cwd**; right-panel tabs (File, Git Review) persist per **project**. State lives in `lib/workspace/panel-state.ts` (pure reducers) and `lib/workspace/panel-storage.ts` (localStorage, legacy-compatible keys/shapes — never change them without a migration).
- To add a tab kind: (a) add its type to `lib/workspace/tabs.ts` and include it in `CenterTab` or `SideTab`; (b) add an entry with `slot` and `parse` in `lib/workspace/tab-kinds.ts`; (c) add a reducer action to open it in `lib/workspace/panel-state.ts` (the side reducer only opens tabs via `openFile`/`openGitReview`; the center `open` action is typed `TerminalTab | CodexChatTab | ClaudeChatTab`, so a new center kind needs its own action or that union widened) plus reducer tests; (d) add a view component in `components/workspace/tab-views.tsx`; (e) add the kind branch in the matching `CenterWorkspace`/`SidePanel` `renderTab` callback in AppShell (and extend `CenterWorkspace`'s `renderTab` parameter type for new center kinds); (f) add an opener on `WorkspaceActions` if other components need to open it; (g) add the icon branch in `components/TabBar.tsx`.
- Components open tabs with `useWorkspaceActions()` (`components/workspace/WorkspaceActions.tsx`) instead of callback props. New entry points (status center, command palette) should use it too.
- An effect that depends on the tabs must dispatch only when something changes. A no-op `update` still schedules a render, and while other tab updates are pending React replays them from the base state into a new `tabs` array, re-running the effect without end ("Maximum update depth exceeded", seen with the terminal "ended" effect in AppShell).

### Native terminal runtime
- Scheduler deadlines terminate work independently of state persistence. Storage-lock failures leave a pending timeout for the next tick to persist; stop failures are retried, and exit callbacks must preserve the timeout outcome. Output retention uses each terminal's internal `taskMode` ownership marker, not run-history references that disappear when schedules are deleted. Never remove personal or still-active terminal output to satisfy the scheduled-output limit.
- Scheduled tasks use `createTerminal({taskMode:true})` internally: Codex `exec` or Claude `--print` exits after one prompt. Keep model/search/permission choices and argument boundaries unchanged; never add an approval bypass for automation. Ordinary terminal API launches remain interactive. The scheduler retains only its latest 20 ended terminal output records, never prunes personal terminals, and leaves active work owned until exit. Pausing affects future starts; stopping an active run is separate. Templates with `{{file}}` need a fixed project-relative file; branch/date values are resolved at execution in the saved time zone. Existing schedules use a template snapshot, so changing a template does not silently alter future permissions/prompts.
- Scheduler claims and next occurrences are saved before launch; a restart marks unsettled runs interrupted and skips missed occurrences without replaying a backlog. One leader owns each schedule file across server processes; short file transactions protect concurrent edits/claims, and stale versions return 409. Histories contain bounded status/terminal references, never duplicated output. No schedules are created/enabled by installing this feature. Tests set `PI_WEB_TASK_SCHEDULES_FILE`; Playwright also sets `PI_WEB_SCHEDULER_DISABLED=1`, mocks launches and never invokes real model tasks. Server startup/shutdown wiring and new CJS logic require a server restart; never restart active sessions just to activate a UI change.
- `node-pty` launches Unix terminals through its packaged `spawn-helper`. Some npm/package extraction paths leave that Mach-O/ELF helper at mode `0644`, which surfaces only as `posix_spawnp failed` even when the configured shell and cwd are valid.
- The package `postinstall` and `getPty()` both call `ensureNodePtySpawnHelper()` to restore execute bits on the exact regular helper file. Keep the runtime check: it repairs existing installations without requiring a reinstall.

### Mobile access links
- Settings → Remote access embeds `MobileAccessDialog`, which loads `/api/access` and lists current LAN/Tailscale addresses without exposing `PI_WEB_PASSWORD`. Remote access is kept out of the workspace toolbar because it is a low-frequency application setting.
- For password-protected servers, authenticated desktop browsers `POST /api/auth/pair` to create a five-minute, single-use bearer token. The QR targets `/pair?token=...`; redemption deletes the token before issuing the normal signed session cookie. Password login remains the fallback.
- `server/pi-web-server.js` passes its actual bind host, port, and protocol to the route through `PI_WEB_RUNTIME_*`; addresses remain visible while a loopback bind is clearly marked as requiring restart.
- Every HTTP request and WebSocket upgrade must carry an allowed `Host` header, or the server answers `421`. Allowed: loopback names, the bind host, the machine hostname and `<hostname>.local`, any current interface address (snapshotted every 30 s), and `PI_WEB_ALLOWED_HOSTS` (comma-separated, `*.` prefix matches subdomains, default `*.ts.net`). This blocks DNS rebinding, which same-origin checks alone cannot: a rebound page sends matching `Origin` and `Host`.
- Secrets never live in `process.env` after startup, because the agent's bash tool and spawned CLIs inherit it. `server/auth.cjs` moves `PI_WEB_PASSWORD` into `global.__piWebAuthState` and signs sessions with a key derived from it; the internal terminal token lives on `global.__piWebInternalTerminalToken`. Next route handlers run in the same process and read these globals — use `auth.configured()`, never `process.env.PI_WEB_PASSWORD`.
- Request bodies read by the custom server (login, terminal and Codex APIs) go through `server/http-body.cjs`, which stops buffering once the limit is exceeded. Login rate limiting keys on the socket address by default, since `X-Forwarded-For` is client-controlled when the server is exposed directly; behind a local reverse proxy (Tailscale Serve, nginx) the direct peer is always loopback, so set `PI_WEB_TRUST_PROXY=1` to key on `X-Forwarded-For` instead — only honored when the direct peer actually is loopback, so a directly-exposed server ignores the header even with the flag set. The right-most hop is used (the address the proxy itself observed), since a single trusted proxy appends rather than replaces the header (e.g. nginx's `$proxy_add_x_forwarded_for`), so any left-most, client-supplied hops are ignored.
- Session cookies are stateless signed tokens, so logout is recorded in `~/.pi-web/revoked-sessions.json` (override with `PI_WEB_REVOKED_SESSIONS_FILE`) until each token's own expiry, and survives restarts. Only SHA-256 hashes of tokens are stored, with mode `0600`.
- Signed-in devices live in `~/.pi-web/auth-devices.json` (override with `PI_WEB_AUTH_DEVICES_FILE`; token hashes only, mode `0600`), served by `server/auth-devices-api.cjs` (`GET /api/auth/devices`, `POST /api/auth/devices/revoke`, `POST /api/auth/devices/revoke-others`). Signing out one device adds its hash to the revocations; signing out the others stores a `notBefore` cutoff that rejects every older token and reissues the caller's cookie. `getSession` checks revocations and the cutoff before its in-memory cache. Every signed-in response and terminal socket registers with `auth.trackConnection(req, close)` (returns the untrack function); every sign-out path calls `closeRevokedConnections(req)`, which closes the ones whose token no longer validates except the signing-out request itself, and sign-out-others moves the caller's connections to its new token. Pass `auth.requestMeta(req, via)` to `createSession` so new sign-ins show their browser and address. `server/test-env.cjs` points both files at temp dirs.
- Without a session, only `/_next/static/` is public — not all of `/_next/`, because other Next endpoints such as the image optimizer can fetch protected local routes.
- The server warns at startup when bound to a non-loopback host without TLS, since the password and cookie would cross the network in plain text.
- Session export HTML (`/api/sessions/[id]/export`) is served with `Content-Security-Policy: sandbox allow-scripts …` (no `allow-same-origin`). It renders model output, so its scripts must run in an opaque origin that cannot use the app's cookies or APIs. Workspace files from `/api/files` get the same treatment via `untrustedFileHeaders` (PDFs excepted, because sandboxing disables the built-in viewer).
- `npm run dev:https` regenerates its mkcert certificate when a newly assigned IPv4 address is missing from the SAN list. `next.config.ts` also allows the machine's current interface addresses for development HMR.
- For Android/PWA access over Tailscale, prefer persistent Tailscale Serve: `tailscale serve --bg https+insecure://127.0.0.1:30141`. Direct `100.x` access still presents the local mkcert certificate. Next development origins must use `**.ts.net`; `*.ts.net` does not match `<device>.<tailnet>.ts.net`.
- Next's lazy upgrade listener owns `/_next/webpack-hmr`; TianForge's server listener must return immediately for non-terminal upgrade paths and only own `/api/terminals/:id/stream`. Manually forwarding HMR through `app.getUpgradeHandler()` duplicates the handshake after Next installs its own listener, while suppressing Next's listener prevents hydration entirely.
- Client bundles target Safari/iOS 14 and newer through `package.json#browserslist`. `server/patch-mobile-compat.cjs` replaces the current GFM email-autolink lookbehind during `postinstall`; keep this check because unsupported regex literals prevent older Safari from parsing the entire chunk before React starts.
- Browser requests must not assume `AbortSignal.any`, `AbortSignal.timeout`, `throwIfAborted` or `reason` exists. `lib/fetch-json.ts` bounds headers and JSON with `AbortController`, a cleared timer and removable parent listener; it retains its own cancellation reason for old Safari. Use it for memory status/cleanup/diagnostics and other bounded JSON reads, and abort on close/unmount/superseding requests. `lib/session-read.ts` keeps the same fallback for sync reads. Node-only code may use Node's supported AbortSignal helpers.
- `MobileFullscreenPrompt` always exposes the PWA installation path on mobile: Android uses the captured `beforeinstallprompt` event when available, while iOS shows Share → Add to Home Screen instructions. `requestFullscreen()` is a separate optional action when supported, never a replacement for the install prompt.
- `AgentationDevTools` waits for client hydration and stays unmounted for narrow screens, installed PWA display mode, and coarse-pointer touch devices, so its development toolbar and portal overlays cannot cover phone controls. Desktop development keeps Agentation enabled.
- `MobileDevToolsGuard` injects a narrowly scoped style into Next.js's open `nextjs-portal` shadow root under the same phone/PWA/touch conditions. It hides only the floating N/devtools indicator, not Next error dialogs, and removes the style again when returning to a desktop environment.
- The manifest, service worker, and PWA icons are public authentication-layer assets only. Project pages, APIs, sessions, and terminals remain protected.

### Project groups

Group headings support desktop drag ordering with before/after drop indicators; the editor's Up/Down buttons provide touch/keyboard ordering. Store optional numeric `order` on groups and sort through `sortProjectGroups()` everywhere (legacy groups keep alphabetical order until moved, new groups follow ordered ones). Reorder is relative `{action:"reorder",sourceId,targetId,position:"before"|"after"}` applied against the latest archive, preserving concurrent groups and membership edits. Order changes do not bump member/name revisions; saves must preserve the current stored order. Ungrouped stays last and cannot be dragged as a group.

Project groups are independent metadata in `pi-web-archive.ts` (`projectGroups`, test-isolated by `PI_WEB_ARCHIVE_FILE`). Each project root belongs to at most one group; moves bump affected group revisions, edit/delete reject stale revisions, and removing a group never closes projects or touches sessions. Preserve membership while projects are closed/archived; render open members only. Group collapse stays browser-local, searching still finds hidden members, and keyboard project order follows grouped display order (pins first within each group). Keep the project actions compact: a horizontal icon toolbar for Open project, New project group and Recent projects on desktop/mobile. Recent paths are browser-local, archived ones hidden, and reopening validates the cwd. Do not add a poll timer for grouping: use existing rail refresh keys and focus/visibility refresh. Regression: `lib/project-groups.test.mjs` and `e2e/project-groups.spec.ts` (real isolated metadata API, no runtime starts).
### Plugins and skills

- `server/pi-cli-dispatch.mjs` handles extensions that launch subprocesses using `process.argv[1]` while embedded in pi-web (notably pi-subagents 0.30.1). The `pi-web-server.js` entrypoint checks Pi `--mode json|rpc|text` before loading Next/auth/memory monitoring, resolves the pinned SDK's declared CLI with ESM resolution, sets argv[1] to that CLI and imports it in the same child. Preserve cwd/stdio/PID/signals/exit status; normal `dev`/`start` stays on the web path. Do not globally replace the live server's argv, patch the user's installed extension, or treat its former `ERR_SOCKET_BAD_PORT` (`-p --no-session` parsed as a web port) as an OOM. New extension subprocesses read the updated entrypoint from disk; failed tasks still need to be reissued. Regression: `server/agents/pi-cli-dispatch.test.cjs` uses CLI --version and fixtures, with no real prompts or credentials.
- `/api/plugins` uses pi's `SettingsManager` + `DefaultPackageManager` for global/project package install, remove, update, enable, and disable. Disabling writes empty `extensions/skills/prompts/themes` arrays for that package entry.
- Long-lived AgentSessions fingerprint global/project Pi settings, npm package locks, and resource directories. Opening the slash palette or sending a slash command reloads changed resources while idle, so packages installed after the web server started become available without restarting active work.
- `/api/skills` uses `DefaultResourceLoader` so settings paths, package skills, and project `.agents/skills` are listed the same way the runtime sees them.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent pi`; project installs run with the selected cwd.

### Auth and model config
- `lib/account-model-discovery.ts` discovers OpenAI Codex models using the same Pi OAuth account used for inference (never the CLI's account/cache). The account catalog is refreshed on model-list reads at most every five minutes, independently of Pi's hourly public-catalog refresh. Prefer the public OAuth `/v1/models`; existing Codex OAuth credentials fall back to the SDK's Codex backend with an explicit catalog protocol version (not Pi's package version). No model ids are hardcoded. The provider wrapper preserves SDK auth/stream behavior and restores discovery before session creation, model switching and default-model helpers; extension-owned providers keep their own behavior.
- Discovery stores only bounded model metadata under hashed account identities in `agentDir/account-models.json` (0600, max 16 accounts / 2 MiB), with shared in-flight reads, an eight-second network deadline and a one-minute failure backoff. Failures retain last-good choices plus the SDK/public catalog. Never write discoveries into the user's `models.json` or store OAuth tokens, provider instructions, or raw catalog bodies. New models use advertised context/reasoning/input metadata and conservative output limits when absent; do not copy an unrelated model's price/capabilities. Tests isolate agent homes and mock discovery, and verify real SDK request construction, session restore and selection.
- `ModelsConfig` combines models from `~/.pi/agent/models.json` with provider auth status from pi's `AuthStorage`/`ModelRegistry`.
- OAuth/device-code/manual-code flows are streamed by `GET /api/auth/login/[provider]`; manual code responses POST back with a short-lived token stored in `globalThis.__piLoginCallbacks`.
- API-key routes store and remove keys through `AuthStorage`. Status endpoints must never return the raw key.
- `GET /api/models-config` returns `models.json` with literal `apiKey` and header values replaced by `REDACTED_SECRET` (`lib/models-config-secrets.ts`). `$ENV` and `!command` references are configuration, not secrets, and stay visible. `PUT` and the model test route restore placeholders from the saved file, so the settings UI can edit and test providers without ever receiving keys. `models.json` is written with mode `0600`.
- The model test route is `app/api/models-config/test/route.ts`; `app/api/models/test/` is not a real route.
- `lib/model-compat.ts` applies Opus 5.5's required adaptive-thinking metadata to custom Anthropic models when testing, saving, listing, loading a session, and switching models. Thinking `off` is unsupported. Model tests explicitly request `low` reasoning with a sufficient output budget; omitting reasoning makes Pi send `thinking.type.disabled`.

### Completion sound
- Settings → Appearance owns the completion-sound preference. `hooks/useAudio.ts` stores it in `localStorage` as `pi-sound-enabled`, synchronizes mounted consumers with a same-tab event, and reuses one `AudioContext` per hook instance.
- Browser autoplay policy means sound must be unlocked from a user gesture; `ChatInput` calls the unlock hook from interactive controls, and `ChatWindow` plays the tone from `onAgentEnd`.

### Exported session HTML
- `/api/sessions/[id]/export` delegates to pi's export helper, then patches recursive tree helpers in the generated HTML to iterative versions so very deep linear sessions do not overflow the browser call stack.

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`entryIds[]` in `SessionContext` is a parallel array to `messages[]` — maps each displayed message back to its `.jsonl` entry id, used for fork and navigate_tree calls.

---

## CSS Variables (`app/globals.css`)

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --user-bg --tool-bg
--font-mono
```

### Resizable panels
- `AppShell` makes the sidebar and right panel drag-resizable. Widths live in React state and are pushed to the layout root as `--sidebar-w` / `--right-panel-w`; `app/globals.css` reads them via `width: var(--sidebar-w, 260px)` / `var(--right-panel-w, 42vw)` so an unset value keeps the original default.
- Drag handles are `.resize-handle` flex siblings between panels (desktop only). While dragging, the root gets `.layout-resizing` to disable the width transition so it tracks the cursor; final widths persist to `localStorage` (`pi-sidebar-w`, `pi-right-panel-w`).
- The collapsed states still use the `.sidebar-closed` / `.right-panel-closed` classes (explicit `width: 0`), which override the variable, so open/close animations are unaffected.
- The center chat column can also be collapsed (a "focus the panel" mode) with the chevron button in the right-panel header. `chatHidden = chatCollapsed && rightPanelOpen && !isMobile` hides the center (`display:none`) and adds `.right-panel-full` so the panel fills the row; a sidebar-toggle button appears in the panel header while collapsed since the center top bar is hidden. Closing the right panel resets `chatCollapsed`.
- Inside `GitReviewPanel`, the Changes and History views (file list ↔ diff / commit list ↔ detail) and the commit-detail file-list height are also drag-resizable via the `useSplit(storageKey, default, min, max, axis)` hook. It stores each pane size in `localStorage` and reuses the same `.resize-handle` (vertical, `col-resize`) / `.resize-handle--h` (horizontal, `row-resize`) grips.
