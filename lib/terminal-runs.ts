import type { Terminal, IMarker } from "@xterm/xterm";

export type ShellRun = { start: IMarker; end: IMarker; code: number | null; elapsed: number };
export function watchShell(term: Terminal, publish: (runs: ShellRun[]) => void) {
  let start: IMarker | undefined;
  let time = 0;
  const runs: ShellRun[] = [];
  const osc = term.parser.registerOscHandler(133, (data) => {
    const [event, result] = data.split(";");
    if (event === "C") {
      start?.dispose();
      start = term.registerMarker(0);
      time = performance.now();
    } else if (event === "D" && start) {
      const end = term.registerMarker(0);
      if (end && !start.isDisposed) {
        runs.unshift({
          start,
          end,
          code: /^\d{1,4}$/.test(result) ? Number(result) : null,
          elapsed: Math.round(performance.now() - time),
        });
        if (runs.length > 60) {
          const old = runs.pop()!;
          old.start.dispose();
          old.end.dispose();
        }
        publish(runs.filter((r) => !r.start.isDisposed));
      } else end?.dispose();
      start = undefined;
    }
    return false;
  });
  return () => {
    osc.dispose();
    start?.dispose();
    for (const run of runs) {
      run.start.dispose();
      run.end.dispose();
    }
  };
}

export function runText(term: Terminal, run: ShellRun) {
  if (run.start.isDisposed || run.end.isDisposed || term.buffer.active.type !== "normal") return "";
  const lines = [];
  for (let n = Math.max(run.start.line - 1, run.end.line - 200); n <= run.end.line; n++) {
    lines.push(term.buffer.active.getLine(n)?.translateToString(true) ?? "");
  }
  return lines.join("\n").trim().slice(-12000);
}
