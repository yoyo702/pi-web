"use strict";

// The status stream stays free of conversation data. Read only when the
// switcher asks, and let one unavailable engine fail independently.
const sources = {
  pi: "/api/sessions",
  codex: "/api/codex/sessions?limit=40",
  claude: "/api/claude/sessions?all=true&limit=40",
};

const NEWEST = 40, OF_ONE = 10, OF_PROJECT = 1, OF_BOT = 5, OF_USER = 20, LIMIT = 200;

/** As isBotWorkspace() in lib/bot-types.ts: the chats with a Bot. */
const BOT_FOLDER = /[\\/]bots[\\/][a-z0-9-]+-[0-9a-f]{6}[\\/]workspace$/;

/** Of one project: its latest chats, which the newest of the machine may not hold. */
const ofProject = (root) => ({
  pi: "/api/sessions",
  codex: `/api/codex/sessions?limit=${OF_ONE}&cwd=${encodeURIComponent(root)}`,
  claude: `/api/claude/sessions?limit=${OF_ONE}&cwd=${encodeURIComponent(root)}`,
});

async function recentSessions(upstream, project) {
  const results = await Promise.all(Object.entries(project ? ofProject(project) : sources).map(async ([kind, path]) => {
    try {
      const { status, body } = await upstream.json("GET", path);
      if (status !== 200 || !Array.isArray(body?.sessions)) return { kind, failed: true, rows: [] };
      const rows = [];
      for (const session of body.sessions) {
        if (!session || session.archived) continue;
        const { id, cwd, projectRoot = cwd } = session;
        if (![id, cwd, projectRoot].every(value => typeof value === "string" && value && value.length <= 4096)) continue;
        const title = [session.name, session.title, session.firstMessage].find(value => typeof value === "string" && value.trim());
        const updatedAt = Date.parse(session.modified ?? session.updatedAt) || 0;
        // Marked, as the phone's home page shows what the user did in TianForge. Older machines do not say where one came from.
        rows.push({ kind, id, cwd, projectRoot, updatedAt, ...(session.bot && { bot: true }), ...(session.here === false && { outside: true }), title: title?.trim().split("\n", 1)[0].slice(0, 160) || "Untitled session" });
      }
      return { kind, rows };
    } catch {
      return { kind, failed: true, rows: [] };
    }
  }));
  // The newest of all, those the user had here, and of every project its latest however long ago that was.
  const shown = new Map();
  let ofUser = 0;
  const isShown = (row, index) => {
    if (row.bot) return index < NEWEST;
    const count = shown.get(row.projectRoot) ?? 0;
    shown.set(row.projectRoot, count + 1);
    if (BOT_FOLDER.test(row.projectRoot)) return index < NEWEST || count < OF_BOT;
    return (!row.outside && ofUser++ < OF_USER) || index < NEWEST || count < OF_PROJECT;
  };
  if (project) return {
    sessions: results.flatMap((result) => result.rows).filter((row) => row.projectRoot === project && !row.bot).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, OF_ONE),
    unavailable: results.filter((result) => result.failed).map((result) => result.kind),
  };
  return {
    sessions: results.flatMap(result => result.rows).sort((a, b) => b.updatedAt - a.updatedAt).filter(isShown).slice(0, LIMIT),
    unavailable: results.filter(result => result.failed).map(result => result.kind),
  };
}

module.exports = { recentSessions };
