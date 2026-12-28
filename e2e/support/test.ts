import { test as base } from "@playwright/test";
import { answerAppDialogs } from "./dialogs";
import type { ProjectCatalog, ProjectCatalogChange, SharedProject } from "../../lib/project-catalog-sync";

export * from "@playwright/test";

/** Unrelated UI tests must not import every earlier test's shared projects.
 * The real API + concurrent devices + SSE are exercised in project-catalog.test.mjs.
 * A dedicated browser integration test can opt out with mockProjectCatalog: false.
 */
export const test = base.extend<{ mockProjectCatalog: boolean; mockSessionGroups: boolean; mockProjectGroups: boolean }>({
  mockProjectCatalog: [true, { option: true }],
  mockSessionGroups: [true, { option: true }],
  mockProjectGroups: [true, { option: true }],
  context: async ({ context }, run) => { await answerAppDialogs(context); await run(context); },
  page: async ({ page, mockProjectCatalog, mockSessionGroups, mockProjectGroups }, run) => {
    if (mockProjectGroups) await page.route("**/api/project-groups", (route) => route.fulfill({ json: { groups: [] } }));
    if (mockSessionGroups) await page.route("**/api/session-groups", (route) => route.fulfill({ json: { groups: [] } }));
    if (mockProjectCatalog) {
      const projects = new Map<string, SharedProject>();
      const removed = new Set<string>();
      const catalog: ProjectCatalog = { id: "isolated-project-catalog", revision: 0, projects: [] };
      await page.context().route("**/api/projects", async (route) => {
        if (route.request().method() === "PATCH") {
          const { changes } = route.request().postDataJSON() as { changes: ProjectCatalogChange[] };
          for (const change of changes) {
            if (change.type === "merge") {
              for (const project of change.projects) if (!projects.has(project.projectRoot) && !removed.has(project.projectRoot)) projects.set(project.projectRoot, project);
            } else if (change.type === "remove") {
              projects.delete(change.projectRoot);
              removed.add(change.projectRoot);
            } else if (change.type === "rename") {
              if (projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
            } else {
              if (!projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
              removed.delete(change.projectRoot);
            }
          }
          catalog.revision++;
          catalog.projects = [...projects.values()];
        }
        await route.fulfill({ json: catalog });
      });
    }
    await run(page);
  },
});
