export type NoticeType = "info" | "success" | "warning" | "error";

export interface NoticeItem {
  id: string;
  message: string;
  type: NoticeType;
  count?: number;
}

export type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "remove"; id: string }
  | { type: "clear" };

export const MAX_CHAT_NOTICES = 25;

/** Keep a bounded recent list; the shelf owns interaction-aware dismissal. */
export function noticeReducer(state: NoticeItem[], action: NoticeAction): NoticeItem[] {
  if (action.type === "clear") return [];
  if (action.type === "remove") return state.filter((notice) => notice.id !== action.id);
  const repeated = state.find((notice) => notice.type === action.notice.type && notice.message === action.notice.message);
  return [{ ...action.notice, id: repeated?.id ?? action.notice.id, count: (repeated?.count ?? (repeated ? 1 : 0)) + 1 },
    ...state.filter((notice) => notice.id !== repeated?.id && notice.id !== action.notice.id),
  ].slice(0, MAX_CHAT_NOTICES);
}

export const NOTICE_LABELS: Record<NoticeType, string> = { error: "Error", warning: "Warning", success: "Success", info: "Info" };

/** Errors and warnings are read in full; the rest is only good to know. */
export const isLoudNotice = ({ type }: NoticeItem): boolean => type === "error" || type === "warning";

/** The first line with text, without its Markdown marks. */
export function noticeSummary(message: string): string {
  const line = message.split("\n").map((text) => text.replace(/^[#>*\-\s]+|[*`]/g, "").trim()).find(Boolean);
  return (line ?? message.trim()).slice(0, 300);
}

export function noticesText(notices: NoticeItem[]): string {
  return notices.map((notice) => `[${NOTICE_LABELS[notice.type]}${(notice.count ?? 1) > 1 ? ` ×${notice.count}` : ""}]\n${notice.message}`).join("\n\n");
}
