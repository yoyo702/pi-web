import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { createDiscardQuestion } = await jiti.import("./discard-question.ts");
const { confirmAction, setConfirmHandler } = await jiti.import("./confirm-action.ts");

/** `page.next()` is a new switch; `page.asked` holds the open and answered dialogs. */
function openPage(t, { files = 1 } = {}) {
  const page = { files, switches: 0, asked: [] };
  setConfirmHandler((message) => new Promise((answer) => page.asked.push({ message, answer })));
  t.after(() => setConfirmHandler(null));
  page.question = createDiscardQuestion({ unsaved: () => page.files, latest: () => page.switches });
  page.next = () => { page.switches += 1; return page.switches; };
  return page;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test("asks once per switch and never clears anything itself", async (t) => {
  const page = openPage(t, { files: 2 });
  const first = page.question(page.next());
  await settled();
  assert.deepEqual(page.asked.map(({ message }) => message), ["Discard unsaved changes to 2 open files?"]);
  page.asked[0].answer(false);
  assert.equal(await first, false);
  // The next try is a new question.
  const second = page.question(page.next());
  await settled();
  assert.equal(page.asked.length, 2);
  page.asked[1].answer(true);
  assert.equal(await second, true);
  assert.equal(page.files, 2);
  page.files = 0;
  assert.equal(await page.question(page.next()), true);
  assert.equal(page.asked.length, 2);
});

test("switches requested while the question is open share it and its answer", async (t) => {
  for (const ok of [true, false]) {
    const page = openPage(t);
    const first = page.question(page.next());
    await settled();
    const second = page.question(page.next());
    await settled();
    assert.equal(page.asked.length, 1);
    page.asked[0].answer(ok);
    assert.deepEqual(await Promise.all([first, second]), [ok, ok]);
  }
});

test("an answer also counts for a switch that is still on its way to the question", async (t) => {
  const page = openPage(t);
  const first = page.question(page.next());
  await settled();
  const later = page.next();
  page.asked[0].answer(true);
  assert.equal(await first, true);
  assert.equal(await page.question(later), true);
  assert.equal(page.asked.length, 1);
});

test("waits for another dialog instead of taking it for a no", async (t) => {
  const page = openPage(t);
  const other = confirmAction("Discard unsaved changes to a.txt?");
  const answer = page.question(page.next());
  await settled();
  assert.equal(page.asked.length, 1);
  page.asked[0].answer(false);
  assert.equal(await other, false);
  await settled();
  assert.equal(page.asked.length, 2);
  page.asked[1].answer(true);
  assert.equal(await answer, true);
});

test("asks nothing after waiting when the files are gone or a newer switch does not need it", async (t) => {
  const page = openPage(t);
  let other = confirmAction("Discard unsaved changes to a.txt?");
  // What the other answer permits happens before anything is counted.
  void other.then(async () => { await null; await null; page.files = 0; });
  let answer = page.question(page.next());
  page.asked[0].answer(true);
  assert.equal(await answer, true);

  page.files = 1;
  other = confirmAction("Something else?");
  answer = page.question(page.next());
  page.next();
  page.asked[1].answer(true);
  assert.equal(await answer, false);
  assert.equal(page.asked.length, 2);
});

test("unsaved files cannot be discarded while the app dialog is unavailable", async () => {
  let asked = 0;
  globalThis.window = { confirm: () => { asked += 1; return true; } };
  const question = createDiscardQuestion({ unsaved: () => 1, latest: () => 1 });
  const answer = question(1);
  assert.equal(await answer, false);
  assert.equal(asked, 0);
});
