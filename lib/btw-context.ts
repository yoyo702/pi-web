export type SideTurn = { question: string; answer: string };
export const MAX_SIDE_TURNS = 6;
export const MAX_SIDE_CHARS = 48000;

// Keep complete pairs so an answer never loses the question it referred to.
export function recentSideTurns(turns: SideTurn[]) {
  let start = turns.length;
  let remaining = MAX_SIDE_CHARS;
  while (start > 0 && turns.length - start < MAX_SIDE_TURNS) {
    const { question, answer } = turns[start - 1];
    remaining -= question.length + answer.length;
    if (remaining < 0) break;
    start--;
  }
  return turns.slice(start);
}

export function parseSideTurns(raw: unknown): SideTurn[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SIDE_TURNS) return null;
  const turns: SideTurn[] = [];
  let remaining = MAX_SIDE_CHARS;
  for (const turn of raw) {
    const { question, answer } = turn ?? {};
    if (typeof question !== "string" || typeof answer !== "string" || !question.trim() || !answer.trim()) return null;
    remaining -= question.length + answer.length;
    if (remaining < 0 || question.length > 16000) return null;
    turns.push({ question, answer });
  }
  return turns;
}
