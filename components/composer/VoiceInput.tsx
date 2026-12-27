"use client";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { QuickReplies } from "./QuickReplies";
import { Eraser, Mic, Square, Undo2 } from "lucide-react";

import { useSpeechRecognition } from "@/hooks/useSpeechRecognition";
import { useVoiceDraft } from "@/hooks/useVoiceDraft";

export function VoiceInput({ insert, startRef }: { insert: (text: string) => void; startRef: Ref<() => void> }) {
  const draft = useVoiceDraft();
  const { text, hint, canUndo } = draft;
  const { active, lang, choose, phase, toggle, abort, unavailable, error } = useSpeechRecognition(
    draft.resetUndo,
    draft.appendTranscript,
  );
  useImperativeHandle(startRef, () => toggle);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const skipClick = useRef(false);
  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  }
  useEffect(() => cancelHold, []);
  function erase(all: boolean) {
    if (draft.erase(all)) abort();
  }
  const eraseNow = useRef(erase);
  useEffect(() => {
    eraseNow.current = erase;
  });
  return (
    <>
      {unavailable ? (
        <p role="status">{unavailable}</p>
      ) : (
        <>
          <div className="voice-controls">
            <select
              aria-label="Dictation language"
              disabled={active}
              value={lang}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="zh-CN">中文</option>
              <option value="en-US">English</option>
            </select>
            <button type="button" disabled={phase === "stopping"} onClick={toggle}>
              {active ? <Square /> : <Mic />}
              {active ? "Stop listening" : "Start dictation"}
            </button>
          </div>
          <small role="status">
            {phase === "starting"
              ? "Starting… Allow microphone access if prompted."
              : phase === "listening"
                ? "Listening… Speak now. Pause to finish."
                : phase === "stopping"
                  ? "Finishing dictation…"
                  : "Your browser’s speech service may process audio online."}
          </small>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {(error || unavailable) && <small>Click the draft below and use your keyboard’s dictation key.</small>}
      <textarea
        aria-label="Reply draft"
        placeholder="Dictated text appears here. Edit before inserting."
        rows={3}
        value={text}
        onChange={(e) => draft.edit(e.target.value)}
      />
      <div className="voice-draft-actions">
        <button
          type="button"
          disabled={!text}
          className="voice-erase"
          title="Remove last dictation · Hold to clear all"
          aria-label="Remove last dictation"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            cancelHold();
            skipClick.current = false;
            e.currentTarget.setPointerCapture(e.pointerId);
            hold.current = {
              x: e.clientX,
              y: e.clientY,
              timer: window.setTimeout(() => {
                hold.current = null;
                skipClick.current = true;
                eraseNow.current(true);
              }, 600),
            };
          }}
          onPointerMove={(e) => {
            const press = hold.current;
            if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) {
              cancelHold();
              skipClick.current = true;
            }
          }}
          onPointerUp={cancelHold}
          onLostPointerCapture={cancelHold}
          onPointerCancel={() => {
            cancelHold();
            skipClick.current = true;
          }}
          onClick={(e) => {
            if (e.detail && skipClick.current) return;
            erase(e.shiftKey);
          }}
        >
          <Eraser />
          Delete last
        </button>
        <button
          type="button"
          className="composer-actions-primary"
          disabled={!text.trim() || active}
          onClick={() => insert(text.trim())}
        >
          Insert into draft
        </button>
      </div>
      <div className="voice-erase-hint">
        <small>
          {hint ? "No unedited dictation left. Hold to clear all." : "Tap to delete one · Hold to clear all"}
        </small>
        {canUndo && (
          <button type="button" onClick={draft.undo}>
            <Undo2 />
            Undo
          </button>
        )}
      </div>
      <QuickReplies embedded disabled={active} insert={draft.appendReply} />
    </>
  );
}
