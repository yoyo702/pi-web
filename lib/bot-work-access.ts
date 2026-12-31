import { botWorkspace, sessionIndex } from "./bot-store";
import { sameGrant, type Bot, type BotGrant, type BotWork } from "./bot-types";
import { conflict } from "./http-error";

export function workConflict(message: string, issue: NonNullable<BotWork["issue"]>) {
  return Object.assign(conflict(message), {issue});
}

export const workspaceGrant = (bot: Bot): BotGrant => ({
  projectRoot: botWorkspace(bot.id), label: bot.name, access: "write", worktree: false,
});

/** The owner rechecks live project access. A guest receives only its task's scope.
 * Older guests have only the project entry saved by the previous server. */
export function grantOf(bot: Bot, work: BotWork): BotGrant | undefined {
  if (work.botId !== bot.id) return;
  if (work.workspace) {
    if (bot.guest || work.adopted || work.machine || work.worktree || work.projectRoot !== botWorkspace(bot.id) ||
        (work.cwd && work.cwd !== work.projectRoot)) return;
    return workspaceGrant(bot);
  }
  if (bot.guest && work.guestGrant)
    return sameGrant(work.guestGrant, work) ? work.guestGrant : undefined;
  if (work.once && !bot.guest) {
    return { projectRoot: work.projectRoot, label: work.projectLabel, access: work.access,
      worktree: work.onceWorktree ?? true, machine: work.machine };
  }
  return bot.grants.find(grant => sameGrant(grant, work));
}

export function executionGrant(bot: Bot, work: BotWork) {
  const grant = grantOf(bot, work);
  if (!grant || (work.access === "write" && grant.access !== "write")) return;
  // A new worktree requirement cannot be met by resuming an in-place writer.
  if (work.access === "write" && work.inPlace && !work.worktree && grant.worktree) return;
  return grant;
}

export function requireExecution(bot: Bot, work: BotWork) {
  const grant = executionGrant(bot, work);
  if (!grant || bot.paused || work.takeover || work.delivery ||
      (!work.machine && work.sessionId && sessionIndex().taken(work.sessionId)))
    throw workConflict("Task permissions changed", {code:"taskPermissions"});
  return grant;
}

/** Operations that only stop or clean up work must remain possible after revocation. */
export function dispatchGrant(bot: Bot, work: BotWork, op: string, input: object) {
  if (["stop", "settings", "discard"].includes(op) ||
      (op === "control" && "action" in input && input.action === "pause") ||
      (op === "permit" && "allow" in input && input.allow === false)) return;
  const { label, worktree, checks, services } = requireExecution(bot, work);
  return { projectRoot: work.projectRoot, label, access: work.access, worktree,
    ...(work.access === "write" && !work.once && !work.adopted ?
      { checks, ...(worktree ? { services } : {}) } : {}) };
}
