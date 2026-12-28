"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { setDialogHost } from "@/lib/confirm-action";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { questionText } from "@/lib/question-text";
import { ConfirmDialog } from "./agents/ConfirmDialog";

type Question = { id: number; kind: "confirm" | "prompt"; message: string; value: string; answer(result: boolean | string | null): void };

/** Shows what confirmAction() and promptAction() ask, on every page. The browser's own dialogs are only for before it is there. */
export function AppDialogs() {
  const [question, setQuestion] = useState<Question | null>(null), last = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const show = (kind: Question["kind"], message: string, value: string) => new Promise<boolean | string | null>((resolve) => {
      const id = ++last.current;
      setQuestion({ id, kind, message, value, answer: (result) => { setQuestion((current) => current?.id === id ? null : current); resolve(result); } });
    });
    setDialogHost({ confirm: async (message) => await show("confirm", message, "") === true, prompt: async (message, value) => await show("prompt", message, value) as string | null });
    return () => setDialogHost(null);
  }, []);
  const cancel = useCallback(() => question?.answer(question.kind === "prompt" ? null : false), [question]);
  if (!question) return null;
  const { title, detail, action, danger } = questionText(question.message), asks = question.kind === "prompt" || /\?/.test(question.message);
  return <ConfirmDialog key={question.id} role="alertdialog" title={title} description={detail} confirmLabel={action} destructive={danger} cancelLabel={asks ? "Cancel" : null} question={{ kind: question.kind, message: question.message }}
    onCancel={cancel} onConfirm={() => question.answer(question.kind === "prompt" ? input.current?.value ?? "" : true)}>
    {question.kind === "prompt" && <input ref={input} aria-label={title} defaultValue={question.value} autoComplete="off" onFocus={(event) => event.currentTarget.select()} onKeyDown={(event) => { if (event.key === "Enter" && !event.repeat && !isComposingKeyEvent(event)) { event.preventDefault(); question.answer(event.currentTarget.value); } }} />}
  </ConfirmDialog>;
}
