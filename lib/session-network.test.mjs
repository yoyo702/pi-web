import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { captureRequests, readMetrics } from "./network-metrics.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readSessionList } = await jiti.import("./session-network.ts");
test("concurrent session list readers share one pending read, explicit refresh starts fresh", async t => {
  const responses = [];
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => responses.push(resolve)));
  const a = readSessionList();
  assert.equal(a,readSessionList());
  const b = readSessionList(true);
  assert.notEqual(a,b);
  await Promise.resolve();
  assert.equal(responses.length,2);
  responses[0](Response.json({sessions:[]}));
  await a;
  assert.equal(readSessionList(),b);
  responses[1](Response.json({sessions:[{id:"new"}]}));
  assert.equal((await b).sessions[0].id,"new");
  const next = readSessionList();
  await Promise.resolve();
  responses[2](new Response(null,{status:503}));
  await assert.rejects(next,/503/);
});

test("mobile archive snapshot matches each individual list without publishing archived session IDs", async () => {
  assert.ok(process.env.PI_WEB_ARCHIVE_FILE?.includes("pi-web-test-archive-"));
  const archive = await jiti.import("./pi-web-archive.ts");
  archive.setPiSessionArchived("hidden",true);
  archive.addFavoriteProject({path:"/test",cwd:"/test",label:"test"});
  assert.deepEqual(archive.archiveLists(),{
    "/api/favorites":{favorites:archive.favoriteConversations()},
    "/api/favorites/projects":{projects:archive.favoriteProjects()},
    "/api/favorites/files":{files:archive.favoriteFiles()},
    "/api/archive/projects":{projects:archive.archivedProjects()},
    "/api/session-groups":{groups:archive.sessionGroups()},
    "/api/project-groups":{groups:archive.projectGroups()},
  });
});

test("network phases separate connection wait from transfer without retaining URL values", () => {
  const origin = "https://example.invalid";
  captureRequests([{name:origin+"/api/project-groups?token=private",initiatorType:"fetch",startTime:100,
    requestStart:400,responseStart:600,responseEnd:1600,duration:1500,nextHopProtocol:"h2"}],origin);
  const [entry] = readMetrics().recent;
  assert.deepEqual([entry.beforeRequestMs,entry.firstByteMs,entry.downloadMs],[300,200,1000]);
  assert.equal(entry.kind,"project-groups");
  assert.doesNotMatch(JSON.stringify(entry),/private|token|example/);
});
