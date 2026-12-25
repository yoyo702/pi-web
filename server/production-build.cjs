/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

/** Apart from `.next`, which the development server uses. They take turns, so that a new one never replaces one that is served: TianForge and a hub can each have another. */
const BUILDS_DIR = ".next-prod";
const CURRENT = path.join(BUILDS_DIR, "current.json");
const SLOTS = ["a", "b", "c"];
// Everything the build reads. Also server/, whose modules the routes bundle.
const SOURCES = ["app", "components", "hooks", "lib", "public", "server", "instrumentation.ts", "next.config.ts", "package.json", "package-lock.json", "postcss.config.mjs", "proxy.ts", "tailwind.config.ts", "tsconfig.json"];
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
// Next can keep the environment in its cache, and the user's holds keys.
const BUILD_ENVIRONMENT = /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TERM|TMPDIR|TMP|TEMP|SystemRoot|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS)$/i;

function sourceFingerprint(root) {
  const hash = crypto.createHash("sha256").update(process.versions.node);
  const visit = (relative) => {
    const target = path.join(root, relative);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      for (const name of fs.readdirSync(target).sort()) if (name !== ".DS_Store") visit(path.join(relative, name));
    } else if (stat?.isFile() && !TEST_FILE.test(relative)) {
      hash.update(`\0${relative}\0${stat.size}\0`).update(fs.readFileSync(target));
    }
  };
  for (const source of SOURCES) visit(source);
  return hash.digest("hex");
}

/** The build to serve, `{ slot, fingerprint, distDir }`, or null. */
function currentBuild(root) {
  // An installed package has no sources and brings its build.
  if (!fs.existsSync(path.join(root, "app"))) return { distDir: ".next", fingerprint: null };
  try {
    const { slot, fingerprint } = JSON.parse(fs.readFileSync(path.join(root, CURRENT), "utf8"));
    const distDir = `${BUILDS_DIR}/${slot}`;
    return SLOTS.includes(slot) && fs.existsSync(path.join(root, distDir, "BUILD_ID")) ? { slot, fingerprint, distDir } : null;
  } catch { return null; }
}

const usersDir = (root, distDir) => path.join(root, `${distDir}.users`);

/** Marks a build as served by this process, until it ends. */
function useBuild(root, distDir) {
  const directory = usersDir(root, distDir);
  const mark = path.join(directory, String(process.pid));
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(mark, "");
  process.once("exit", () => fs.rmSync(mark, { force: true }));
}

function isInUse(root, distDir) {
  let marks = [];
  try { marks = fs.readdirSync(usersDir(root, distDir)); } catch { return false; }
  return marks.some((pid) => {
    try { process.kill(Number(pid), 0); return true; } catch (error) {
      if (error.code === "EPERM") return true;
      // It was killed, or the computer restarted.
      fs.rmSync(path.join(usersDir(root, distDir), pid), { force: true });
      return false;
    }
  });
}

function buildEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => BUILD_ENVIRONMENT.test(name)));
}

function runBuild(root, distDir) {
  const next = require.resolve("next/dist/bin/next", { paths: [root] });
  return spawnSync(process.execPath, [next, "build", "--webpack"], { cwd: root, stdio: "inherit", env: { ...buildEnvironment(), PI_WEB_NEXT_DIST_DIR: distDir } }).status === 0;
}

/** Builds when the source has changed since the last complete build, which stays in place until then. */
function ensureProductionBuild(root, build = runBuild) {
  const current = currentBuild(root);
  if (current?.fingerprint === null) return current;
  const fingerprint = sourceFingerprint(root);
  if (current?.fingerprint === fingerprint) return current;
  console.log("Building TianForge for production (about a minute)…");
  const slot = SLOTS.find((candidate) => candidate !== current?.slot && !isInUse(root, `${BUILDS_DIR}/${candidate}`));
  if (!slot) throw new Error("All builds are in use. Stop a TianForge or hub that still runs an older one.");
  const distDir = `${BUILDS_DIR}/${slot}`;
  fs.rmSync(path.join(root, distDir, "BUILD_ID"), { force: true });
  if (!build(root, distDir)) throw new Error("The production build failed. The previous build was left as it is.");
  const temporary = path.join(root, `${CURRENT}.${process.pid}`);
  fs.writeFileSync(temporary, `${JSON.stringify({ slot, fingerprint })}\n`);
  fs.renameSync(temporary, path.join(root, CURRENT));
  return { slot, fingerprint, distDir };
}

module.exports = { buildEnvironment, currentBuild, ensureProductionBuild, useBuild };
