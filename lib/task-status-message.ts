// Task records may come from older machines. Translate known system messages
// only at the display boundary, keeping stored data and conflict checks intact.
export function taskStatusMessage(message: string): string {
  return message
    .replace(/^任务已被其他会话修改，请刷新后重试$/, "Task changed elsewhere. Refresh and try again.")
    .replace(/^任务已被其他会话修改，请刷新后重试；当前草稿仍保留。$/, "Task changed elsewhere. Refresh and try again. Your draft is safe.")
    .replace(/^文档已被其他会话修改，请刷新后合并；当前草稿仍保留。$/, "Document changed elsewhere. Refresh and merge the changes. Your draft is safe.")
    .replace(/^任务名要具体，不能还是“需求对齐 \/ 待明确”这类占位名$/, "Replace the placeholder with a specific task name.")
    .replace(/^整体审查正在进行，等它结束$/, "Wait for the final review to finish.")
    .replace(/^只有待验收的任务可以确认完成$/, "The task is not ready for completion.")
    .replace(/^整体审查结论：不可完成（第 (\d+) 轮）$/, "Cannot complete after round $1")
    .replace(/^整体审查第二次仍未通过（第 (\d+) 轮：修复后可完成），只允许一轮修复$/, "Final review failed again in round $1. Only one fix round is allowed.")
    .replace(/^不能确认完成：你接受整体审查结果之后目标分支有新提交，需要重新接受$/, "The target branch changed after acceptance. Accept the new commit before completing.")
    .replace(/^不能确认完成：整体审查之后目标分支有新提交，需要重新整体审查$/, "The target branch changed after review. Review the new commit before completing.")
    .replace(/^准备失败：([^；]+) 检查退出码 (\d+)；日志：/, "Preparation failed. $1 exited with code $2. Log at ")
    .replace(/^准备失败：/, "Preparation failed. ");
}

/** Preserve authored rulings, rejection reasons and free-form notes verbatim. */
export function taskDecisionText({ kind, detail }: import("./dev-tasks-types").TaskDecision): string {
  switch (kind) {
    case "advance":
      if (detail === "开启自动推进") return "Enabled auto-advance";
      if (detail === "关闭自动推进") return "Disabled auto-advance";
      break;
    case "pause":
      if (detail === "用户暂停任务") return "Paused the task";
      break;
    case "resume":
      if (detail === "用户继续任务") return "Resumed the task";
      if (detail === "用户继续任务（需求修订草稿已不存在）") return "Resumed the task after the revision draft was removed";
      break;
    case "tests":
      return detail.replace(/^通过 (\d+) 个测试用例$/, "Approved test cases · $1");
    case "confirm":
      return detail
        .replace(/^用户确认任务完成$/, "Confirmed completion")
        .replace(/^用户确认方案(?=；|$)/, "Confirmed the plan")
        .replace(/^按你选择的“无人介入”确认方案（分歧按推荐处理，单向门验收标准视为已通过）/, "Hands-off approval of the plan, recommended resolutions and one-way acceptance criteria")
        .replace(/；实施环境：主工作区（子 Spec 一个接一个，不建 worktree）$/, ". Run specs sequentially in the main workspace without worktrees.");
    case "accept":
      return detail.replace(/^用户接受整体审查结果（(.+?)，目标提交 ([a-f0-9]+)）：/, (_, reason, sha) =>
        (reason === "重新接受" ? "Accepted again" : "Accepted final review (" + taskStatusMessage(reason) + ")") + " at " + sha + " — ");
    case "revise":
      return detail.replace(/^用户开始修订需求（草稿 (.+)）$/, "Started revision draft $1");
  }
  return detail;
}
