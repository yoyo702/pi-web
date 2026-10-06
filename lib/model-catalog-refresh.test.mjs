import assert from "node:assert/strict";
import test from "node:test";

import { refreshModelCatalogIfDue, requestModelCatalogRefresh } from "./model-catalog-refresh.ts";

test("shares one catalog refresh and skips network calls until due", async () => {
  globalThis.__piModelCatalogRefreshState = undefined;
  let complete;
  let calls = 0;
  const refresh = () => {
    calls += 1;
    return new Promise((resolve) => { complete = resolve; });
  };

  const first = refreshModelCatalogIfDue(refresh);
  const second = refreshModelCatalogIfDue(refresh);
  await Promise.resolve();
  assert.equal(calls, 1);
  complete(true);
  await Promise.all([first, second]);
  await refreshModelCatalogIfDue(refresh);
  assert.equal(calls, 1);

  requestModelCatalogRefresh();
  const afterCredentialChange = refreshModelCatalogIfDue(async () => {
    calls += 1;
    return true;
  });
  await afterCredentialChange;
  assert.equal(calls, 2);
});

test("failed refreshes are retried when the retry interval expires", async () => {
  globalThis.__piModelCatalogRefreshState = undefined;
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return true;
    };
    await refreshModelCatalogIfDue(refresh);
    await refreshModelCatalogIfDue(refresh);
    assert.equal(calls, 1);
    now += 5 * 60_000;
    await refreshModelCatalogIfDue(refresh);
    assert.equal(calls, 2);
  } finally {
    Date.now = originalNow;
  }
});
