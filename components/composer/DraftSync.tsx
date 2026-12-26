"use client";

import { useEffect, useRef, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { sharedDraftsFor, type DraftIssue } from "@/lib/shared-draft";
import { draftStoreFor, type ChatDraft } from "@/lib/draft-store";
import { CopyTextButton } from "@/components/CopyTextButton";

export function DraftSync({ draftKey, onValue, onRestore }: {
  draftKey?: string; onValue: (value: string) => void; onRestore: (draft: ChatDraft) => void;
}) {
  const scope = useWorkspaceScope();
  const [issue, setIssue] = useState<DraftIssue>();
  const [pending, setPending] = useState<ChatDraft>();
  const [canRecover, setCanRecover] = useState(true);
  const restore = useRef(onRestore);
  restore.current = onRestore;
  const drafts = draftStoreFor(scope);
  useEffect(() => {
    if (!draftKey) return;
    const update = (recovered: boolean) => {
      const item = drafts.isSending(draftKey) ? undefined : drafts.unconfirmed(draftKey)[0];
      setPending(item);
      setCanRecover(!item || drafts.canRecover(draftKey, item));
      const draft = recovered && drafts.getDraft(draftKey);
      if (draft) restore.current(draft);
    };
    update(false);
    const unsubscribe = drafts.subscribe(draftKey, update);
    const stop = sharedDraftsFor(scope).watch(draftKey, { issue: setIssue, text: onValue });
    return () => { unsubscribe(); stop?.(); };
  }, [scope, drafts, draftKey, onValue]);
  if (pending && draftKey) return <div className="draft-sync" role="status">
    Unconfirmed send · Check the conversation before resending
    <pre>{pending.value} {pending.images.length > 0 && ("· " + pending.images.length + " images")}</pre>
    {!canRecover && <p>Remove attachments from this draft to make space for the unsent images.</p>}
    <button type="button" disabled={!canRecover} onClick={() => drafts.recover(draftKey)}>Restore draft</button>
    <button type="button" onClick={() => drafts.recover(draftKey, true)}>Dismiss</button>
  </div>;
  if (!issue) return null;
  return <div className="draft-sync" role="status">{issue.message}
    {issue.remote && <>
      <pre>{issue.remote.value || "(Cleared)"}</pre>
      <CopyTextButton text={issue.remote.value} ariaLabel="Copy other draft" />
      <button type="button" onClick={() => issue.resolve?.(true)}>Keep mine</button>
      <button type="button" onClick={() => issue.resolve?.(false)}>Use other draft</button>
    </>}
  </div>;
}
