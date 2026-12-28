import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { confirmAction, promptAction, setConfirmHandler, setDialogHost, setPromptHandler } = await jiti.import("./confirm-action.ts");

const refuseNative = () => { throw new Error("must not be called"); };

test("uses the native dialog without a handler", async () => {
  globalThis.window = { confirm: (m) => m === "ok?" };
  assert.equal(await confirmAction("ok?"), true);
  assert.equal(await confirmAction("other"), false);
});

test("a handler replaces the native dialog, and its failure means cancel", async () => {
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

test("a prompt uses the native dialog without a handler, with its default text", async () => {
  const asked = [];
  globalThis.window = { prompt: (...args) => { asked.push(args); return "typed"; } };
  assert.equal(await promptAction("Name?"), "typed");
  assert.equal(await promptAction("Name?", "old"), "typed");
  assert.deepEqual(asked, [["Name?", ""], ["Name?", "old"]]);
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

test("the app's own dialog stands in for the native one, and a handler goes before it", async () => {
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
