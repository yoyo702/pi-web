// Only explicit sections of the user's role may reach a worker. A heading inside code isn't a rule.
export function roleSection(role: string, name: string) {
  const lines: string[] = [];
  let include = false, fence = "";
  for (const line of role.split(/\r?\n/)) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) include = heading[1].toLowerCase() === name.toLowerCase();
    else if (include) lines.push(line);
  }
  return lines.join("\n").trim().slice(0, 4000);
}

export function workerRules(role: string) {
  return ["Work Rules", "Coding Rules"].map((name) => roleSection(role, name)).filter(Boolean).join("\n");
}

// Exact answers to ordinary questions only. Never translate free text into a permission response.
export function ruleAnswer(role: string, question: string) {
  if (/permission|approv|allow|grant|plan|merge|discard|publish|delete|deploy|push|权限|授[权予]|批准|确认|计划|合并|丢弃|交付|发布|删除|部署|推送/i.test(question)) return;
  for (const line of roleSection(role, "Work Answers").split("\n")) {
    const [q, a] = line.replace(/^[-*]\s+/, "").split("=>");
    if (q.trim() === question.trim() && a?.trim()) return a.trim().slice(0, 1000);
  }
}
