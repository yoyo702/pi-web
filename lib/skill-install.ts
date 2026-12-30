import { runNpx } from "./npx";

export function installSkillPackage(pkg: string, target: { scope: "project"; cwd: string } | { scope: "global" }) {
  const args = ["skills", "add", pkg, "-y", "--agent", "pi"];
  if (target.scope === "global") args.push("-g");
  return runNpx(args, {
    timeout: 60_000,
    cwd: target.scope === "project" ? target.cwd : undefined,
    env: { ...process.env, FORCE_COLOR: "0" },
  });
}
