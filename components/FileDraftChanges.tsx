"use client";

import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Redo2, Undo2 } from "lucide-react";
import { compareDraft, contextRange, restoreBlock, type DraftSegment } from "@/lib/file-draft";

function Lines({ text, oldLine, newLine }: { text: string; oldLine?: number; newLine?: number }) {
  if (!text) return null;
  const rows = text.replace(/\n$/, "").split("\n");
  const kind = oldLine === undefined ? "added" : newLine === undefined ? "removed" : "context";
  // Avoid mounting hundreds of thousands of elements for newline-heavy files.
  if (rows.length > 1000) {
    return <pre className="draft-long-context">{text}</pre>;
  }
  return <div className={"draft-lines draft-" + kind}>
    {rows.map((row, i) => <div key={i}>
      <span>{oldLine !== undefined && oldLine + i}</span>
      <span>{newLine !== undefined && newLine + i}</span>
      <span>{kind === "removed" ? "−" : kind === "added" ? "+" : ""}</span>
      <code>{row || " "}</code>
    </div>)}
    {!text.endsWith("\n") && <small>No newline at end of file</small>}
  </div>;
}

function ContextLines({ segment, first, last, full }: {
  segment: Extract<DraftSegment, { kind: "context" }>; first: boolean; last: boolean; full: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { count, oldLine, newLine, text } = segment;
  const { head, tail, hidden } = contextRange(count, !first, !last);
  if (full || expanded || !hidden) return <Lines text={text} oldLine={oldLine} newLine={newLine} />;
  const rows = text.split("\n");
  const offset = count - tail;
  return <>
    {head > 0 && <Lines text={rows.slice(0, head).join("\n") + "\n"} oldLine={oldLine} newLine={newLine} />}
    <button type="button" className="draft-gap" onClick={() => setExpanded(true)}>
      Show {hidden} unchanged {hidden === 1 ? "line" : "lines"}
    </button>
    {tail > 0 && <Lines text={rows.slice(offset).join("\n")} oldLine={oldLine + offset} newLine={newLine + offset} />}
  </>;
}

function DraftComparison({ segments, saving, revert, draft, full }: {
  draft: string; full: boolean;
  segments: DraftSegment[]; saving: boolean; revert: (text: string, cursor: number) => void;
}) {
  return <section className="draft-comparison">
    {segments.map((segment, i) => {
      if (segment.kind === "context") return <ContextLines key={i} segment={segment}
        first={i === 0} last={i === segments.length - 1} full={full} />;
      const { block } = segment;
      return <div key={i} className="draft-change" data-offset={block.offset}>
        <header>
          <span>Line {block.newLine}</span>
          <button type="button" disabled={saving} onClick={() => revert(restoreBlock(draft, block), block.offset)}>
            Revert change
          </button>
        </header>
        <Lines text={block.removed} oldLine={block.oldLine} />
        <Lines text={block.added} newLine={block.newLine} />
      </div>;
    })}
  </section>;
}

export function FileDraftChanges({ original, draft, reviewing, onReview, undo, redo, onRestore, saving }: {
  original: string; draft: string; reviewing: boolean; onReview: (open: boolean) => void;
  undo?: () => void; redo?: () => void; onRestore: (text: string, cursor: number) => void; saving: boolean;
}) {
  const [full, setFull] = useState(false);
  const review = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ offset: string; top: number } | null>(null);
  function switchView(next: boolean) {
    if (full === next || !review.current) return;
    const top = review.current.getBoundingClientRect().top;
    const rows = Array.from(review.current.querySelectorAll<HTMLElement>(".draft-change"));
    const row = rows.find(el => el.getBoundingClientRect().bottom > top) ?? rows.at(-1);
    if (row) anchor.current = { offset: row.dataset.offset!, top: row.getBoundingClientRect().top };
    setFull(next);
  }
  useLayoutEffect(() => {
    if (review.current && anchor.current) {
      const { offset, top } = anchor.current;
      const row = review.current.querySelector<HTMLElement>('[data-offset="' + offset + '"]');
      if (row) review.current.scrollTop += row.getBoundingClientRect().top - top;
    }
    anchor.current = null;
  }, [full]);
  const dirty = original !== draft;
  const deferred = useDeferredValue(draft);
  const pending = deferred !== draft;
  const changes = useMemo(() => original !== deferred ? compareDraft(original, deferred) : null, [original, deferred]);
  return <>
    <div className="file-draft-bar" data-dirty={dirty}>
      <span role="status">{dirty ? "Unsaved" : "No changes"}</span>
      {dirty && !pending && changes && <span className="draft-count" aria-label={changes.added + " added, " + changes.removed + " removed"}>
        <b>+{changes.added}</b> <b>−{changes.removed}</b>
      </span>}
      <div>
        <button type="button" aria-label="Undo edit" title="Undo (Ctrl/⌘ Z)" disabled={saving || !undo} onClick={undo}><Undo2 size={15}/></button>
        <button type="button" aria-label="Redo edit" title="Redo (Ctrl/⌘ Shift Z)" disabled={saving || !redo} onClick={redo}><Redo2 size={15}/></button>
        {dirty && <button type="button" aria-pressed={reviewing} onClick={() => onReview(!reviewing)}>{reviewing ? "Back to edit" : "Changes"}</button>}
      </div>
    </div>
    {dirty && reviewing && <div ref={review} className="file-draft-review" role="region" aria-label="Unsaved changes">
      <div className="draft-review-header">
        {changes && <div className="draft-scope" role="group" aria-label="Comparison range" title="Compared with the file when editing began">
          <button type="button" aria-pressed={!full} onClick={() => switchView(false)}>Context</button>
          <button type="button" aria-pressed={full} onClick={() => switchView(true)}>Full file</button>
        </div>}
        <button type="button" disabled={saving} onClick={() => onRestore(original, 0)}>Revert all</button>
      </div>
      {pending ? "Comparing…" : changes ?
        <DraftComparison key={String(full)} segments={changes.segments} full={full} draft={draft} saving={saving} revert={onRestore} /> : <>
        <p>Too many differences for a line comparison. Showing both versions.</p>
        <h4>Original</h4><pre>{original}</pre><h4>Draft</h4><pre>{draft}</pre>
      </>}
    </div>}
  </>;
}
