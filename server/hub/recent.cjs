"use strict";

// The status stream stays free of conversation data. Read only when the
// switcher asks, and let one unavailable engine fail independently.
const sources = {
  pi: "/api/sessions",
  codex: "/api/codex/sessions?limit=40",
  claude: "/api/claude/sessions?all=true&limit=40",
};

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
        rows.push({ kind, id, cwd, projectRoot, updatedAt, title: title?.trim().split("\n", 1)[0].slice(0, 160) || "Untitled session" });
      }
      return { kind, rows };
    } catch {
      return { kind, failed: true, rows: [] };
    }
  }));
  return {
    sessions: results.flatMap(result => result.rows).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40),
    unavailable: results.filter(result => result.failed).map(result => result.kind),
  };
}

module.exports = { recentSessions };
