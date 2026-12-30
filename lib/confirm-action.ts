import type { ReactNode } from "react";

/** Keep a text equivalent for a confirmation relayed to a separate Hub window. */
export interface ConfirmRequest {
  message: string;
  title: string;
  confirmLabel: string;
  destructive?: boolean;
  body: ReactNode;
}
type ConfirmHandler = (message: string, language?: string, request?: ConfirmRequest) => Promise<boolean>;
type PromptHandler = (message: string, defaultValue: string, language?: string) => Promise<string | null>;

interface DialogHost { language?: string; confirm: ConfirmHandler; prompt: PromptHandler }
interface DialogState {
  host?: DialogHost | null;
  confirmHandler?: ConfirmHandler | null;
  promptHandler?: PromptHandler | null;
  openDialog?: { handler: ConfirmHandler | PromptHandler; cancel: () => void; closed: Promise<void> } | null;
}

// The layout and a lazy workspace can load separate copies of this module.
// Share the host, Hub overrides and in-flight question within this window only.
const state: DialogState = typeof window === "undefined" ? {} :
  ((window as Window & { __piWebDialogs?: DialogState }).__piWebDialogs ??= {});

export function setDialogHost(next: DialogHost | null): () => void {
  if (state.host) { cancelDialogOf(state.host.confirm); cancelDialogOf(state.host.prompt); }
  state.host = next;
  return () => {
    // An old layout unmounting must not unregister its replacement.
    if (state.host === next) setDialogHost(null);
  };
}

/** Lets something else ask, such as the hub around this page; null leaves it to the app's own dialog.
 * A dialog the previous handler still has open is cancelled. */
export function setConfirmHandler(next: ConfirmHandler | null): void {
  cancelDialogOf(state.confirmHandler);
  state.confirmHandler = next;
}

export function setPromptHandler(next: PromptHandler | null): void {
  cancelDialogOf(state.promptHandler);
  state.promptHandler = next;
}

function cancelDialogOf(handler: ConfirmHandler | PromptHandler | null | undefined): void {
  if (handler && state.openDialog?.handler === handler) state.openDialog.cancel();
}

/** A handler's answer, or null when it fails, is replaced, or another dialog is open. */
async function ask(handler: ConfirmHandler | PromptHandler, answer: () => Promise<unknown>): Promise<unknown> {
  // The page goes on behind the dialog, so a second click while one is open
  // must not ask again (and so cannot run its action twice): it cancels.
  if (state.openDialog) return null;
  let cancel = () => {};
  const cancelled = new Promise<null>((resolve) => { cancel = () => { state.openDialog = null; resolve(null); }; });
  let close = () => {};
  const dialog = { handler, cancel, closed: new Promise<void>((resolve) => { close = resolve; }) };
  state.openDialog = dialog;
  try {
    return await Promise.race([answer(), cancelled]);
  } catch {
    return null;
  } finally {
    if (state.openDialog === dialog) state.openDialog = null;
    setTimeout(close);
  }
}

/** Resolves after the open handler dialog is closed and its answer was acted on; null when none is open. */
export function openDialogClosed(): Promise<void> | null {
  return state.openDialog?.closed ?? null;
}

/** Without a mounted dialog, including during teardown, nothing is approved. */
export async function confirmAction(question: string | ConfirmRequest, language = state.host?.language): Promise<boolean> {
  const handler = state.confirmHandler ?? state.host?.confirm;
  if (!handler) return false;
  return await ask(handler, () => {
    if (typeof question === "string") return language ? handler(question, language) : handler(question);
    return state.confirmHandler ? handler(question.message, language) : handler(question.message, language, question);
  }) === true;
}

/** Text input counterpart of confirmAction; null means cancelled. */
export async function promptAction(message: string, defaultValue = "", language = state.host?.language): Promise<string | null> {
  const handler = state.promptHandler ?? state.host?.prompt;
  if (!handler) return null;
  const answer = await ask(handler, () => language ? handler(message, defaultValue, language) : handler(message, defaultValue));
  return typeof answer === "string" ? answer : null;
}
