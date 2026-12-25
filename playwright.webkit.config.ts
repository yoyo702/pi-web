import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

/**
 * `npm run test:e2e:webkit`: the hub's page, its frames and the confirmation
 * dialogs in WebKit, once `npx playwright install webkit` was run. Playwright's
 * WebKit is close to Safari but not Safari itself, see docs/product/hub.md.
 */
export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: ["hub-shell.spec.ts", "hub-embed.spec.ts", "hub-real.spec.ts"],
  // The path in there is Chromium's.
  // Requests of a page with a service worker pass by `page.route` in this WebKit.
  use: { ...base.use, launchOptions: {}, serviceWorkers: "block" },
  projects: [{ name: "webkit", use: { ...devices["Desktop Safari"] } }],
});
