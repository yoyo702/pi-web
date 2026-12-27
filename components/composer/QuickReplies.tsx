"use client";

import { ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useReplyList } from "@/hooks/useReplyList";

export function QuickReplies({
  insert,
  embedded = false,
  disabled = false,
}: {
  insert: (text: string) => void;
  embedded?: boolean;
  disabled?: boolean;
}) {
  const hub = !!useWorkspaceScope().workspaceMachine();
  const { replies, persist, revision, loading, failed, refresh } = useReplyList(hub);
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState<{ original: string[]; base: string; rows: string[] } | null>(null);
  const [error, setError] = useState("");
  function update(rows: string[]) {
    setError("");
    setEdit({ base: edit?.base ?? revision, original: edit?.original ?? replies, rows });
  }
  async function save() {
    if (!edit || saving) return;
    const next = edit.rows.map((text) => text.trim());
    if (next.length > 20 || next.some((text) => text.length > 400))
      return setError("Use up to 20 replies, 400 characters each.");
    if (next.some((text) => !text)) return setError("Fill in or remove empty replies.");
    if (new Set(next).size !== next.length) return setError("Remove duplicate replies before saving.");
    if (edit.base !== revision || JSON.stringify(edit.original) !== JSON.stringify(replies))
      return setError("Replies changed on another device or tab. Cancel and reopen the editor.");
    try {
      setSaving(true);
      if (!(await persist(next, edit.base)))
        return setError("Replies changed. Cancel and reopen to see the latest version.");
      setEdit(null);
      setError("");
    } catch {
      setError("Could not save replies. Your edits are still here.");
    } finally {
      setSaving(false);
    }
  }
  if (edit)
    return (
      <fieldset disabled={saving} className="quick-editor" aria-label="Edit quick replies">
        <small>
          {hub
            ? "Shared with signed-in devices on this Hub. The first three appear in the inbox."
            : "Saved in this browser."}{" "}
          {edit.rows.length}/20
        </small>
        {edit.rows.map((text, i) => (
          <div className="quick-row" key={i}>
            <div>
              <textarea
                rows={2}
                maxLength={400}
                value={text}
                aria-label={"Reply " + (i + 1)}
                placeholder="Enter a reply"
                onChange={(e) => update(edit.rows.map((value, index) => (index === i ? e.target.value : value)))}
              />
              <small className="quick-count">{text.length}/400</small>
            </div>
            <button
              type="button"
              disabled={!i}
              aria-label={"Move reply " + (i + 1) + " up"}
              title="Move up"
              onClick={() => {
                const rows = [...edit.rows];
                [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]];
                update(rows);
              }}
            >
              <ArrowUp />
            </button>
            <button
              type="button"
              aria-label={"Remove reply " + (i + 1)}
              title="Remove"
              onClick={() => update(edit.rows.filter((_, index) => index !== i))}
            >
              <Trash2 />
            </button>
          </div>
        ))}
        <button type="button" disabled={edit.rows.length >= 20} onClick={() => update([...edit.rows, ""])}>
          <Plus />
          Add reply
        </button>
        {error && <p role="alert">{error}</p>}
        <div className="quick-actions">
          <button
            type="button"
            onClick={() => {
              setEdit(null);
              setError("");
            }}
          >
            Cancel
          </button>
          <button type="button" className="composer-actions-primary" onClick={save}>
            Save replies
          </button>
        </div>
      </fieldset>
    );
  return (
    <>
      <div className="quick-heading">
        <small>{embedded ? "Quick replies" : "Tap to insert into your draft"}</small>
        <button
          type="button"
          disabled={disabled || loading}
          aria-label="Edit quick replies"
          onClick={() => update([...replies])}
        >
          <Pencil />
          Edit
        </button>
      </div>
      {failed && (
        <button type="button" onClick={() => void refresh()}>
          Hub sync unavailable · Retry
        </button>
      )}
      {loading ? (failed ? null : <p role="status">Loading quick replies…</p>) : replies.length ? (
        <div className="voice-replies">
          {replies.map((text) => (
            <button type="button" key={text} disabled={disabled} onClick={() => insert(text)}>
              {text}
            </button>
          ))}
        </div>
      ) : (
        <p>No quick replies. Tap Edit to add one.</p>
      )}
    </>
  );
}
