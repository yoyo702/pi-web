/** How long ago, for rows of a list: "now", "5m", "3h", "2d", then the date. `long` says "5m ago", and dates without a space, where a row could break. */
export function relativeTime(value: string, long = false): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000)), ago = long ? " ago" : "";
  if (minutes < 1) return long ? "just now" : "now";
  if (minutes < 60) return `${minutes}m${ago}`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${ago}`;
  const days = Math.floor(minutes / 1440);
  if (long) return days < 7 ? `${days}d ago` : new Date(time).toLocaleDateString("en-GB");
  return days < 30 ? `${days}d` : new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
