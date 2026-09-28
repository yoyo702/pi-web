import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { expandTemplateVariables, localDate, localTemplateValues, missingValuesMessage, recentFileIn, usedTemplateVariables } = await jiti.import("./task-template-variables.ts");

test("finds the known variables once each and leaves unknown ones alone", () => {
  assert.deepEqual(usedTemplateVariables("Review {{ branch }}", "Look at {{file}} on {{branch}} ({{ticket}})", null), ["branch", "file"]);
  assert.deepEqual(usedTemplateVariables("no variables"), []);
});

test("fills in values and reports variables without one", () => {
  assert.deepEqual(expandTemplateVariables("Fix {{file}} on {{branch}} in {{ project }} {{ticket}}", { file: "src/a.ts", branch: "main", project: "web" }), {
    text: "Fix src/a.ts on main in web {{ticket}}", missing: [],
  });
  assert.deepEqual(expandTemplateVariables("{{branch}} and {{branch}}, {{file}}", { branch: null, file: "" }), {
    text: "{{branch}} and {{branch}}, {{file}}", missing: ["branch", "file"],
  });
  // A value that looks like a variable is not expanded again.
  assert.equal(expandTemplateVariables("{{file}}", { file: "{{branch}}", branch: "main" }).text, "{{branch}}");
});

test("local values: folder name, path, newest file under the folder and the date", () => {
  const files = [
    { path: "/work/other/x.ts", projectRoot: "/work/other", openedAt: 3 },
    { path: "/work/web-app/src/b.ts", projectRoot: "/work/web", openedAt: 2 },
    { path: "/work/web/src/a.ts", projectRoot: "/work/web", openedAt: 1 },
  ];
  assert.equal(recentFileIn(files, "/work/web"), "src/a.ts");
  assert.equal(recentFileIn(files, "/work/web/"), "src/a.ts");
  assert.equal(recentFileIn(files, "/elsewhere"), null);
  assert.equal(localDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
  assert.deepEqual(localTemplateValues("/work/web", files, new Date(2026, 8, 28)), { project: "web", cwd: "/work/web", file: "src/a.ts", date: "2026-09-28" });
});

test("explains which values are missing in which project", () => {
  assert.equal(missingValuesMessage([], "/work/web"), null);
  assert.equal(missingValuesMessage(["branch", "file"], "/work/web"), "Cannot fill {{branch}}, {{file}} in web: not on a Git branch; no file opened in this project yet");
});
