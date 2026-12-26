import { expect, test } from "./support/test";

test("toggle and delete a standalone skill after confirmation, keeping package skills", async ({ page, isMobile }) => {
  const filePath = "/home/user/.agents/skills/demo/SKILL.md";
  const removal = { path: "/home/user/.agents/skills/demo", link: false, version: "v1" };
  const skill = { name: "demo", description: "Example", filePath, sourceInfo: { scope: "user" }, disableModelInvocation: false };
  let deleted = false;
  await page.route("**/api/skills?*", route => route.fulfill({ json: { skills: [
    ...deleted ? [] : [{ ...skill, removal }],
    { ...skill, name: "bundled", filePath: "/pkg/SKILL.md", sourceInfo: { origin: "package" } },
  ] } }));
  await page.route("**/api/skills", route => {
    const req = route.request();
    expect(req.postDataJSON()).toMatchObject({ cwd: expect.any(String), filePath });
    if (req.method() === "PATCH") {
      expect(req.postDataJSON().disableModelInvocation).toBe(true);
      return route.fulfill({ json: { success: true, removal: { ...removal, version: "v2" } } });
    }
    expect(req.method()).toBe("DELETE");
    expect(req.postDataJSON()).toMatchObject({ version: "v2", confirm: true });
    deleted = true;
    return route.fulfill({ json: { success: true, backup: "/hidden-backup" } });
  });
  await page.goto("/");
  if (isMobile) {
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Agents" }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
  } else await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Skills", exact: true }).click();
  await dialog.getByTitle(/Visible in model prompt/).click();
  await expect(dialog.getByTitle(/Hidden from model prompt/)).toBeVisible();
  const remove = dialog.getByRole("button", { name: "Remove skill" });
  page.once("dialog", d => d.dismiss());
  await remove.click();
  expect(deleted).toBe(false);
  page.once("dialog", d => d.accept());
  await remove.click();
  await expect(dialog.getByRole("status")).toContainText("/hidden-backup");
  await expect(dialog.getByText(/This skill comes from a plugin/)).toBeVisible();
  await expect(remove).toHaveCount(0);
});
