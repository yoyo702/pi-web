import { archivePreviousReview } from "./bot-evidence";
import { botWorkRunning, progressSchedule, type Bot, type BotWork } from "./bot-types";

const MINUTE = 60_000;

export function updateWatch(prior: BotWork | undefined, patch: Partial<BotWork>, at: number) {
  // Keep this clock in the owner's time domain. Peer timestamps may drift, and
  // the first start of a task can be hours before a later revision or resumption.
  if (prior && patch.status !== prior.status) {
    if (patch.status === "running" || patch.status === "checking") {
      if (prior.status === "waiting_user") {
        const waited = Math.max(0, at - (prior.watchPausedAt ?? at));
        patch.watchFrom = (prior.watchFrom ?? prior.runAt ?? at) + waited;
        patch.watchPausedAt = undefined;
      } else if (!botWorkRunning(prior)) {
        patch.watchFrom = at;
        // Preserve notes written before history was introduced.
        archivePreviousReview(prior);
        patch.assessment = undefined;
        patch.retrospective = undefined;
        if (!prior.machine) patch.recentTools = undefined;
        patch.watchPausedAt = undefined;
        patch.inspection = undefined;
      }
    } else if (patch.status === "waiting_user") {
      patch.watchPausedAt = at;
      patch.reportPending = undefined;
    } else if (patch.status === "queued") {
      patch.watchFrom = undefined;
      patch.watchPausedAt = undefined;
      patch.inspection = undefined;
      patch.reportPending = undefined;
    }
  }
}

// A correction can itself cause activity. Let the reviewer finish recording it.
export const keepsInspection = (work: BotWork) =>
  work.inspection?.reason === "late" || !!work.inspection?.correctionRequested;

export function nextInspection(bot: Bot, work: BotWork, reason: "late" | "silent", at: number): BotWork["inspection"] {
  if (bot.guest || !botWorkRunning(work) || work.takeover || work.stopWanted) return;
  const { from, interval, due, scheduledMinutes } = progressSchedule(work, bot.limits);
  if (from == null || (reason === "late" && (due == null || at < due))) return;
  const elapsedMinutes = Math.max(0, Math.floor((at - from) / MINUTE));
  const previous = work.inspection;
  if (due != null && at >= due) reason = "late";
  if (work.reportPending) {
    // An outstanding silence wake now covers the deadline too. Keep its identity.
    if (previous?.reason === "silent" && reason === "late")
      return { ...previous, reason, scheduledMinutes: elapsedMinutes, followUpMinutes: undefined };
    return;
  }
  return { at, elapsedMinutes, interval, reason, turn: work.runAt, count: (previous?.count ?? 0) + 1,
    scheduledMinutes: reason === "late" ? elapsedMinutes : scheduledMinutes,
    correctionRequested: previous?.turn === work.runAt ? previous?.correctionRequested : undefined,
    followUpMinutes: reason === "silent" ? previous?.followUpMinutes : undefined };
}
