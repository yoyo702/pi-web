/** What a finished Pi run reports to the activity notifications; null for a run the user aborted. */
export interface PiRunOutcome {
  event: "completed" | "failed";
  detail?: string;
  replyPending?: boolean;
}

type MessageLike = { role?: unknown; stopReason?: unknown; errorMessage?: unknown; content?: unknown };

function asMessages(value: unknown): MessageLike[] {
  return Array.isArray(value) ? value.filter((message): message is MessageLike => typeof message === "object" && message !== null) : [];
}

/** Outcome of an `agent_end` event, from its last assistant message. */
export function piRunOutcome(messages: unknown): PiRunOutcome | null {
  const last = asMessages(messages).findLast((message) => message.role === "assistant");
  if (last?.stopReason === "aborted") return null;
  if (last?.stopReason === "error") {
    return { event: "failed", detail: typeof last.errorMessage === "string" && last.errorMessage ? last.errorMessage : "The model request failed" };
  }
  const question = piReplyRequest(messages);
  return { event: "completed", ...(question ? { detail: question, replyPending: true } : {}) };
}

/** A conservative hint for explicit requests in the final prose, never an approval or an answer. */
export function piReplyRequest(messages: unknown): string | null {
  const last = asMessages(messages).findLast((message) => message.role === "assistant" || message.role === "user");
  if (last?.role !== "assistant" || last.stopReason !== "stop") return null;
  const text = messageText(last.content).slice(-4000).replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "").replace(/^\s*>.*$/gm, "");
  const paragraphs = text.split(/\n\s*\n/).filter((part) => part.trim()).slice(-3);
  const questions: string[] = [];
  for (const paragraph of paragraphs) {
    // Match within a sentence, keeping the original formatting for the reminder.
    // Only an unqualified withdrawal cancels a request about a different item.
    const prose = paragraph.replace(/`[^`\n]*`/g, " ").replace(/[*_]/g, "");
    let pending = false;
    // No lookbehind: Safari before 16.4 cannot even load a script that has one.
    for (const sentence of prose.replace(/[。！？!?；;]|\.(?=\s|$)/g, "$&\n").split("\n")) {
      if (noReplyNeeded.test(sentence)) {
        if (withdrawal.test(sentence.trim())) {
          questions.length = 0;
          pending = false;
        }
        continue;
      }
      if (asksNow(sentence)) pending = true;
    }
    if (pending) questions.push(paragraph);
  }
  return questions.length ? questions.join("\n\n").replace(/\r\n?/g, "\n").trim().slice(0, 800) : null;
}

const withdrawal = /^(?:(?:更新|update)\s*[:：]\s*)?(?:(?:现在|目前|暂时|这次)?(?:不需要|无需|不用|不必)(?:你|您)?(?:再次?|现在)?(?:操作|回复|答复|确认|处理|做任何事)(?:了)?|no (?:further )?(?:action|reply|response|confirmation|input) (?:is )?(?:needed|required))(?=[，,。.!！]|$)/i;
const noReplyNeeded = /(?:不需要|无需|不用|不必)(?:你|您)?(?:再次?|现在)?(?:操作|回复|答复|确认|处理|做任何事)(?:了)?(?=[\s，,。！!；;]|$)|(?:no|without) (?:further )?(?:action|reply|response|confirmation|input) (?:is )?(?:needed|required)/i;
const questionCue = /要我|要不要|需不需要|需要我|你选哪|是否(?:现在|开始|继续|可以|由我|按|将|把|要)|would you like me to|should I\b|shall I\b|do you want me to/i;

function asksNow(sentence: string): boolean {
  if (/[?？]/.test(sentence) && questionCue.test(sentence) && !noReplyNeeded.test(sentence)) return true;
  // "再请你确认" describes a future handoff. "等你确认后我再合并" is blocked on an answer now.
  const directive = /请(?:你|您)?(?:确认|选择|回复|提供|告诉我)|(?:需要|等)(?:你|您)确认|你确认(?=[^，,。？?]*?(?:后|再))|please (?:confirm|choose|provide)|waiting for your (?:confirmation|input|approval)/gi;
  for (const match of sentence.matchAll(directive)) {
    const before = sentence.slice(0, match.index).trimEnd();
    if (/(?:不|(?:无需|不用|不必|不需要)(?:你|您)?|不再|[“「『"'])$/.test(before)) continue;
    if (/(?:再|稍后|之后|以后|后续|回头|届时|到时(?:候)?|然后|做完后|完成后|通过后|结束后|核对后|检查后|会|将|已经|已)(?:[，,]\s*)?(?:我(?:们)?)?$/.test(before)) continue;
    if (/\b(?:will be|later|then|afterwards|no longer|not)\s*$/i.test(before)) continue;
    return true;
  }
  return false;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : "")
    .join("\n\n");
}

/** The session name, else its first user message. */
export function piSessionTitle(sessionName: string | undefined, entries: unknown): string {
  if (sessionName?.trim()) return sessionName.trim();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const message = entry && typeof entry === "object" ? (entry as { type?: unknown; message?: MessageLike }).message : undefined;
    if ((entry as { type?: unknown })?.type !== "message" || message?.role !== "user") continue;
    const text = messageText(message.content).replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return "Pi session";
}

/** The chat's own latest Pi notification (newest first): dev-task notices are never its outcome or reply hint. */
export function latestPiNotice<T extends { kind?: string; targetId?: string; source?: string }>(list: readonly T[] | null | undefined, sessionId: string | null): T | undefined {
  return list?.find((entry) => entry.kind === "pi" && entry.targetId === sessionId && entry.source !== "dev-task");
}
