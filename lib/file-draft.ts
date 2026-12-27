import { diffLines } from "diff";

export interface EditBlock {
  oldLine: number;
  newLine: number;
  offset: number;
  removed: string;
  added: string;
}

export type DraftSegment =
  | { kind: "change"; block: EditBlock }
  | { kind: "context"; oldLine: number; newLine: number; text: string; count: number };

// Trim only the unchanged stretches. Adjacent edits share their context
// but always retain independent offsets for reverting.
export function contextRange(count: number, afterChange: boolean, beforeChange: boolean) {
  const head = afterChange ? Math.min(3, count) : 0;
  const tail = beforeChange ? Math.min(3, count - head) : 0;
  return { head, tail, hidden: count - head - tail };
}

// Positions are in the LF-normalized draft, not the HEAD version of a file.
export function compareDraft(original: string, draft: string) {
  const parts = diffLines(original, draft, { maxEditLength: 1000, timeout: 40 });
  if (!parts) return null;
  const blocks: EditBlock[] = [];
  const segments: DraftSegment[] = [];
  let oldLine = 1, newLine = 1, offset = 0, added = 0, removed = 0;
  let current: EditBlock | undefined;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      current = undefined;
      segments.push({ kind: "context", oldLine, newLine, text: part.value, count: part.count });
    } else {
      if (!current) {
        current = { oldLine, newLine, offset, removed: "", added: "" };
        blocks.push(current);
        segments.push({ kind: "change", block: current });
      }
      if (part.added) { added += part.count; current.added += part.value; }
      else { removed += part.count; current.removed += part.value; }
    }
    if (!part.added) oldLine += part.count;
    if (!part.removed) { newLine += part.count; offset += part.value.length; }
  }
  return { blocks, segments, added, removed };
}

export function restoreBlock(draft: string, block: EditBlock) {
  return draft.slice(0, block.offset) + block.removed + draft.slice(block.offset + block.added.length);
}

type Snapshot = { text: string; cursor: number };
type Edit = { kind: "edit"; text: string; cursor: number; input: string; time: number };
export type DraftAction = Edit | { kind: "undo" | "redo" };
export function newDraft(text: string) {
  return { text, cursor: 0, past: [] as Snapshot[], future: [] as Snapshot[], input: "", time: 0 };
}

export function editDraft(state: ReturnType<typeof newDraft>, action: DraftAction) {
  // Native history events can come from a system gesture or a browser menu.
  if (action.kind === "edit" && (action.input === "historyUndo" || action.input === "historyRedo")) {
    return editDraft(state, { kind: action.input === "historyUndo" ? "undo" : "redo" });
  }
  const { past, future, text, cursor } = state;
  const now = { text, cursor };
  if (action.kind !== "edit") {
    const undo = action.kind === "undo";
    const next = (undo ? past : future).at(-1);
    if (!next) return state;
    return { ...next, input: "", time: 0, past: undo ? past.slice(0, -1) : [...past, now],
      future: undo ? [...future, now] : future.slice(0, -1) };
  }
  if (action.text === text) return state;
  const delta = action.text.length - text.length;
  const start = action.cursor - Math.max(0, delta);
  const merge = action.input === state.input && action.time - state.time < 700 &&
    ((action.input === "insertText" && delta > 0 && start === cursor) ||
     (action.input === "deleteContentBackward" && delta < 0 && action.cursor - delta === cursor) ||
     action.input === "insertCompositionText");
  const history = merge ? past : [...past, { text, cursor: Math.max(0, start - Math.min(0, delta)) }];
  // Bound retained text even for repeated large pastes.
  let total = 0;
  let keep = 0;
  for (let i = history.length - 1; i >= 0 && keep < 80; i--) {
    total += history[i].text.length;
    if (keep && total > 2_000_000) break;
    keep++;
  }
  return { text: action.text, cursor: action.cursor, input: action.input, time: action.time,
    past: history.slice(history.length - keep), future: [] as Snapshot[] };
}
