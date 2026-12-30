"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { setDialogHost, type ConfirmRequest } from "@/lib/confirm-action";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { questionText } from "@/lib/question-text";
import { ConfirmDialog } from "./agents/ConfirmDialog";

type Question = { id: number; request?: ConfirmRequest; language?: string; kind: "confirm" | "prompt"; message: string; value: string; answer(result: boolean | string | null): void };

/** Shows what confirmAction() and promptAction() ask, on every page. */
export function AppDialogs() {
  const [question, setQuestion] = useState<Question | null>(null), last = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const { language, catalog, messages } = useUiLanguage();
  useLayoutEffect(() => {
    const show = (kind: Question["kind"], message: string, value: string, language?: string, request?: ConfirmRequest) => new Promise<boolean | string | null>((resolve) => {
      const id = ++last.current;
      setQuestion({ id, kind, message, value, language, request, answer: (result) => { setQuestion((current) => current?.id === id ? null : current); resolve(result); } });
    });
    return setDialogHost({
      language,
      confirm: async (message, locale, request) => await show("confirm", message, "", locale, request) === true,
      prompt: async (message, value, locale) => await show("prompt", message, value, locale) as string | null,
    });
  }, [language]);
  const cancel = useCallback(() => question?.answer(question.kind === "prompt" ? null : false), [question]);
  if (!question) return null;
  const { request } = question;
  const { title, detail, action, danger } = questionText(question.message);
  const asks = request || question.kind === "prompt" || /[?？؟]/.test(question.message);
  const pack = question.language && Object.hasOwn(catalog, question.language) ? catalog[question.language] : messages;
  const labels = pack.dialog;
  return <ConfirmDialog key={question.id} role="alertdialog" title={request?.title ?? title} description={request ? "" : detail}
    confirmLabel={request?.confirmLabel ?? (action === "OK" || pack !== catalog.en ? labels.ok : action)}
    destructive={request?.destructive ?? danger} cancelLabel={asks ? labels.cancel : null}
    question={{ kind: question.kind, message: question.message }}
    onCancel={cancel} onConfirm={() => question.answer(question.kind === "prompt" ? input.current?.value ?? "" : true)}>
    {request?.body}
    {question.kind === "prompt" && <input ref={input} aria-label={title} defaultValue={question.value} autoComplete="off" onFocus={(event) => event.currentTarget.select()} onKeyDown={(event) => { if (event.key === "Enter" && !event.repeat && !isComposingKeyEvent(event)) { event.preventDefault(); question.answer(event.currentTarget.value); } }} />}
  </ConfirmDialog>;
}
