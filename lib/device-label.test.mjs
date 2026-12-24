import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { deviceLabel, hubLabel, lastActiveLabel } = await jiti.import("./device-label.ts");

test("names a hub by its name", () => {
  assert.equal(hubLabel("Studio"), "Hub: Studio");
  assert.equal(hubLabel("  "), "Hub: unnamed");
  assert.equal(hubLabel(undefined), "Hub: unnamed");
});

test("names the browser and system of a user agent", () => {
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36"), "Chrome on macOS");
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1"), "Chrome on iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0"), "Edge on Windows");
  assert.equal(deviceLabel("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36"), "Chrome on Android");
  assert.equal(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"), "Firefox on Linux");
  assert.equal(deviceLabel("curl/8.7.1"), "Unknown device");
  assert.equal(deviceLabel(""), "Unknown device");
});

test("says how long ago a device was active", () => {
  const now = Date.UTC(2026, 8, 28, 12);
  assert.equal(lastActiveLabel(now - 30_000, now), "Active now");
  assert.equal(lastActiveLabel(now - 5 * 60_000, now), "Active 5 min ago");
  assert.equal(lastActiveLabel(now - 3 * 3_600_000, now), "Active 3 h ago");
  assert.equal(lastActiveLabel(now - 25 * 3_600_000, now), "Active 1 day ago");
  assert.equal(lastActiveLabel(now - 49 * 3_600_000, now), "Active 2 days ago");
});
