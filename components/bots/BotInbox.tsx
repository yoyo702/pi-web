"use client";

import { Check } from "lucide-react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useBots } from "@/hooks/useBots";
import { approvalText } from "@/lib/bot-approval";
import { botInbox, type BotActivityItem } from "@/lib/bot-activity";
import { formatMessage } from "@/lib/ui-messages";
import { ProductStatusDot } from "@/components/ProductStatus";
import { useBotChange } from "./BotPanel";

export function useBotInbox() {
  return botInbox(useBots());
}

export function BotInbox({ items, open }: { items: BotActivityItem[]; open(item: BotActivityItem): void }) {
  const { botActivity: a, tasks } = useUiLanguage().messages;
  const groups = { waiting: tasks.waiting, unread: a.unread, review: a.review, working: tasks.working };
  return (
    <section className="bot-inbox" aria-label={a.inbox}>
      <div className="activity-center-heading">{a.inbox}</div>
      {(["waiting", "unread", "review", "working"] as const).map((group) => {
        const rows = items.filter((item) => item.group === group);
        return (
          rows.length > 0 && (
            <details key={group} open={group !== "working"}>
              <summary>
                {groups[group]} · {rows.length}
              </summary>
              {rows.map((item) => (
                <InboxRow key={item.bot.id + "/" + item.id} item={item} open={open} />
              ))}
            </details>
          )
        );
      })}
    </section>
  );
}

function InboxRow({ item, open }: { item: BotActivityItem; open(item: BotActivityItem): void }) {
  const { bot, work, group } = item;
  const { change, busy, error } = useBotChange(bot);
  const { messages } = useUiLanguage();
  const a = messages.botActivity;
  const prompt = bot.questions?.find((q) => q.id === item.id)?.approval;
  const title = item.interrupted ? messages.access.interruptedAction[item.interrupted.kind] + " · " + item.title
    : prompt ? approvalText(messages, prompt, "").title : item.title;
  const status = { waiting: "approval", unread: "failed", review: "completed", working: "running" } as const;
  const detail = [bot.name, work?.machine?.name, work?.projectLabel].filter(Boolean).join(" · ");
  return (
    <>
      <div className="bot-inbox-row">
        <button type="button" title={formatMessage(a.openChat, { name: bot.name })} onClick={() => open(item)}>
          <ProductStatusDot status={status[group]} size={7} title={title} />
          <span>
            <strong>{title}</strong>
            <small>{detail}</small>
          </span>
        </button>
        {group === "unread" && (work || item.interrupted) && (
          <button
            type="button"
            disabled={busy !== null}
            aria-label={a.read + " · " + title}
            title={a.read}
            onClick={() => void change(item.id, work ? { action: "read-failure", workId: work.id, endedAt: work.endedAt }
              : { action:"dismiss-interrupted-request", questionId:item.id })}
          >
            <Check size={15} />
          </button>
        )}
      </div>
      {error && <span role="alert">{error}</span>}
    </>
  );
}
