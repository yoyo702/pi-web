import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** `npm run test:e2e:hub-real`: the hub with two real pi-web servers, which the test starts itself. */
export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: ["hub-real.spec.ts", "hub-bots-real.spec.ts"],
  projects: base.projects!.filter(({ name }) => name === "chromium"),
  webServer: undefined,
});
