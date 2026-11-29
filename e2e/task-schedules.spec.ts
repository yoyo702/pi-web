import { expect, test, type Page, type Route } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { TaskSchedule, ScheduledRun } from "../lib/task-schedules";

const template = { id: "review-template", name: "Review project", provider: "claude" as const, permissionMode: "plan" as const, initialPrompt: "Inspect {{file}} in {{project}} on {{date}}", model: "sonnet", cwd: null, webSearch: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" };
async function setup(page: Page, isMobile: boolean, conflict = false) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/terminals?*", (route) => route.fulfill({ json: { terminals: [], stats: null } }));
  await page.route("**/api/project-scripts?*", (route) => route.fulfill({ json: { scripts: [], runner: "npm" } }));
  await page.route("**/api/task-templates?*", (route) => route.fulfill({ json: { templates: [template] } }));
  let jobs: TaskSchedule[] = [], runs: ScheduledRun[] = [], revision = 0;
  const mutations: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const handleSchedules = (route: Route) => {
    const request = route.request(), url = new URL(request.url());
    expect(url.searchParams.get("cwd")).toBe(session.cwd);
    const suffix = url.pathname.slice("/api/task-schedules".length);
    if (request.method() === "GET") return route.fulfill({ json: { jobs, runs, revision, scheduler: { available: true, running: true, disabled: false } } });
    const body = request.postDataJSON();
    mutations.push({ method: request.method(), path: suffix, body });
    if (conflict && request.method() === "PUT") return route.fulfill({ status: 409, json: { error: "This schedule changed elsewhere. Reload before saving." } });
    revision++;
    if (!suffix) {
      jobs.push({ ...body, id: "schedule-1", version: 1, cwd: session.cwd, templateId: template.id, task: template, nextRunAt: "2026-11-30T01:30:00Z", createdAt: "2026-11-29T00:00:00Z", updatedAt: "2026-11-29T00:00:00Z" });
      return route.fulfill({ status: 201, json: { job: jobs[0] } });
    }
    if (suffix.endsWith("/stop")) { runs = runs.map((run) => ({ ...run, status: "stopped" })); return route.fulfill({ json: { stopped: true } }); }
    if (suffix.endsWith("/run")) { runs.unshift({ id: "run-1", jobId: "schedule-1", status: "running", terminalId: "scheduled-terminal", terminalAvailable: false, scheduledAt: "2026-11-29T01:00:00Z", createdAt: "2026-11-29T01:00:00Z" }); return route.fulfill({ status: 202, json: { job: jobs[0] } }); }
    if (request.method() === "DELETE") { jobs = []; runs = []; return route.fulfill({ json: { deleted: true } }); }
    jobs = jobs.map((job) => ({ ...job, ...(body.action ? { enabled: body.action === "resume", nextRunAt: body.action === "resume" ? "2026-11-30T01:30:00Z" : null } : body), version: job.version + 1 }));
    return route.fulfill({ json: { job: jobs[0] } });
  };
  await page.route("**/api/task-schedules?*", handleSchedules);
  await page.route("**/api/task-schedules/**", handleSchedules);
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "Scheduled tasks", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Scheduled tasks", exact: true });
  await expect(dialog).toBeVisible();
  return { dialog, mutations, agentPosts };
}

test("creates a zoned schedule, pauses/resumes it, queues a run, stops it and deletes with confirmation", async ({ page, isMobile }, testInfo) => {
  const { dialog, mutations, agentPosts } = await setup(page, isMobile);
  const postsBefore = agentPosts.length;
  await expect(dialog).toContainText("No schedules in this workspace");
  await dialog.getByRole("button", { name: "New schedule", exact: true }).click();
  const form = dialog.getByRole("form", { name: "New schedule" });
  await form.getByLabel("Name", { exact: true }).fill("Morning review");
  await form.getByRole("combobox", { name: "Repeat", exact: true }).selectOption("weekly");
  await form.getByRole("combobox", { name: "Weekday", exact: true }).selectOption("1");
  await form.getByLabel("Time", { exact: true }).fill("09:30");
  await form.getByLabel("Time zone", { exact: true }).fill("Asia/Shanghai");
  await form.getByLabel("Fixed file for {{file}}", { exact: false }).fill("src/app.ts");
  await expect(form).toContainText("Claude · Plan");
  await page.screenshot({ path: testInfo.outputPath("schedule-editor.png") });
  await form.getByRole("button", { name: "Save schedule", exact: true }).click();
  const job = dialog.getByRole("article", { name: "Schedule: Morning review" });
  await expect(job).toContainText("Monday at 09:30 · Asia/Shanghai");
  await expect(job).toContainText("Next:");
  expect(mutations[0].body).toMatchObject({ templateId: template.id, name: "Morning review", timing: { kind: "weekly", time: "09:30", timeZone: "Asia/Shanghai", weekday: 1 }, file: "src/app.ts", timeoutMinutes: 60, enabled: true });
  await job.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(job).toContainText("Paused");
  await job.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(job).toContainText("Enabled");
  await job.getByRole("button", { name: "Run now", exact: true }).click();
  await expect(job.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
  await expect(job.getByRole("button", { name: "Run now", exact: true })).toBeDisabled();
  await job.locator("summary").click();
  await expect(job).toContainText("Run history (1)");
  await job.getByRole("button", { name: "Stop run", exact: true }).click();
  await expect(job).toContainText("stopped");
  await page.screenshot({ path: testInfo.outputPath("schedule-history.png") });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({ path: testInfo.outputPath("schedule-history-dark.png") });
  const bounds = await dialog.locator("section").first().boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await job.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(job.getByRole("button", { name: "Confirm delete" })).toBeVisible();
  expect(mutations.some((mutation) => mutation.method === "DELETE")).toBe(false);
  await job.getByRole("button", { name: "Confirm delete" }).click();
  await expect(dialog).toContainText("No schedules in this workspace");
  expect(agentPosts).toHaveLength(postsBefore);
  await dialog.getByRole("button", { name: "Close scheduled tasks" }).click();
  await expect(dialog).toBeHidden();
});

test("a conflicting edit keeps its draft and reports the conflict", async ({ page, isMobile }) => {
  const { dialog } = await setup(page, isMobile, true);
  await dialog.getByRole("button", { name: "New schedule", exact: true }).click();
  let form = dialog.getByRole("form", { name: "New schedule" });
  await form.getByLabel("Name", { exact: true }).fill("Review");
  await form.getByLabel("Fixed file for {{file}}", { exact: false }).fill("src/a.ts");
  await form.getByRole("button", { name: "Save schedule", exact: true }).click();
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  form = dialog.getByRole("form", { name: "Edit schedule" });
  await form.getByLabel("Name", { exact: true }).fill("My unsaved name");
  await form.getByRole("button", { name: "Save schedule", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed elsewhere");
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue("My unsaved name");
});
