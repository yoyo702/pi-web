export interface QuestionOption {
  number: number;
  label: string;
  description: string;
}

/** The RPC questionnaire fallback encodes multi-select choices as numbered title lines. */
export function parseMultiSelectQuestion(title: string, placeholder?: string): { title: string; options: QuestionOption[] } | null {
  if (placeholder !== "1,3") return null;
  const lines = title.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((line) => /^1\.\s+/.test(line));
  if (first < 1) return null;
  const options: QuestionOption[] = [];
  let index = first;
  while (index < lines.length) {
    const match = /^(\d+)\.\s+(.+)$/.exec(lines[index]);
    if (!match) break;
    const number = Number(match[1]);
    if (number !== options.length + 1) return null;
    const separator = match[2].indexOf(" — ");
    options.push({
      number,
      label: separator < 0 ? match[2] : match[2].slice(0, separator),
      description: separator < 0 ? "" : match[2].slice(separator + 3),
    });
    index += 1;
  }
  if (options.length < 2 || lines.slice(index).some((line) => /^\d+\.\s+/.test(line))) return null;
  // Only replace the known fallback instructions. Unknown trailing text may
  // be a continuation of the last option and must remain visible in full.
  const footer = lines.slice(index).join("\n").trim();
  if (footer && !/^Enter (?:the numbers of all that apply, comma-separated[^\n]*|numbers)$/.test(footer)) return null;
  return { title: lines.slice(0, first).join("\n").trim(), options };
}

export function formatQuestionSelection(options: QuestionOption[], selected: ReadonlySet<number>): string {
  return options.filter((option) => selected.has(option.number)).map((option) => option.number).join(",");
}

/** Lost Unicode bytes cannot be recovered by changing the font or sorting options. */
export function invalidQuestionText(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const questions = (input as { questions?: unknown }).questions;
  if (!Array.isArray(questions)) return null;
  const invalid = (value: unknown) => typeof value === "string" && value.includes("\uFFFD");
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    if (!question || typeof question !== "object") continue;
    for (const field of ["header", "question"] as const) {
      if (invalid(question[field])) return `questions[${index}].${field}`;
    }
    if (!Array.isArray(question.options)) continue;
    for (let option = 0; option < question.options.length; option += 1) {
      const entry = question.options[option];
      if (!entry || typeof entry !== "object") continue;
      for (const field of ["label", "description"] as const) {
        if (invalid(entry[field])) return `questions[${index}].options[${option}].${field}`;
      }
    }
  }
  return null;
}
