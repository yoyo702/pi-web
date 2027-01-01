import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const macChromiumArchitecture = process.arch === "arm64" ? "arm64" : "x64";
const localMacChromium = join(homedir(), `Library/Caches/ms-playwright/chromium-1228/chrome-mac-${macChromiumArchitecture}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
const localLaunchOptions = process.platform === "darwin" && existsSync(localMacChromium) ? { executablePath: localMacChromium } : {};

const e2ePort = process.env.PI_WEB_E2E_PORT ?? "30142";
const e2eDist = process.env.PI_WEB_E2E_DIST ?? ".next-e2e";
// Of this run alone: what earlier runs left behind slowed later ones down, and two at once disturbed each other.
const e2eData = `/tmp/pi-web-e2e-data/${randomUUID()}`;
// Those of runs from before yesterday; a run that is still going is younger.
try {
  for (const name of readdirSync("/tmp/pi-web-e2e-data")) {
    const dir = join("/tmp/pi-web-e2e-data", name);
    if (Date.now() - statSync(dir).mtimeMs > 86_400_000) rmSync(dir, { recursive: true, force: true });
  }
} catch { /* nothing there yet */ }
const e2eOrigin = `http://127.0.0.1:${e2ePort}`;

export default defineConfig({
  testDir: "./e2e",
  // Starts two servers and a hub of its own, see playwright.hub-real.config.ts.
  testIgnore: ["hub-real.spec.ts", "hub-bots-real.spec.ts"],
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: e2eOrigin,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    launchOptions: localLaunchOptions,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: `PI_WEB_E2E=1 PI_WEB_SUBAGENTS_DIR=${e2eData}/subagents PI_WEB_CHANGE_CHECKPOINTS_DIR=${e2eData}/change-checkpoints PI_WEB_SCHEDULER_DISABLED=1 PI_WEB_DEV_TASKS_WAKES_DISABLED=1 TIANFORGE_BOT_REPORTS_DISABLED=1 TIANFORGE_BOTS_DIR=${e2eData}/bots PI_WEB_DEV_TASKS_WAKES_FILE=${e2eData}/dev-tasks-wakes.json PI_WEB_TASK_SCHEDULES_FILE=${e2eData}/task-schedules.json PI_WEB_PROJECTS_FILE=${e2eData}/projects.json PI_WEB_ALLOWED_ROOTS_FILE=${e2eData}/allowed-roots.json PI_WEB_NOTIFICATIONS_FILE=${e2eData}/notifications.json PI_WEB_PUSH_FILE=${e2eData}/push.json PI_WEB_TASK_TEMPLATES_FILE=${e2eData}/task-templates.json PI_WEB_ARCHIVE_FILE=${e2eData}/archive.json PI_WEB_SESSION_INFO_FILE=${e2eData}/session-info.json PI_WEB_SESSIONS_HERE_FILE=${e2eData}/sessions-here.json PI_WEB_AUTH_DEVICES_FILE=${e2eData}/auth-devices.json PI_WEB_REVOKED_SESSIONS_FILE=${e2eData}/revoked-sessions.json PI_WEB_HUB_GRANTS_FILE=${e2eData}/hub-grants.json PI_WEB_MESSAGE_SEARCH_ROOT=${e2eData}/message-search PI_WEB_NEXT_DIST_DIR=${e2eDist} NEXT_PUBLIC_DISABLE_AGENTATION=1 node server/launch.cjs dev -H 127.0.0.1 -p ${e2ePort}`,
    url: e2eOrigin,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
