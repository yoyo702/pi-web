import { confirmAction, openDialogClosed } from "@/lib/confirm-action";

/**
 * Asks whether unsaved files may go when their project is left. Inside the hub
 * a dialog does not stop the page, so more switches can be requested while the
 * question is open. All of them share it: the answer is for the latest one, and
 * a question on the screen never loses its meaning.
 *
 * `unsaved` counts the files, `latest` is the number of the newest switch.
 * An answer only permits: whoever really leaves the project clears the files.
 */
export function createDiscardQuestion({ unsaved, latest }: { unsaved: () => number; latest: () => number }): (request: number) => Promise<boolean> {
  let open: Promise<boolean> | null = null;
  let asking = 0;
  let answered: { request: number; ok: boolean } | null = null;

  async function ask(): Promise<boolean> {
    // Another question, about a single file for example, comes first.
    for (let closed = openDialogClosed(); closed; closed = openDialogClosed()) await closed;
    const files = unsaved();
    if (files === 0) return true;
    if (asking !== latest()) return false;
    const ok = await confirmAction(files === 1 ? "Discard unsaved changes to 1 open file?" : `Discard unsaved changes to ${files} open files?`);
    // A switch that began meanwhile and has not come to its question yet.
    answered = { request: latest(), ok };
    return ok;
  }

  return (request) => {
    if (answered?.request === request) return Promise.resolve(answered.ok);
    asking = request;
    open ??= ask().finally(() => { open = null; });
    return open;
  };
}
