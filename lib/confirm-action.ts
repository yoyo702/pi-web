type ConfirmHandler = (message: string) => Promise<boolean>;

let handler: ConfirmHandler | null = null;
let pending = false;

/** Replaces the native dialog (blocked inside cross-origin frames); null restores it. */
export function setConfirmHandler(next: ConfirmHandler | null): void {
  handler = next;
}

/** The one way to ask the user to confirm. A failing handler means cancel. */
export async function confirmAction(message: string): Promise<boolean> {
  const current = handler;
  if (current) {
    // The native dialog is modal; a handler's is not, so a second click while one
    // is open must not ask again (and so cannot run its action twice): it cancels.
    if (pending) return false;
    pending = true;
    try {
      return (await current(message)) === true;
    } catch {
      return false;
    } finally {
      pending = false;
    }
  }
  return window.confirm(message);
}

type PromptHandler = (message: string) => Promise<string | null>;

let promptHandler: PromptHandler | null = null;

export function setPromptHandler(next: PromptHandler | null): void {
  promptHandler = next;
}

/** Text input counterpart of confirmAction; null means cancelled. */
export async function promptAction(message: string): Promise<string | null> {
  const current = promptHandler;
  if (current) {
    try {
      return await current(message);
    } catch {
      return null;
    }
  }
  return window.prompt(message);
}
