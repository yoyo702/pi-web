import { expect, test } from "./support/test";

test("Claude catalog refresh keeps custom definitions and picker choices", async ({ page, isMobile }) => {
  let config = { providers: { relay: { api: "anthropic-messages", baseUrl: "https://relay.invalid", models: [{ id: "existing", contextWindow: 555555 }] } } };
  let refreshed = false, offline = false;
  await page.route("**/api/models-config", route => {
    if (route.request().method() === "PUT") {
      config = route.request().postDataJSON();
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: config });
  });
  await page.route("**/api/models-config/catalog", route => {
    expect(route.request().postDataJSON()).toEqual({ provider: "relay" });
    if (offline) return route.fulfill({ status: 502, json: { error: "offline" } });
    return route.fulfill({ json: { models: [{ id: "existing", contextWindow: 1 }, { id: "new-model" }, ...(refreshed ? [{ id: "later" }] : [])] } });
  });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const open = async () => {
    await page.goto("/");
    if (isMobile) {
      await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Agents" }).click();
      await page.getByRole("button", { name: "TianForge app menu" }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
    } else await page.getByRole("button", { name: "Settings" }).first().click();
    await dialog.getByRole("button", { name: "Models" }).click();
  };
  await open();
  const existing = dialog.getByRole("checkbox", { name: "existing" });
  const added = dialog.getByRole("checkbox", { name: "new-model" });
  await expect(added).toBeVisible();
  await expect(added).not.toBeChecked();
  await existing.uncheck();
  await added.check();
  refreshed = true;
  await dialog.getByText("Refresh list").click();
  await expect(dialog.getByRole("checkbox", { name: "later" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "later" })).not.toBeChecked();
  offline = true;
  await dialog.getByText("Refresh list").click();
  await expect(dialog.getByText("offline")).toBeVisible();
  await expect(added).toBeChecked();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Saved", { exact: true })).toBeVisible();
  expect(config.providers.relay.models).toEqual([{ id: "existing", contextWindow: 555555, piWebHidden: true }, { id: "new-model" }]);
  offline = false;
  await open();
  await expect(existing).not.toBeChecked();
  await expect(added).toBeChecked();
});

test("shared parameters propagate to a new relay and can be edited in bulk", async ({ page, isMobile }) => {
  const source = { id: "model-a", contextWindow: 500000, maxTokens: 16384, input: ["text", "image"] };
  const relay = { api: "anthropic-messages", baseUrl: "https://relay.invalid" };
  const initial = { providers: {
    first: { ...relay, models: [source, { id: "model-b" }] },
    second: { ...relay, models: [] },
  } };
  let saved;
  await page.route("**/api/models-config", route => {
    if (route.request().method() === "PUT") {
      saved = route.request().postDataJSON();
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: initial });
  });
  await page.route("**/api/models-config/catalog", route => route.fulfill({ json: { models: [{ id: "model-a", contextWindow: 10000 }] } }));
  await page.goto("/");
  if (isMobile) {
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Agents" }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
  } else await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models" }).click();
  await dialog.getByText("model-a", { exact: true }).first().click();
  await dialog.getByText("Share these settings").click();
  await dialog.getByText("second", { exact: true }).click();
  await dialog.getByRole("checkbox", { name: "model-a" }).check();
  await dialog.getByText("Shared settings and bulk edits").click();
  const shared = dialog.getByRole("region", { name: "Shared model settings" });
  for (const name of ["model-a", "model-b"]) await shared.getByRole("checkbox", { name }).check();
  await shared.getByLabel("Copy settings").selectOption({ label: "Shared · model-a" });
  await shared.getByLabel(/Context window/).fill("750000");
  await shared.getByText("Apply to selected models").click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Saved", { exact: true })).toBeVisible();
  const params = { contextWindow: 750000, maxTokens: 16384, input: ["text", "image"] };
  expect(saved).toMatchObject({
    piWebShared: { "model-a": params, "model-b": params },
    providers: { first: { models: [params, params] }, second: { models: [params] } },
  });
});
