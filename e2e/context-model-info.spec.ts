import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { ContextUsage } from "../lib/context-usage";

const estimated: ContextUsage = {
  tokens: 382265, percent: 76.453, contextWindow: 500000, source: "estimate", estimateReason: "model_changed",
  model: { provider: "openai-codex", modelId: "gpt-6.1-sol" }, compactAtTokens: 325000, autoCompactionEnabled: true,
};

test("model connections and windows are explicit and switching replaces stale context usage", async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/models?*", (route) => route.fulfill({ json: {
    models: { "openai-codex:gpt-5.6-sol": "Current model", "openai-codex:gpt-6.1-sol": "GPT-6.1 Sol", "openai:gpt-6.1-sol": "GPT-6.1 Sol API" },
    modelList: [
      { id: "gpt-5.6-sol", provider: "openai-codex", name: "Current model", access: "account", contextWindow: 200000 },
      { id: "gpt-6.1-sol", provider: "openai-codex", name: "GPT-6.1 Sol", access: "account", contextWindow: 500000 },
      { id: "gpt-6.1-sol", provider: "openai", name: "GPT-6.1 Sol API", access: "api", contextWindow: 1050000 },
    ],
  } }));
  const { agentPosts } = await mockRunningSession(page, (body) => body.type === "set_model"
    ? { status: 200, json: { success: true, data: { id: body.modelId, provider: body.provider, contextUsage: estimated } } } : null, { busy: false });
  await page.getByRole("button", { name: "Current model", exact: true }).click();
  const account = page.getByRole("button", { name: "GPT-6.1 Sol", exact: true });
  const api = page.getByRole("button", { name: "GPT-6.1 Sol API", exact: true });
  await expect(account).toContainText("openai-codex · Account sign-in · 500K context");
  await expect(api).toContainText("openai · API · 1.05M context");
  const bounds = await api.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: testInfo.outputPath("model-connections.png") });
  // Start an old state read before the switch, then release it after acknowledgement.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pending = false;
  let delivered = false;
  await page.route(`**/api/sessions/${session.id}/state`, async (route) => {
    pending = true;
    await gate;
    await route.fulfill({ json: { running: true, state: {
      isStreaming: false, contextUsage: { ...estimated, tokens: 146883, percent: 29.3766, source: "usage", model: { provider: "openai-codex", modelId: "gpt-5.6-sol" } },
    } } }).catch(() => {});
    delivered = true;
  });
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(() => pending).toBe(true);
    await account.click();
    const selected = page.getByRole("button", { name: "GPT-6.1 Sol", exact: true });
    await expect(selected).toContainText("500K context");
    const info = page.getByRole("button", { name: "Session info", exact: true });
    await expect(info).toContainText("~76% / 500k");
    await expect(info).toHaveAttribute("title", /Model changed.*325,000 tokens \(65%\)/);
    expect(agentPosts.filter((body) => body.type === "set_model")).toHaveLength(1);
    release();
    await expect.poll(() => delivered).toBe(true);
    await expect(info).toContainText("~76% / 500k");
    await expect(selected).toBeVisible();
  } finally { release(); }

});
