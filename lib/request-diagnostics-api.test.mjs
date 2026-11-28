import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("../app/api/sessions/[id]/request/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { createRequestDiagnostics } = await jiti.import("./request-diagnostics.ts");

test("read-only request details return the exact saved failure after disposal, without starting a runtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-request-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = "request-api-test";
  const path = join(dir, "session.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session", id, version: 3, cwd: dir }) + "\n");
  cacheSessionPath(id, path);
  const session = { sessionId: id, agent: {} };
  const capture = createRequestDiagnostics(session, dir);
  const message = { role: "assistant", timestamp: 123, provider: "test", model: "model", stopReason: "error", errorMessage: "blocked" };
  capture.install();
  await session.agent.onPayload({ system: "<script>inert text</script>", tools: [{ name: "read" }] }, { provider: "test", id: "model" });
  capture.observe({ type: "message_end", message });
  capture.dispose();
  const params = { params: Promise.resolve({ id }) };
  const url = "http://localhost/api/sessions/request-api-test/request?timestamp=123&provider=test&model=model";
  const response = await GET(new Request(url), params);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).diagnostic.payload.system, "<script>inert text</script>");
  assert.deepEqual(await (await GET(new Request(url.replace("timestamp=123", "timestamp=124")), params)).json(), { diagnostic: null });
  assert.deepEqual(await (await GET(new Request(url.replace("provider=test", "provider=other")), params)).json(), { diagnostic: null });
  for (const query of ["", "?timestamp=NaN&provider=test&model=model", "?timestamp=-1&provider=test&model=model", "?timestamp=1.2&provider=test&model=model", "?timestamp=123&model=model"]) {
    assert.equal((await GET(new Request("http://localhost/api/sessions/test/request" + query), params)).status, 400);
  }
});
