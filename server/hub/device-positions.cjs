"use strict";
// Last observed cursors are volatile diagnostics, never read receipts.
function createPositions(now = Date.now) {
  const seen = new Map();
  return (machineId, body, agent) => {
    const { key, client, cursor } = body;
    if (
      typeof key !== "string" ||
      !/^(pi|codex|claude):.{1,512}$/.test(key) ||
      typeof client !== "string" ||
      !/^[a-f0-9-]{36}$/.test(client) ||
      typeof cursor !== "string" ||
      !cursor ||
      cursor.length > 256
    )
      return null;
    const at = now();
    const id = JSON.stringify([machineId, key, client]);
    const label = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(agent)?.[0] || "Browser";
    seen.delete(id);
    seen.set(id, { machineId, key, client, cursor, label, at });
    const peers = [];
    for (const [k, row] of seen) {
      if (at - row.at > 3600000 || seen.size > 2000) seen.delete(k);
      else if (row.machineId === machineId && row.key === key && k !== id && body.details === true) {
        peers.push({ device: row.label + " · " + row.client.slice(0, 5), cursor: row.cursor, age: at - row.at });
      }
    }
    return { peers: peers.slice(-10).reverse() };
  };
}
module.exports = { createPositions };
