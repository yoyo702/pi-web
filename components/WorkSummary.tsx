import { useState, type ReactNode } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { ChevronRight } from "lucide-react";
import { formatRunDuration } from "@/lib/run-duration";
import { workSummary, type Step } from "@/lib/work-summary";

const key = "pi-web:work-summary:v1";

export function WorkSummary({ steps, children, expanded = false, memoryKey }: {
  steps: Step[]; children: ReactNode; expanded?: boolean; memoryKey?: string;
}) {
  const { workspaceTabStorage } = useWorkspaceScope();
  function read(): string[] {
    const data = JSON.parse(workspaceTabStorage.getItem(key) ?? "[]");
    return Array.isArray(data) ? data.filter(id => typeof id === "string") : [];
  }
  const [manual, setManual] = useState<boolean | undefined>(() => {
    try { if (memoryKey && read().includes(memoryKey)) return !expanded; } catch { /* private browsing */ }
  });
  function toggle() {
    setManual(!open);
    if (!memoryKey) return;
    try {
      const changed = read().filter(id => id !== memoryKey);
      if (open === expanded) changed.unshift(memoryKey);
      workspaceTabStorage.setItem(key, JSON.stringify(changed.slice(0, 100)));
    } catch { /* local state still works */ }
  }
  const open = manual ?? expanded;
  const calls = steps.filter(s => s.name !== "thinking");
  const elapsed = steps.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);
  const duration = elapsed > 0 ? (elapsed < 1000 ? "<1s" : formatRunDuration(elapsed)) : "";
  const label = [workSummary(steps), calls.length > 1 && calls.length + " steps", duration && duration + " tool time"].filter(Boolean).join(" · ");
  return <div className="pi-process">
    <button type="button" aria-label={"Process details · " + label} aria-expanded={open} onClick={toggle}>
      <ChevronRight size={14} />{label}
    </button>
    {open && <div className="work-steps">{children}</div>}
  </div>;
}
