import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { sessionJson } from "./session-json.ts";

const history = { messages: ["远程会话".repeat(4096)] };
const request = value => new Request("http://localhost/", { headers: { "Accept-Encoding": value } });

test("large session responses round-trip gzip without altering history", async () => {
  for (const value of ["gzip, deflate, br", "br, GZIP;q=0.5"]) {
    const res = await sessionJson(request(value), history);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(res.headers.get("vary"), "Accept-Encoding");
    assert.deepEqual(JSON.parse(gunzipSync(await res.arrayBuffer()).toString()), history);
  }
});

test("small histories and clients declining gzip retain plain JSON", async () => {
  for (const [value, data] of [["gzip", { id: 1 }], ["br", history], ["gzip;q=0.0, br", history], ["", history]]) {
    const res = await sessionJson(request(value), data);
    assert.equal(res.headers.has("content-encoding"), false);
    assert.deepEqual(await res.json(), data);
  }
});
