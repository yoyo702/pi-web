export type Version = { text: string; date: number; entry: string; draft?: string };
export type Saved = { path: string; versions: Version[]; automatic?: boolean };
export function readOutputs(raw: string | null): Saved[] {
  const rows = JSON.parse(raw || "[]");
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (row) =>
        row &&
        typeof row.path === "string" &&
        Array.isArray(row.versions) &&
        row.versions.every((v: Version) => v && typeof v.text === "string" && typeof v.date === "number"),
    )
  )
    throw Error();
  return rows;
}
export function captureOutput(
  storage: Pick<Storage, "getItem" | "setItem">,
  cwd: string | undefined | null,
  path: string,
  text: string,
) {
  if (!cwd || text.length > 80000) return;
  const key = "pi-web:outputs:v1:" + cwd;
  try {
    const rows = readOutputs(storage.getItem(key));
    const item = rows.find((s) => s.path === path);
    if (item?.automatic !== true || item.versions[0]?.text === text) return;
    item.versions = [{ text, date: Date.now(), entry: "" }, ...item.versions].slice(0, 8);
    const raw = JSON.stringify(rows);
    if (raw.length > 500000) return "Output library full";
    storage.setItem(key, raw);
  } catch {
    return "Cannot save output snapshot";
  }
}
export function firstConflict(text: string) {
  const marker = /^(<<<<<<< |\|\|\|\|\|\|\| |=======$|>>>>>>> ).*(?:\n|$)/gm;
  let start = -1,
    left = -1,
    ancestor = -1,
    separator = -1,
    right = -1;
  for (const match of text.matchAll(marker)) {
    const pos = match.index,
      end = pos + match[0].length;
    if (match[1] === "<<<<<<< " && start === -1) {
      start = pos;
      left = end;
    } else if (start === -1) return;
    else if (match[1] === "||||||| " && ancestor === -1 && separator === -1) ancestor = pos;
    else if (match[1] === "=======" && separator === -1) {
      separator = pos;
      right = end;
    } else if (match[1] === ">>>>>>> " && right !== -1) {
      return {
        start,
        current: text.slice(left, ancestor === -1 ? separator : ancestor),
        incoming: text.slice(right, pos),
        replace: (part: string) => text.slice(0, start) + part + text.slice(end),
      };
    } else return;
  }
}
