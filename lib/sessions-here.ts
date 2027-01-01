// A session was started or gone on with in TianForge (server/sessions-here.cjs). Only the web process writes that
// list; Pi's process passes the call on.
import { webProcess } from "./pi-web-process";

export function noteSessionHere(id: string): void {
  const web = webProcess();
  if (web) return web.tell("noteSessionHere", id);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  try { (require("@/server/sessions-here.cjs") as { noteHere(id: string): void }).noteHere(id); } catch { /* Never disturbs the chat. */ }
}
