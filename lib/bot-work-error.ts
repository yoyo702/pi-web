import { formatMessage, type UiMessages } from "./ui-messages";
import type { BotWork } from "./bot-types";

type Labels = UiMessages["botDesk"];
export type WorkIssue =
  | { code: "relayUnavailable" | "preflightTimeout" | "preflightDirectory" | "preflightUpdate" | "preflightGit" | "preflightMismatch"; params?: never }
  | { code: "preflightCli"; params: { engine: string } }
  | { code: "modelUnavailable"; params: { model: string } }
  | { code: "dependencyFailed"; params: { workId: string } }
  | { code: "readRevoked" | "writeRevoked"; params: { project: string } }
  | { code: "timeoutError"; params: { minutes: number } }
  | { code: "engineClosed"; params: { engine: string; reason: string } }
  | { code: "taskPermissions" | "checkoutMissing" | "projectMissing" | "sessionBusy" |
      "reviewMissing" | "retainedCheckout" | "oldModel" | "modelDefaultMissing" | "oldSession" | "oldRestart"; params?: never };

/** Older ledgers and peers have only a diagnostic, sometimes followed by agent instructions. */
function legacyIssue(text: string): WorkIssue | undefined {
  if (text.includes("Bot model relay unavailable")) return {code:"relayUnavailable"};
  if (text === "模型请求失败") return {code:"oldModel"};
  if (text === "会话在完成前被关闭了") return {code:"oldSession"};
  if (text === "服务重启时它还在运行，已中断") return {code:"oldRestart"};
  const timeout = /^运行超过 (\d+) 分钟的上限，已停止$/.exec(text);
  if (timeout) return {code:"timeoutError",params:{minutes:Number(timeout[1])}};
  const dependency = /^它要等的活 (\S+) 没有完成$/.exec(text);
  if (dependency) return {code:"dependencyFailed",params:{workId:dependency[1]}};
  const revoked = /^「(.+)」的([读写])授权已被收回$/.exec(text);
  if (revoked) return {code:revoked[2]==="写"?"writeRevoked":"readRevoked",params:{project:revoked[1]}};
}

export function workErrorText(work: Pick<BotWork,"error"|"issue">, labels: Labels) {
  const text = (work.error ?? "").split(/；(?:会话还在，)?可以用 bot_/)[0];
  const issue = work.issue ?? legacyIssue(text);
  if (!issue || !Object.hasOwn(labels, issue.code) || typeof labels[issue.code] !== "string") return text;
  return formatMessage(labels[issue.code], issue.params ?? {});
}
