import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("diagnostics measure this session, copy sanitized metrics and stop a running check", async ({ page, isMobile }, testInfo) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => { (window as unknown as { report: string }).report = value; },
    } });
  });
  await page.route("**/api/network-path", route => route.fulfill({ json: { path: "direct" } }));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  await page.keyboard.press("ControlOrMeta+,");
  const panel = page.getByRole("dialog", { name: "Settings", exact: true });
  await panel.getByRole("button", { name: "网络诊断" }).click();
  await expect(panel.getByText("网络与性能诊断")).toBeVisible();
  const detail = page.waitForRequest(r => r.url().includes(`/api/sessions/${session.id}?`) && r.url().includes(isMobile ? "limit=12" : "limit=80"));
  await panel.getByRole("button", { name: "一键测速" }).click();
  await detail;
  await expect(panel.getByText("测试结束")).toBeVisible();
  await expect(panel.getByText("连接方式 · Tailscale Direct")).toBeVisible();
  await expect(panel.getByText(/\d+ KB\/s/)).toBeVisible();
  await expect(panel.getByText(/最近一次会话渲染/)).toContainText(/\d+ ms/);
  await panel.getByRole("button", { name: "复制诊断报告" }).click();
  const report = await page.evaluate(() => (window as unknown as { report: string }).report);
  expect(JSON.parse(report).probes).toHaveLength(6);
  expect(JSON.parse(report).recent.length).toBeGreaterThan(0);
  expect(report).not.toContain(session.id);
  expect(report).not.toContain("Working on it");
  expect(report).not.toContain("/api/");
  expect(await panel.locator(".settings-content").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("diagnostics.png") });
  await page.route("**/api/network-check", route => route.fulfill({ status: 503 }));
  await panel.getByRole("button", { name: "一键测速" }).click();
  await expect(panel.getByRole("alert")).toContainText("请求失败");
  await expect(panel.getByText("测试结束")).toBeVisible();
  await page.route("**/api/network-check", () => {});
  await panel.getByRole("button", { name: "一键测速" }).click();
  await panel.getByRole("button", { name: "停止测试" }).click();
  await expect(panel.getByText("已停止")).toBeVisible();
  expect(agentPosts.some(post => post.type === "prompt")).toBe(false);
});
