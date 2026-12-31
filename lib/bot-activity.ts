import type { HubRow } from "@/lib/hub-reader";
import {
  archivedFailure,
  botWorkFailed,
  botWorkRunning,
  botWorkToDecide,
  type BotEngine,
  type BotView,
  type BotWork,
} from "@/lib/bot-types";

export function chatActivity(bot: BotView, chatId: string | null, engine: BotEngine) {
  const questions = bot.questions?.filter((q) => q.chatId === chatId && q.engine === engine) ?? [];
  // Keep cross-chat running rows (labelled separately), but never show another chat's prompt.
  const works = bot.works.filter((work) => {
    if (botWorkRunning(work)) return true;
    const request = bot.questions?.find((q) => q.delivery?.workId === work.id);
    return request ? questions.includes(request) : work.chatId === chatId && (work.chatEngine ?? "pi") === engine;
  });
  const interruptedRequests = bot.interruptedRequests?.filter(q => q.chatId === chatId && q.engine === engine);
  return { ...bot, works, questions, interruptedRequests };
}

export function unreadFailure(work: BotWork) {
  return botWorkFailed(work) && work.endedAt != null && !archivedFailure(work) && work.seenFailureAt !== work.endedAt;
}

type ActivityBot = Pick<BotView, "name" | "workspace" | "works" | "questions" | "interruptedRequests">;
export type BotActivityItem<B extends ActivityBot = BotView> = {
  bot: B;
  chatId: string;
  engine: BotEngine;
  title: string;
  updatedAt: number;
  id: string;
  work?: BotWork;
  interrupted?: import("./bot-types").InterruptedBotRequest;
  group: "waiting" | "review" | "unread" | "working";
};

export function botInbox<B extends ActivityBot>(bots: B[]): BotActivityItem<B>[] {
  const items: BotActivityItem<B>[] = [];
  for (const bot of bots) {
    for (const request of bot.interruptedRequests ?? []) {
      items.push({bot, group:"unread", id:request.id, chatId:request.chatId, engine:request.engine,
        updatedAt:request.createdAt, title:request.subject, interrupted:request});
    }
    const deliveries = new Set<string>();
    for (const question of bot.questions ?? []) {
      const workId = question.delivery?.workId;
      if (workId) deliveries.add(workId);
      items.push({
        bot,
        group: "waiting",
        id: question.id,
        chatId: question.chatId,
        engine: question.engine,
        updatedAt: question.createdAt,
        title: bot.works.find((w) => w.id === workId)?.title ?? question.question,
      });
    }
    for (const work of bot.works) {
      if (work.triaging || deliveries.has(work.id)) continue;
      const group =
        work.status === "waiting_user"
          ? "waiting"
          : unreadFailure(work)
            ? "unread"
            : botWorkToDecide(work)
              ? "review"
              : botWorkRunning(work)
                ? "working"
                : undefined;
      if (group)
        items.push({
          bot,
          group,
          id: work.id,
          work,
          chatId: work.chatId,
          engine: work.chatEngine ?? "pi",
          title: work.title,
          updatedAt: work.endedAt ?? work.startedAt ?? work.createdAt,
        });
    }
  }
  return items;
}

/** Hub opens conversations, so coalesce work sharing a destination. Never send prompts or tool arguments. */
export function botHubRows(bots: ActivityBot[]): HubRow[] {
  const grouped = new Map<string, HubRow>();
  const state = { waiting: "approval", unread: "failed", review: "completed", working: "working" } as const;
  const rank = { waiting: 0, unread: 1, working: 2, review: 3 };
  const items = botInbox(bots).sort((a, b) => rank[a.group] - rank[b.group] || b.updatedAt - a.updatedAt);
  for (const item of items) {
    if (!item.chatId) continue;
    const { bot, chatId, engine, group, updatedAt } = item;
    const key = JSON.stringify([bot.workspace, engine, chatId]);
    const existing = grouped.get(key);
    if (existing) {
      existing.snippet = [existing.snippet, item.title].filter(Boolean).join(" · ").slice(0, 280);
    } else {
      grouped.set(key, {
        kind: engine,
        id: chatId,
        cwd: bot.workspace,
        projectRoot: bot.workspace,
        botTask: true,
        state: state[group],
        updatedAt,
        title: (bot.name + " · " + item.title).slice(0, 200),
      });
    }
  }
  return [...grouped.values()].slice(0, 101);
}
