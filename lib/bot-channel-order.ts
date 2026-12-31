import type { Receipt } from "./bot-webhook";

// Receipts are newest first. A blocked thread must not hold up another sender.
export function waitingForPrevious(rows: Receipt[], item: Receipt) {
  const source = item.source;
  if (!source || item.status !== "pending") return false;
  const index = rows.findIndex(r => r.id === item.id);
  return rows.some((r,i) => i > index && (r.status === "pending" || r.status === "started") &&
    r.source?.account === source.account && r.source.channel === source.channel &&
    r.source.thread === source.thread && r.source.user === source.user);
}
