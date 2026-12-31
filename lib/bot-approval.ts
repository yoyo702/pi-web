import { formatMessage as fmt, type UiMessages } from "@/lib/ui-messages";

/** The wire answer is independent of the label shown on each device. */
export type BotApproval =
  | { kind: "read" | "write"; name: string; path: string }
  | { kind: "delegate" | "tool"; name: string }
  | { kind: "session"; name: string; path: string; task: string }
  | { kind: "commands"; name: string; checks?: string[]; services?: string[] }
  | {
      kind: "schedule";
      name: string;
      zone: string;
      message: string;
      once?: string;
      minutes?: number;
      time?: string;
      weekday?: number;
    };

export function approvalText(messages: UiMessages, prompt: BotApproval, text: string) {
  const l = messages.botApproval;
  const title = fmt(l[prompt.kind], { name: prompt.name, path: "path" in prompt ? prompt.path : "" });
  let detail = text;
  if (prompt.kind === "session") detail = prompt.task + "\n" + fmt(l.direct, { path: prompt.path });
  if (prompt.kind === "commands") {
    const { checks, services } = prompt;
    detail = [
      ...(checks ? [checks.length ? l.checks : l.noChecks, ...checks] : []),
      ...(services ? [services.length ? l.services : l.noServices, ...services] : []),
    ].join("\n");
  }
  if (prompt.kind === "schedule") {
    const { once, time, minutes, weekday } = prompt;
    const days: Record<string, string> = l.weekdays;
    const when =
      once ??
      (minutes != null
        ? fmt(l.interval, { minutes })
        : weekday != null
          ? fmt(l.weekly, { day: days[weekday], time: time ?? "" })
          : fmt(l.daily, { time: time ?? "" }));
    detail = when + " (" + prompt.zone + ")\n" + prompt.message;
  }
  return { title, detail };
}

export function approvalOption(messages: UiMessages, option: string) {
  const { botApproval: a, tasks } = messages;
  switch (option) {
    case "once":
      return a.once;
    case "always":
      return a.always;
    case "deny":
    case "no":
      return tasks.deny;
    case "yes":
      return tasks.allow;
    case "reject":
      return messages.review.reject;
    default:
      return option;
  }
}
