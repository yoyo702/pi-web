import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const macChromiumArchitecture = process.arch === "arm64" ? "arm64" : "x64";
const localMacChromium = join(homedir(), `Library/Caches/ms-playwright/chromium-1228/chrome-mac-${macChromiumArchitecture}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
const localLaunchOptions = process.platform === "darwin" && existsSync(localMacChromium) ? { executablePath: localMacChromium } : {};

const e2ePort = process.env.PI_WEB_E2E_PORT ?? "30142";
const e2eDist = process.env.PI_WEB_E2E_DIST ?? ".next-e2e";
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
    command: `PI_WEB_E2E=1 PI_WEB_SUBAGENTS_DIR=/tmp/pi-web-e2e-subagents PI_WEB_CHANGE_CHECKPOINTS_DIR=/tmp/pi-web-e2e-change-checkpoints PI_WEB_SCHEDULER_DISABLED=1 PI_WEB_DEV_TASKS_WAKES_DISABLED=1 TIANFORGE_BOT_REPORTS_DISABLED=1 TIANFORGE_BOTS_DIR=/tmp/pi-web-e2e-data/${randomUUID()}/bots PI_WEB_DEV_TASKS_WAKES_FILE=/tmp/pi-web-e2e-dev-tasks-wakes.json PI_WEB_TASK_SCHEDULES_FILE=/tmp/pi-web-e2e-task-schedules.json PI_WEB_PROJECTS_FILE=/tmp/pi-web-e2e-projects.json PI_WEB_ALLOWED_ROOTS_FILE=/tmp/pi-web-e2e-allowed-roots.json PI_WEB_NOTIFICATIONS_FILE=/tmp/pi-web-e2e-notifications.json PI_WEB_PUSH_FILE=/tmp/pi-web-e2e-push.json PI_WEB_TASK_TEMPLATES_FILE=/tmp/pi-web-e2e-task-templates.json PI_WEB_ARCHIVE_FILE=/tmp/pi-web-e2e-archive-${randomUUID()}.json PI_WEB_SESSION_INFO_FILE=/tmp/pi-web-e2e-session-info.json PI_WEB_AUTH_DEVICES_FILE=/tmp/pi-web-e2e-auth-devices.json PI_WEB_REVOKED_SESSIONS_FILE=/tmp/pi-web-e2e-revoked-sessions.json PI_WEB_HUB_GRANTS_FILE=/tmp/pi-web-e2e-data/${randomUUID()}/hub-grants.json PI_WEB_MESSAGE_SEARCH_ROOT=/tmp/pi-web-e2e-message-search PI_WEB_NEXT_DIST_DIR=${e2eDist} NEXT_PUBLIC_DISABLE_AGENTATION=1 node server/launch.cjs dev -H 127.0.0.1 -p ${e2ePort}`,
    url: e2eOrigin,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
