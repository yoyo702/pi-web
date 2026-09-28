import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { explorerDropFolder } = await jiti.import("./explorer-drop.ts");

const cwd = "/repo";
const file = (path) => ({ path, isDir: false });
const folder = (path) => ({ path, isDir: true });

test("drops into a folder row, a file row's folder, or the workspace root", () => {
  assert.equal(explorerDropFolder(file("/repo/a.txt"), folder("/repo/src"), cwd), "src");
  assert.equal(explorerDropFolder(file("/repo/a.txt"), file("/repo/src/lib/b.ts"), cwd), "src/lib");
  assert.equal(explorerDropFolder(file("/repo/src/a.txt"), null, cwd), "");
  assert.equal(explorerDropFolder(file("/repo/src/a.txt"), file("/repo/b.txt"), "/repo/"), "");
  assert.equal(explorerDropFolder(folder("/repo/src/lib"), folder("/repo/docs"), cwd), "docs");
});

test("refuses drops that would do nothing or put a folder inside itself", () => {
  assert.equal(explorerDropFolder(file("/repo/src/a.txt"), folder("/repo/src"), cwd), null);
  assert.equal(explorerDropFolder(file("/repo/src/a.txt"), file("/repo/src/b.txt"), cwd), null);
  assert.equal(explorerDropFolder(file("/repo/a.txt"), null, cwd), null);
  assert.equal(explorerDropFolder(folder("/repo/src"), folder("/repo/src"), cwd), null);
  assert.equal(explorerDropFolder(folder("/repo/src"), folder("/repo/src/lib"), cwd), null);
  assert.equal(explorerDropFolder(folder("/repo/src"), file("/repo/src/lib/x.ts"), cwd), null);
  // A sibling whose name starts the same is not inside the folder.
  assert.equal(explorerDropFolder(folder("/repo/src"), folder("/repo/src-old"), cwd), "src-old");
  assert.equal(explorerDropFolder(file("/repo/a.txt"), folder("/elsewhere"), cwd), null);
});

test("compares Windows paths and drive roots like any folder", () => {
  assert.equal(explorerDropFolder(file("C:\\repo\\a.txt"), folder("C:\\repo\\src"), "C:\\repo"), "src");
  assert.equal(explorerDropFolder(file("C:/a.txt"), null, "C:/"), null);
  assert.equal(explorerDropFolder(file("C:/src/a.txt"), null, "C:/"), "");
  assert.equal(explorerDropFolder(file("/a.txt"), null, "/"), null);
  assert.equal(explorerDropFolder(file("/src/a.txt"), folder("/docs"), "/"), "docs");
});
