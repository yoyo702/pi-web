import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { confirmAction, promptAction, setConfirmHandler, setDialogHost, setPromptHandler } = await jiti.import("./confirm-action.ts");

const refuseNative = () => { throw new Error("must not be called"); };

test("no registered dialog cancels confirmations and prompts without opening browser UI", async () => {
  globalThis.window = { confirm: refuseNative, prompt: refuseNative };
  assert.equal(await confirmAction("Merge?"), false);
  assert.equal(await promptAction("Name?", "old"), null);
});

test("separately loaded layout and workspace modules share the window's dialog host and lock", async () => {
  globalThis.window = { confirm: refuseNative, prompt: refuseNative };
  const load = () => createJiti(import.meta.url, { moduleCache: false }).import("./confirm-action.ts");
  const layout = await load(), workspace = await load();
  assert.notEqual(layout.confirmAction, workspace.confirmAction);
  const old = layout.setDialogHost({ confirm: async () => false, prompt: async () => null });
  let answer;
  const dispose = layout.setDialogHost({
    language: "es",
    confirm: () => new Promise(resolve => { answer = resolve; }),
    prompt: async (_, value, language) => language + " " + value,
  });
  old();
  const merge = workspace.confirmAction("Merge?");
  assert.ok(layout.openDialogClosed());
  assert.equal(await layout.confirmAction("Duplicate?"), false);
  answer(true);
  assert.equal(await merge, true);
  assert.equal(await workspace.promptAction("Name?", "test"), "es test");
  workspace.setConfirmHandler(async () => true);
  assert.equal(await layout.confirmAction("Hub?"), true);
  workspace.setConfirmHandler(null);
  const pending = workspace.confirmAction("Merge?");
  dispose();
  assert.equal(await pending, false);
  assert.equal(await workspace.confirmAction("Merge?"), false);
  assert.equal(await workspace.promptAction("Name?"), null);
});

test("structured confirmations render locally and send only their text to an embedding Hub", async () => {
  const question = { title: "Squash merge?", message: "Merge task into main?", confirmLabel: "Merge", body: {} };
  const shown = [];
  const dispose = setDialogHost({ language: "en", confirm: async (...args) => { shown.push(args); return true; } });
  try {
    assert.equal(await confirmAction(question), true);
    setConfirmHandler(async (...args) => { shown.push(args); return false; });
    assert.equal(await confirmAction(question), false);
    assert.deepEqual(shown, [[question.message, "en", question], [question.message, "en"]]);
  } finally {
    setConfirmHandler(null);
    dispose();
  }
});

test("a failing handler means cancel", async () => {
  globalThis.window = { confirm: () => { throw new Error("must not be called"); } };
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("x"), true);
  setConfirmHandler(async () => { throw new Error("gone"); });
  assert.equal(await confirmAction("x"), false);
  setConfirmHandler(null);
});

test("a second confirmation while a handler dialog is open is cancelled", async () => {
  let answer;
  setConfirmHandler(() => new Promise((resolve) => { answer = resolve; }));
  const first = confirmAction("a");
  assert.equal(await confirmAction("b"), false);
  answer(true);
  assert.equal(await first, true);
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("c"), true);
  setConfirmHandler(null);
});

test("a prompt handler gets the default text, and only text counts as an answer", async () => {
  globalThis.window = { prompt: refuseNative };
  const asked = [];
  setPromptHandler(async (...args) => { asked.push(args); return "new"; });
  assert.equal(await promptAction("Name?", "old"), "new");
  assert.deepEqual(asked, [["Name?", "old"]]);
  for (const [answer, expected] of [["", ""], [null, null], [undefined, null], [true, null], [{}, null]]) {
    setPromptHandler(async () => answer);
    assert.equal(await promptAction("x"), expected);
  }
  setPromptHandler(async () => { throw new Error("gone"); });
  assert.equal(await promptAction("x"), null);
  setPromptHandler(null);
});

test("only one handler dialog is open, whichever kind it is", async () => {
  let answerPrompt, answerConfirm;
  setPromptHandler(() => new Promise((resolve) => { answerPrompt = resolve; }));
  setConfirmHandler(() => new Promise((resolve) => { answerConfirm = resolve; }));
  const prompt = promptAction("a");
  assert.equal(await promptAction("b"), null);
  assert.equal(await confirmAction("c"), false);
  answerPrompt("text");
  assert.equal(await prompt, "text");
  const confirm = confirmAction("d");
  assert.equal(await promptAction("e"), null);
  answerConfirm(true);
  assert.equal(await confirm, true);
  setPromptHandler(null);
  setConfirmHandler(null);
});

test("replacing a handler cancels the dialog it left open and frees the next one", async () => {
  let answerLate;
  setConfirmHandler(() => new Promise((resolve) => { answerLate = resolve; }));
  const confirm = confirmAction("a");
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("b"), true);
  answerLate(true);
  assert.equal(await confirm, false);

  setPromptHandler(() => new Promise(() => {}));
  const prompt = promptAction("a");
  // The other kind's handler has nothing to do with it.
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("b"), false);
  setPromptHandler(null);
  assert.equal(await prompt, null);
  assert.equal(await confirmAction("c"), true);
  setConfirmHandler(null);
});

test("a Hub handler takes precedence over the app dialog", async () => {
  globalThis.window = { confirm: refuseNative, prompt: refuseNative };
  const asked = [];
  setDialogHost({ confirm: async (message) => { asked.push(message); return true; }, prompt: async (message, value) => { asked.push(message); return `${value}!`; } });
  assert.equal(await confirmAction("a?"), true);
  assert.equal(await promptAction("b", "c"), "c!");
  setConfirmHandler(async () => false);
  assert.equal(await confirmAction("d?"), false);
  setConfirmHandler(null);
  assert.deepEqual(asked, ["a?", "b"]);
  // A page that goes away answers no.
  setDialogHost({ confirm: () => new Promise(() => {}), prompt: async () => null });
  const open = confirmAction("e?");
  setDialogHost(null);
  assert.equal(await open, false);
});
