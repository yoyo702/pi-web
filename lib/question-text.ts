export interface QuestionText { title: string; detail: string; action: string; danger: boolean }

/** What the button says for the verb of a question; the second value marks what cannot simply be undone. */
const ACTIONS: [verb: string, danger?: true][] = [
  ["Force delete", true], ["Permanently delete", true], ["Delete", true], ["Discard", true], ["Remove", true], ["Drop", true], ["Clear", true],
  ["Sign out"], ["Switch"], ["Merge"], ["Revert"], ["Restart"], ["Repair"], ["Send"], ["Apply"], ["Pop"], ["Pull"], ["Push"], ["Publish"], ["Start"], ["Run"], ["Close"], ["Stop"], ["Continue"], ["Save"], ["Rename"],
];
const LABELS: Record<string, string> = { "Permanently delete": "Delete" };
/** A question that says little without what stands before it. */
const SHORT = 24;

/** Sentences, split where the next one begins, so that `v1.2` and `a.ts` stay whole. No lookbehind: older Safari cannot read it. */
function sentences(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const match of text.matchAll(/[.!?]["”]?(\s+)(?=["“]?[A-Z一-鿿])/g)) {
    const end = match.index + match[0].length - match[1].length;
    parts.push(text.slice(from, end));
    from = match.index + match[0].length;
  }
  return [...parts, text.slice(from)].map((part) => part.trim()).filter(Boolean);
}

/** Title, explanation and button of a dialog, from the one text that confirmAction() takes. */
export function questionText(message: string): QuestionText {
  const [head, ...lines] = message.trim().split("\n"), parts = sentences(head);
  const at = parts.findIndex((part) => /\?["”]?$/.test(part)), question = parts[at];
  const below = lines.join("\n").trim();
  if (!question) return { title: parts[0] ?? "", detail: [parts.slice(1).join(" "), below].filter(Boolean).join("\n"), action: "OK", danger: false };
  // "name — Delete it?" of the Hub names the machine first.
  const asked = question.replace(/^.{1,80}? — /, "").toLowerCase();
  const [verb, danger] = ACTIONS.find(([word]) => asked.startsWith(word.toLowerCase())) ?? ACTIONS.find(([word]) => new RegExp(`\\b${word}\\b`, "i").test(asked)) ?? ["OK"];
  const first = at > 0 && question.length < SHORT ? 0 : at;
  return { title: parts[first], detail: [parts.filter((_, index) => index !== first).join(" "), below].filter(Boolean).join("\n"), action: LABELS[verb] ?? verb, danger: !!danger };
}
