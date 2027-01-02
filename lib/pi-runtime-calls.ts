// What Pi's process has the web process do (lib/pi-web-process.ts, server/pi-runtime-host.cjs).
import { modelCall } from "./bot-model-client";
import { runPiBotTool, type PiChat } from "./bot-extension";
import { botNote } from "./bot-tools";
import { noteBotUserAction } from "./bots";
import { withLock } from "./dev-tasks-pipeline-tools";
import { noteWakeUserAction, wakeAfterJob, type WakeInput } from "./dev-tasks-wake";
import { invalidateSessionListCache } from "./session-reader";
import { noteSessionHere } from "./sessions-here";

/** `ask` puts a question to the caller; it fails once Pi's process is gone or gave the call up. */
type Context = { signal: AbortSignal; ask(input: unknown): Promise<unknown> };

const CALLS = {
  modelCall: (_: Context, ...args: Parameters<typeof modelCall>) => modelCall(...args),
  botNote: (_: Context, botId: string, question?: string, session?: string) => botNote(botId, question, session),
  runPiBotTool: ({ ask, signal }: Context, chat: PiChat, name: string, input: unknown) => runPiBotTool(chat, name, input, ask, signal),
  noteBotUserAction: (_: Context, chatId: string, cwd: string, kind: "abort" | "prompt") => noteBotUserAction(chatId, cwd, kind),
  noteWakeUserAction: (_: Context, sessionId: string, kind: "abort" | "prompt") => noteWakeUserAction(sessionId, kind),
  wakeAfterJob: (_: Context, input: WakeInput, status: string, last: string) => wakeAfterJob(input, status, last),
  /** Held for as long as the caller works. */
  withLock: ({ ask }: Context, key: string) => withLock(key, () => ask(null)),
  invalidateSessionListCache: () => invalidateSessionListCache(),
  noteSessionHere: (_: Context, id: string) => noteSessionHere(id),
};

declare global { var __piRuntimeCalls: typeof CALLS | undefined }
/** With every session that starts, so that a hot reload counts. */
export function installRuntimeCalls(): void { globalThis.__piRuntimeCalls = CALLS; }
