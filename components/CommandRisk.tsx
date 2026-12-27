export function CommandRisk({ command }: { command: string }) {
  const risks = [
    [/\b(?:rm|rmdir|del|Remove-Item|truncate|mkfs)\b|git\s+(?:clean|reset\s+--hard)/i, "May remove or overwrite data"],
    [/\b(?:sudo|doas|chmod|chown)\b/, "Elevated privileges or permission changes"],
    [/\b(?:curl|wget)\b[\s\S]*\|\s*(?:sh|bash|zsh)\b/, "Executes downloaded code"],
    [/git\s+push\b|\b(?:npm|pnpm)\s+publish\b/, "Publishes to a remote service"],
  ] as const;
  return <>{risks.map(([pattern, label]) => pattern.test(command) && <strong className="command-risk" key={label}>{label}</strong>)}</>;
}
