// Older nodes return JSON even when the browser requests incremental text.
// Never retry a POST when the connection drops: a model call may already exist.
export async function readSideAnswer(response: Response, onText: (text: string) => void): Promise<string> {
  if (!response.ok || !response.headers.get("content-type")?.includes("application/x-ndjson")) {
    const result = await response.json().catch(() => null);
    if (!response.ok || typeof result?.text !== "string" || !result.text.trim()) {
      throw new Error(result?.error || "Could not get an answer. Try again.");
    }
    return result.text;
  }
  const interrupted = "Answer interrupted. Your question is ready to retry.";
  if (!response.body) throw new Error(interrupted);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let partial = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { throw new Error(interrupted); }
        if (typeof event?.error === "string") throw new Error(event.error);
        if (typeof event?.text === "string" && event.text.trim()) return event.text;
        if (typeof event?.delta !== "string") throw new Error(interrupted);
        partial += event.delta;
        onText(partial);
      }
      if (done) throw new Error(interrupted);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
