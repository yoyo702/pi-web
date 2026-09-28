/**
 * Checks a Pi session file (JSONL) for the damage Pi itself reads past silently —
 * a torn last write, garbage lines, repeated entries, entries whose parent is
 * gone — and builds a repaired copy. Pure: the caller reads and writes the file.
 *
 * Pi skips lines it cannot parse and walks `parentId` from the leaf, stopping at
 * a missing parent, so these problems show up as lost or truncated history
 * rather than as errors.
 */

export type SessionIssueKind =
  | "missing-header"
  | "truncated-last-line"
  | "malformed-line"
  | "duplicate-entry"
  | "conflicting-id"
  | "broken-parent";

export interface SessionIssue {
  kind: SessionIssueKind;
  /** How many lines have this problem. */
  count: number;
  /** 1-based line numbers of the first few. */
  lines: number[];
  /** Whether Repair fixes it. */
  fixable: boolean;
  message: string;
}

export interface SessionDiagnosis {
  /** Entries Pi can read, header included. */
  entries: number;
  issues: SessionIssue[];
  /** True when there are fixable issues and the file has a session header. */
  repairable: boolean;
  /** The repaired file content; null when there is nothing to repair. */
  repaired: string | null;
}

const LINE_SAMPLE = 5;

const MESSAGES: Record<SessionIssueKind, (count: number) => string> = {
  "missing-header": () => "The file does not start with a valid session header, so Pi refuses to open it. Repair cannot fix this.",
  "truncated-last-line": () => "The last line was cut off mid-write and is skipped when loading. Repair drops it.",
  "malformed-line": (n) => `${n === 1 ? "A line is" : `${n} lines are`} not valid JSON and ${n === 1 ? "is" : "are"} skipped when loading. Repair drops ${n === 1 ? "it" : "them"}.`,
  "duplicate-entry": (n) => `${n === 1 ? "An entry is" : `${n} entries are`} repeated verbatim. Repair keeps the first copy.`,
  "conflicting-id": (n) => `${n === 1 ? "An entry reuses" : `${n} entries reuse`} an earlier entry's ID with different content; Pi uses the later copy. Repair leaves ${n === 1 ? "it" : "them"} alone.`,
  "broken-parent": (n) => `${n === 1 ? "An entry points" : `${n} entries point`} to a parent that is not in the file, which cuts the history off there. Repair links ${n === 1 ? "it" : "them"} to the entry written just before; entries that shared the lost parent stay siblings.`,
};

const FIXABLE: Record<SessionIssueKind, boolean> = {
  "missing-header": false,
  "truncated-last-line": true,
  "malformed-line": true,
  "duplicate-entry": true,
  "conflicting-id": false,
  "broken-parent": true,
};

type Entry = Record<string, unknown>;

function parseEntry(line: string): Entry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : null;
  } catch {
    return null;
  }
}

export function diagnoseSessionContent(content: string): SessionDiagnosis {
  const found = new Map<SessionIssueKind, number[]>();
  const report = (kind: SessionIssueKind, line: number) => {
    const lines = found.get(kind) ?? [];
    lines.push(line);
    found.set(kind, lines);
  };

  const rawLines = content.split("\n");
  const endsWithNewline = content.endsWith("\n");
  if (endsWithNewline) rawLines.pop();

  // Kept lines, in order; an entry is re-serialized only when its parent changes.
  const kept: { raw: string; entry: Entry; lineNumber: number }[] = [];
  const rawById = new Map<string, string>();
  rawLines.forEach((raw, index) => {
    const lineNumber = index + 1;
    if (!raw.trim()) return;
    const entry = parseEntry(raw);
    if (!entry) {
      const isUnterminatedLast = !endsWithNewline && index === rawLines.length - 1;
      report(isUnterminatedLast ? "truncated-last-line" : "malformed-line", lineNumber);
      return;
    }
    const id = typeof entry.id === "string" && entry.type !== "session" ? entry.id : null;
    if (id !== null) {
      const earlier = rawById.get(id);
      if (earlier !== undefined) {
        if (earlier.trim() === raw.trim()) {
          report("duplicate-entry", lineNumber);
          return;
        }
        report("conflicting-id", lineNumber);
      } else {
        rawById.set(id, raw);
      }
    }
    kept.push({ raw, entry, lineNumber });
  });

  // The same test Pi applies before it will open a file.
  const first = kept[0]?.entry;
  const header = first?.type === "session" && typeof first.id === "string" ? first : null;
  if (!header) report("missing-header", 1);

  // Version 1 files have no entry IDs; Pi links them in order when it migrates.
  const linked = typeof header?.version === "number" && header.version >= 2;
  const output: string[] = [];
  let previousId: string | null = null;
  // Each lost parent is replaced once, by the entry written just before its first
  // child. Later children reuse that choice, so a branch (Regenerate, Fork point)
  // stays a branch instead of being chained onto whatever was written last.
  const replacements = new Map<string, string | null>();
  kept.forEach(({ raw, entry, lineNumber }) => {
    let line = raw;
    if (linked && entry.type !== "session" && typeof entry.id === "string") {
      const parentId = entry.parentId;
      if (typeof parentId === "string" && !rawById.has(parentId)) {
        report("broken-parent", lineNumber);
        if (!replacements.has(parentId)) replacements.set(parentId, previousId);
        line = JSON.stringify({ ...entry, parentId: replacements.get(parentId) });
      }
      previousId = entry.id;
    }
    output.push(line);
  });

  const order: SessionIssueKind[] = ["missing-header", "truncated-last-line", "malformed-line", "duplicate-entry", "conflicting-id", "broken-parent"];
  const issues = order.filter((kind) => found.has(kind)).map((kind) => {
    const lines = found.get(kind)!;
    return { kind, count: lines.length, lines: lines.slice(0, LINE_SAMPLE), fixable: FIXABLE[kind], message: MESSAGES[kind](lines.length) };
  });
  const repairable = header !== null && issues.some((issue) => issue.fixable);
  return {
    entries: kept.length,
    issues,
    repairable,
    repaired: repairable ? output.join("\n") + "\n" : null,
  };
}
