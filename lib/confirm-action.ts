type ConfirmHandler = (message: string) => Promise<boolean>;
type PromptHandler = (message: string, defaultValue: string) => Promise<string | null>;

let confirmHandler: ConfirmHandler | null = null;
let promptHandler: PromptHandler | null = null;
let openDialog: { handler: ConfirmHandler | PromptHandler; cancel: () => void; closed: Promise<void> } | null = null;

/** Replaces the native dialog (blocked inside cross-origin frames); null restores it.
 * A dialog the previous handler still has open is cancelled. */
export function setConfirmHandler(next: ConfirmHandler | null): void {
  cancelDialogOf(confirmHandler);
  confirmHandler = next;
}

export function setPromptHandler(next: PromptHandler | null): void {
  cancelDialogOf(promptHandler);
  promptHandler = next;
}

function cancelDialogOf(handler: ConfirmHandler | PromptHandler | null): void {
  if (openDialog?.handler === handler) openDialog.cancel();
}

/** A handler's answer, or null when it fails, is replaced, or another dialog is open. */
async function ask(handler: ConfirmHandler | PromptHandler, answer: () => Promise<unknown>): Promise<unknown> {
  // The native dialog is modal; a handler's is not, so a second click while one
  // is open must not ask again (and so cannot run its action twice): it cancels.
  if (openDialog) return null;
  let cancel = () => {};
  const cancelled = new Promise<null>((resolve) => { cancel = () => { openDialog = null; resolve(null); }; });
  let close = () => {};
  const dialog = { handler, cancel, closed: new Promise<void>((resolve) => { close = resolve; }) };
  openDialog = dialog;
  try {
    return await Promise.race([answer(), cancelled]);
  } catch {
    return null;
  } finally {
    if (openDialog === dialog) openDialog = null;
    setTimeout(close);
  }
}

/** Resolves after the open handler dialog is closed and its answer was acted on; null when none is open. Native dialogs never are. */
export function openDialogClosed(): Promise<void> | null {
  return openDialog?.closed ?? null;
}

/** The one way to ask the user to confirm. A failing handler means cancel. */
export async function confirmAction(message: string): Promise<boolean> {
  const handler = confirmHandler;
  if (handler) return await ask(handler, () => handler(message)) === true;
  return window.confirm(message);
}

/** Text input counterpart of confirmAction; null means cancelled. */
export async function promptAction(message: string, defaultValue = ""): Promise<string | null> {
  const handler = promptHandler;
  if (handler) {
    const answer = await ask(handler, () => handler(message, defaultValue));
    return typeof answer === "string" ? answer : null;
  }
  return window.prompt(message, defaultValue);
}
