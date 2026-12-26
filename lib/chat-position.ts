export type Position = { runtimeId: string | null; lastEventSeq?: number; expired?: boolean; missingMessages?: number };

export function comparePosition(server: Position, cursor: string) {
  const [runtime, raw] = cursor.split(":");
  const local = Number(raw);
  if (!runtime || !Number.isSafeInteger(local) || local < 0) return "unknown";
  if (server.runtimeId !== runtime) return "replaced";
  const remote = server.lastEventSeq;
  if (remote === undefined || !Number.isSafeInteger(remote) || remote < 0) return "unknown";
  if (remote < local) return "newer";
  if (remote === local) return "synced";
  return server.expired ? "expired" : "behind";
}
