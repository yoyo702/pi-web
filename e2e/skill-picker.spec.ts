import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

const skills = [
  { name: "global-helper", description: "Help across projects", filePath: "/tmp/agent/skills/helper/SKILL.md", sourceInfo: { scope: "user" } },
  { name: "project-review", description: "Review this project's conventions", filePath: `${session.cwd}/.agents/skills/review/SKILL.md`, sourceInfo: { scope: "project" } },
  { name: "project-tests", description: "Run focused tests", filePath: `${session.cwd}/.pi/skills/tests/SKILL.md`, sourceInfo: { scope: "project" }, disableModelInvocation: true },
  { name: "extra-helper", description: "Additional configured skill", filePath: "/tmp/shared/skills/extra/SKILL.md", sourceInfo: { scope: "temporary" } },
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  // Simulate a tab whose global stylesheet predates the new composer control.
  // The picker must bring its own styles even during a partial dev refresh.
  await page.route("**/*.css*", async (route) => {
    const response = await route.fetch();
    const css = (await response.text()).replace(/\.skill-picker-[^{]+\{[^}]*\}/g, "");
    await route.fulfill({ response, body: css });
  });
});

test("skills are scoped to the workspace, searchable, and selected without losing or sending the draft", async ({ page }, testInfo) => {
  let reads = 0;
  await page.route("**/api/skills?*", (route) => {
    reads++;
    expect(new URL(route.request().url()).searchParams.get("cwd")).toBe(session.cwd);
    return route.fulfill({ json: { skills } });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  expect(reads).toBe(0);
  const input = page.getByRole("textbox").last();
  await input.fill("Review the changes\nKeep the public API stable.");
  const trigger = page.getByRole("button", { name: "Choose skill", exact: true });
  await expect(trigger).toHaveCSS("display", "flex");
  await expect(trigger).toHaveCSS("width", "32px");
  await expect(trigger).toHaveCSS("height", "32px");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await expect(dialog).toHaveCSS("position", "fixed");
  await expect(dialog).toHaveCSS("display", "flex");
  await expect(dialog).toHaveCSS("border-radius", "12px");
  await expect(dialog).toHaveCSS("border-top-width", "1px");
  await expect(dialog.getByRole("button", { name: /project-review/ })).toHaveCSS("display", "flex");
  await expect(dialog.getByRole("button", { name: /project-review/ })).toHaveCSS("flex-direction", "column");
  const all = dialog.getByRole("tab", { name: "All", exact: true });
  const project = dialog.getByRole("tab", { name: "Project", exact: true });
  const global = dialog.getByRole("tab", { name: "Global", exact: true });
  const search = dialog.getByRole("textbox", { name: "Search skills" });
  await expect(all).toHaveAttribute("aria-selected", "true");
  await expect(all).toHaveText("All4");
  await expect(project).toHaveText("Project2");
  await expect(global).toHaveText("Global1");
  await expect(dialog.locator("button[data-skill]")).toHaveCount(4);
  await expect(dialog.getByRole("tabpanel", { name: "All" })).toContainText("extra-helper");
  await expect(dialog).toContainText("Manual invocation only");
  await project.click();
  await expect(dialog.getByRole("tabpanel", { name: "Project" }).locator("button[data-skill]")).toHaveCount(2);
  await expect(dialog.locator("button[data-skill=global-helper]")).toHaveCount(0);
  await search.fill("helper");
  await expect(dialog).toContainText("No matching skills.");
  await global.click();
  await expect(search).toHaveValue("helper");
  await expect(dialog.locator("button[data-skill]")).toHaveCount(1);
  await expect(dialog.getByRole("tabpanel", { name: "Global" })).toContainText("global-helper");
  await page.keyboard.press("Home");
  await expect(all).toBeFocused();
  await expect(all).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(project).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(global).toHaveAttribute("aria-selected", "true");
  await all.click();
  await search.fill("");
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: testInfo.outputPath("skill-picker.png") });
  await dialog.getByRole("textbox", { name: "Search skills" }).fill("conventions");
  await expect(dialog.locator("button[data-skill]")).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await expect(dialog.locator("button[data-skill]")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(input).toHaveValue("/skill:project-review Review the changes\nKeep the public API stable.");
  await expect(input).toBeFocused();
  await trigger.click();
  await dialog.getByRole("button", { name: /project-tests/ }).click();
  await expect(input).toHaveValue("/skill:project-tests Review the changes\nKeep the public API stable.");
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(agentPosts.filter((post) => ["prompt", "steer", "follow_up", "get_commands"].includes(String(post.type)))).toEqual([]);
});

test("skills can retry errors, report empty project skills, and refresh on reopening", async ({ page }) => {
  let response: { status: number; json: unknown } = { status: 503, json: { error: "Skills unavailable" } };
  await page.route("**/api/skills?*", (route) => route.fulfill(response));
  await mockRunningSession(page, undefined, { busy: false });
  const trigger = page.getByRole("button", { name: "Choose skill", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await expect(dialog.getByRole("alert")).toContainText("Skills unavailable");
  response = { status: 200, json: { skills: [skills[0]] } };
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(dialog).toContainText("global-helper");
  await dialog.getByRole("tab", { name: "Project", exact: true }).click();
  await expect(dialog).toContainText("No project skills found in this workspace.");
  await expect(dialog.locator("button[data-skill]")).toHaveCount(0);
  await dialog.getByRole("tab", { name: "Global", exact: true }).click();
  await expect(dialog).toContainText("global-helper");
  await dialog.getByRole("textbox", { name: "Search skills" }).fill("missing");
  await expect(dialog).toContainText("No matching skills.");
  await dialog.getByRole("button", { name: "Close skills" }).click();
  response = { status: 200, json: { skills } };
  await trigger.click();
  await expect(dialog.getByRole("tab", { name: "Global", exact: true })).toHaveAttribute("aria-selected", "true");
  await dialog.getByRole("tab", { name: "Project", exact: true }).click();
  await expect(dialog.getByRole("tabpanel", { name: "Project" })).toContainText("project-review");
});
