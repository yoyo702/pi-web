"use client";

import { useMemo } from "react";
import { parseUnifiedPatch, type SplitDiffCell } from "@/lib/patch";

const SIGNS: Record<SplitDiffCell["type"], string> = { added: "+", removed: "-", context: " ", empty: " " };

/** A recorded change, before and after side by side; as written when it is not a unified diff. */
export function PatchView({ text }: { text: string }) {
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <div className="patch is-plain">{text.split(/\r?\n/).map((line, index) => {
    const kind = line.startsWith("@@") ? "hunk" : /^\+(?!\+\+)/.test(line) ? "added" : /^-(?!--)/.test(line) ? "removed" : "context";
    return <div key={index} data-kind={kind}><span className="patch-number">{index + 1}</span><span className="patch-text">{line || " "}</span></div>;
  })}</div>;
  return <div className="patch">{files.map((file, index) => <div key={index} className="patch-file">
    {files.length > 1 && <header><span title={file.oldPath || "Before"}>{file.oldPath || "Before"}</span><span title={file.newPath || "After"}>{file.newPath || "After"}</span></header>}
    <div className="patch-rows">{file.rows.map((row, at) => row.type === "hunk" ? null : [row.left, row.right].map((cell, side) => <div key={`${at}-${side}`} data-kind={cell.type}>
      <span className="patch-number">{cell.lineNo ?? ""}</span><span className="patch-sign">{SIGNS[cell.type]}</span><span className="patch-text">{cell.text || " "}</span>
    </div>))}</div>
  </div>)}</div>;
}
