import type { BrowserContext, Page } from "@playwright/test";

interface Asked { kind: "confirm" | "prompt"; message: string; value: string }
type Listener = (dialog: AppDialog) => unknown;
/** A question of the app, with the interface of a browser dialog; it is answered with the buttons on the page. */
class AppDialog {
  constructor(private readonly page: Page, private readonly asked: Asked) {}
  type() { return this.asked.kind; }
  message() { return this.asked.message; }
  defaultValue() { return this.asked.value; }
  private root() { return this.page.locator(".confirm-dialog[data-question]"); }
  async accept(text?: string) {
    if (this.asked.kind === "prompt" && text !== undefined) await this.root().locator("input").fill(text);
    await this.root().locator("footer button").last().click();
  }
  async dismiss() { await this.root().locator("footer button").first().click(); }
}

/**
 * `page.on("dialog")` and `page.once("dialog")` get the app's questions too. As with the browser's own
 * dialogs, one that no test waits for is cancelled.
 */
export async function answerAppDialogs(context: BrowserContext): Promise<void> {
  const listeners = new WeakMap<Page, { listener: Listener; once: boolean }[]>();
  const patch = (page: Page) => {
    if (listeners.has(page)) return;
    const own: { listener: Listener; once: boolean }[] = [];
    listeners.set(page, own);
    for (const name of ["on", "once"] as const) {
      const original = page[name].bind(page) as (event: string, listener: (...args: never[]) => unknown) => Page;
      (page as unknown as Record<string, unknown>)[name] = (event: string, listener: Listener) => {
        if (event !== "dialog") return original(event, listener);
        own.push({ listener, once: name === "once" });
        return page;
      };
    }
  };
  context.pages().forEach(patch);
  context.on("page", patch);
  await context.exposeBinding("__appQuestion", async ({ page }, asked: Asked) => {
    const own = listeners.get(page) ?? [], waiting = [...own], dialog = new AppDialog(page, asked);
    for (const entry of waiting) if (entry.once) own.splice(own.indexOf(entry), 1);
    if (waiting.length) for (const { listener } of waiting) await listener(dialog);
    else await dialog.dismiss();
  });
  await context.addInitScript(() => {
    let last: Element | null = null;
    const look = () => {
      const dialog = document.querySelector<HTMLElement>(".confirm-dialog[data-question]");
      if (dialog === last) return;
      last = dialog;
      if (dialog) void (window as unknown as { __appQuestion(asked: unknown): Promise<void> }).__appQuestion({ kind: dialog.dataset.kind, message: dialog.dataset.question, value: dialog.querySelector("input")?.value ?? "" });
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  });
}
