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
  const request = /(?:要我|要不要|需不需要|需要我|请(?:你)?(?:确认|选择|回复|提供|告诉我)|你(?:选哪|确认.*(?:后|再))|是否(?:现在|开始|继续|可以|由我|按|将|把|要)|等你确认|你选哪种|would you like me to|should I\b|shall I\b|do you want me to|please (?:confirm|choose|provide)|waiting for your (?:confirmation|input|approval))/i;
  const negated = /(?:不需要|无需|不用)(?:你)?(?:再)?(?:确认|回复)|(?:no|without) (?:further )?confirmation (?:is )?(?:needed|required)/i;
  const directRequest = /[?？]|请(?:你)?(?:确认|选择|回复|提供|告诉我)|你确认.*(?:后|再)|等你确认|please (?:confirm|choose|provide)|waiting for your/i;
  const questions = paragraphs.filter((paragraph) => request.test(paragraph) && directRequest.test(paragraph) && !negated.test(paragraph));
  return questions.length ? questions.join("\n\n").replace(/\r\n?/g, "\n").trim().slice(0, 800) : null;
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
