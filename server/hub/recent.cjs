"use strict";

// The status stream stays free of conversation data. Read only when the
// switcher asks, and let one unavailable engine fail independently.
const sources = {
  pi: "/api/sessions",
  codex: "/api/codex/sessions?limit=40",
  claude: "/api/claude/sessions?all=true&limit=40",
};

const NEWEST = 40, OF_PROJECT = 3, LIMIT = 200;

async function recentSessions(upstream) {
  const results = await Promise.all(Object.entries(sources).map(async ([kind, path]) => {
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
        // Marked, as the phone's home page shows what the user did.
        rows.push({ kind, id, cwd, projectRoot, updatedAt, ...(session.bot && { bot: true }), title: title?.trim().split("\n", 1)[0].slice(0, 160) || "Untitled session" });
      }
      return { kind, rows };
    } catch {
      return { kind, failed: true, rows: [] };
    }
  }));
  // The newest of all, and for every project a few of its own however long ago they were.
  const shown = new Map();
  const isShown = (row, index) => {
    const count = row.bot ? OF_PROJECT : shown.get(row.projectRoot) ?? 0;
    if (!row.bot) shown.set(row.projectRoot, count + 1);
    return index < NEWEST || count < OF_PROJECT;
  };
  return {
    sessions: results.flatMap(result => result.rows).sort((a, b) => b.updatedAt - a.updatedAt).filter(isShown).slice(0, LIMIT),
    unavailable: results.filter(result => result.failed).map(result => result.kind),
  };
}

module.exports = { recentSessions };
