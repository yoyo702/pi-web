"use client";
import { useState } from "react";

type Draft = { text: string; segments: { start: number; end: number }[] };
const empty: Draft = { text: "", segments: [] };

// Offsets refer only to recognized words. Manual edits inside a segment make
// that segment user-owned, while untouched segments stay individually removable.
function editDraft({ text, segments }: Draft, next: string): Draft {
  let left = 0,
    right = text.length;
  const delta = next.length - text.length;
  while (left < text.length && text[left] === next[left]) left++;
  while (right > left && right + delta > left && text[right - 1] === next[right + delta - 1]) right--;
  return {
    text: next,
    segments: segments.flatMap(({ start, end }) => {
      if (end <= left) return [{ start, end }];
      if (start >= right) return [{ start: start + delta, end: end + delta }];
      return [];
    }),
  };
}

function removeLast({ text, segments }: Draft): Draft {
  const last = segments.at(-1)!;
  let { start, end } = last;
  if (text[start - 1] === "\n") start--;
  else if (text[end] === "\n") end++;
  const removed = end - start;
  return {
    text: text.slice(0, start) + text.slice(end),
    segments: segments
      .slice(0, -1)
      .map((r) => (r.start >= end ? { start: r.start - removed, end: r.end - removed } : r)),
  };
}

export function useVoiceDraft() {
  const [draft, setDraft] = useState<Draft>(empty);
  const { text, segments } = draft;
  const [cleared, remember] = useState<Draft | null>(null);
  const [hint, showHint] = useState(false);

  function resetUndo() {
    remember(null);
    showHint(false);
  }
  function appendTranscript(transcript: string) {
    setDraft((previous) => {
      const start = previous.text.length + (previous.text ? 1 : 0);
      return {
        text: previous.text ? previous.text + "\n" + transcript : transcript,
        segments: [...previous.segments, { start, end: start + transcript.length }],
      };
    });
  }
  function erase(all: boolean) {
    if (!all && !segments.length) {
      showHint(true);
      return false;
    }
    remember(draft);
    setDraft(all ? empty : removeLast(draft));
    showHint(false);
    return true;
  }
  function undo() {
    if (cleared) setDraft(cleared);
    resetUndo();
  }
  function edit(value: string) {
    resetUndo();
    setDraft(editDraft(draft, value));
  }
  function appendReply(reply: string) {
    resetUndo();
    setDraft({ ...draft, text: text ? text + "\n" + reply : reply });
  }
  return { text, hint, canUndo: !!cleared, resetUndo, appendTranscript, erase, undo, edit, appendReply };
}
