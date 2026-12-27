export type Position = { runtimeId: string | null; lastEventSeq?: number; expired?: boolean; missingMessages?: number };

export function comparePosition(server: Position, cursor: string) {
  const [runtime, raw, extra] = cursor.split(":");
  if (extra !== undefined || !/^\d+$/.test(raw)) return "unknown";
  const local = Number(raw);
  if (!runtime || !Number.isSafeInteger(local) || local < 0) return "unknown";
  if (server.runtimeId !== runtime) return "replaced";
  const remote = server.lastEventSeq;
  if (remote === undefined || !Number.isSafeInteger(remote) || remote < 0) return "unknown";
  if (remote < local) return "newer";
  if (remote === local) return "synced";
  return server.expired ? "expired" : "behind";
}

// A probe started on the previous runtime cannot describe this one.
// Within a runtime the stream may already have replayed part of the gap.
export function positionGap(server: Position, requested: string, current: string) {
  if (!current || requested.split(":")[0] !== current.split(":")[0]) return;
  const status = comparePosition(server, current);
  if (status === "behind" || status === "expired" || status === "replaced") return status;
}

export function eventsBehind(server: Position, cursor: string) {
  if (comparePosition(server, cursor) !== "behind") return;
  return server.lastEventSeq! - Number(cursor.split(":")[1]);
}

// Only compare sequence numbers within one runtime. An expired replay
// still has a known range, even though it needs a full snapshot.
export function eventRange(server: Position, cursor: string) {
  const status = comparePosition(server, cursor);
  if (status !== "behind" && status !== "expired") return;
  return { runtime: server.runtimeId!, from: Number(cursor.split(":")[1]) + 1, to: server.lastEventSeq! };
}

export function recoveryResult(range: NonNullable<ReturnType<typeof eventRange>>, cursor: string) {
  const status = comparePosition({ runtimeId: range.runtime, lastEventSeq: range.to }, cursor);
  if (status === "synced" || status === "newer") return "Caught up";
  if (status === "behind") return "Pending";
  return "Unverified";
}
