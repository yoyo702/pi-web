/** Reading Pi, Claude and Codex session files (JSONL): where they are and the pieces every reader needs. */
import { homedir } from "os";
import { join } from "path";
import { getAgentDir } from "./session-reader";
import { resolveProject } from "./worktree";

export interface SessionRoots { pi: string; claude: string; codex: string }

/** Pi's agent folder, `CLAUDE_CONFIG_DIR` or ~/.claude, `CODEX_HOME` or ~/.codex. */
export function sessionRoots(): SessionRoots {
  return {
    pi: getAgentDir(),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
  };
}

export type SessionRecord = Record<string, unknown>;
export const record = (value: unknown): SessionRecord | null => value && typeof value === "object" && !Array.isArray(value) ? value as SessionRecord : null;

/** The text blocks of a message's content (a string, or blocks of which only `text` ones count). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => record(block)?.type === "text" ? String(record(block)?.text ?? "") : "").join("");
}

const TITLE_LENGTH = 120;
export const firstLine = (text: string) => text.trim().split("\n")[0].slice(0, TITLE_LENGTH);

/** Each folder's project root (worktrees join their main checkout), a few `git rev-parse` at a time. */
export async function projectRootsOf(cwds: Iterable<string>): Promise<Map<string, string>> {
  const pending = [...new Set(cwds)];
  const roots = new Map<string, string>();
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < pending.length) {
      const cwd = pending[next++];
      roots.set(cwd, (await resolveProject(cwd)).projectRoot);
    }
  }));
  return roots;
}
