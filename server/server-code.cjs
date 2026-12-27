/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Whether the server's own code changed on disk since it was loaded. Next
 * hot-reloads pages and route handlers, but the modules this process loaded
 * through Node (the custom server and the APIs it serves) stay as they were
 * until a restart, so a browser already running newer page code can call API
 * features the server doesn't have yet. The status stream carries the changed
 * files (`server_code`) and the browser shows a restart hint.
 */
const fs = require("node:fs");
const path = require("node:path");
const workspaceStatus = require("./workspace-status.cjs");

const { isDeepStrictEqual } = require("node:util");
const runtimeKeys = ["name", "version", "type", "main", "exports", "imports", "dependencies", "optionalDependencies", "peerDependencies", "overrides"];
function sameRuntimePackage(file, loaded) {
  if (!loaded || typeof loaded !== "object") return false;
  try {
    const current = JSON.parse(fs.readFileSync(file, "utf8"));
    return runtimeKeys.every(key => isDeepStrictEqual(current[key], loaded[key]));
  } catch { return false; }
}

const SCAN_MS = 5_000;

/**
 * Tracks the modules in `cache` under `root` (not dependencies). A module is
 * changed once its file is modified after it was loaded, or deleted. The
 * modules the first scan sees are taken as loaded at `startedAt` (the process
 * start), later ones when a scan first sees them (or sees them re-required).
 */
function createServerCodeWatch({ root, cache = require.cache, now = Date.now, startedAt = now() }) {
  const loaded = new Map();
  let firstScan = true;
  const ownFile = (file) => file.startsWith(root + path.sep) && !file.split(path.sep).some((part) => part === "node_modules" || part.startsWith(".next"));
  return {
    /** Relative paths of the changed files, sorted. */
    scan() {
      for (const [file, module] of Object.entries(cache)) {
        if (!ownFile(file)) continue;
        const known = loaded.get(file);
        if (!known || known.module !== module) loaded.set(file, { module, at: firstScan ? startedAt : now() });
      }
      firstScan = false;
      const changed = [];
      for (const [file, { at, module }] of loaded) {
        let modified;
        try { modified = fs.statSync(file).mtimeMs; } catch { modified = Infinity; }
        if (modified <= at) continue;
        const relative = path.relative(root, file);
        if (relative === "package.json" && sameRuntimePackage(file, module.exports)) continue;
        changed.push(relative);
      }
      return changed.sort();
    },
  };
}

let started = false;

/** Scans every few seconds and publishes `server_code` when the changed files do. */
function start(root, restart) {
  if (started) return;
  started = true;
  // require.cache keys are real paths.
  const watch = createServerCodeWatch({ root: fs.realpathSync(root), startedAt: Date.now() - process.uptime() * 1000 });
  let changed = watch.scan();
  workspaceStatus.registerProvider("server_code", () => ({ changed, restart: restart?.snapshot() }));
  setInterval(() => {
    const next = watch.scan();
    if (next.join("\n") === changed.join("\n")) return;
    changed = next;
    workspaceStatus.notify("server_code");
  }, SCAN_MS).unref();
}

module.exports = { createServerCodeWatch, start };
