import type { Page } from "@playwright/test";
import type { BotView } from "@/lib/bot-types";

/** Over the real API, in the isolated folder of playwright.config.ts. */
export async function makeBot(page: Page, bot: object): Promise<BotView> {
  const { id, bots } = await (await page.request.patch("/api/bots", { data: { action: "create", bot } })).json();
  return bots.find((item: { id: string }) => item.id === id);
}
export const removeBot = (page: Page, id: string) => page.request.patch("/api/bots", { data: { action: "delete", id } }).catch(() => undefined);

/** The one project of this browser. */
export const openProject = (page: Page, cwd: string, label: string) => page.addInitScript(([path, name]) => {
  if (!localStorage.getItem("pi-web:project-workspaces:v1")) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: path, workspaces: [{ id: path, projectRoot: path, cwd: path, label: name, sessionId: null, lastActive: 1 }] }));
}, [cwd, label]);
