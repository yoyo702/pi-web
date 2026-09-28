import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { FAVORITE_GROUP_MAX, favoriteGroupNames, groupFavorites, normalizeFavoriteGroup } = await jiti.import("./favorite-groups.ts");

test("normalizes group names and treats blank ones as no group", () => {
  assert.equal(normalizeFavoriteGroup("  Work   stuff "), "Work stuff");
  assert.equal(normalizeFavoriteGroup("   "), undefined);
  assert.equal(normalizeFavoriteGroup(null), undefined);
  assert.equal(normalizeFavoriteGroup(42), undefined);
  assert.equal(normalizeFavoriteGroup("x".repeat(100)).length, FAVORITE_GROUP_MAX);
});

test("lists ungrouped favorites first, then groups by name, keeping the order inside each", () => {
  const items = [
    { id: "a", group: "work" },
    { id: "b" },
    { id: "c", group: "Home" },
    { id: "d", group: "work" },
    { id: "e" },
  ];
  assert.deepEqual(groupFavorites(items, (item) => item.group).map((section) => [section.group, section.items.map((item) => item.id)]), [
    [null, ["b", "e"]],
    ["Home", ["c"]],
    ["work", ["a", "d"]],
  ]);
  assert.deepEqual(groupFavorites([], (item) => item.group), []);
});

test("collects the group names of every favorite kind once", () => {
  assert.deepEqual(favoriteGroupNames([{ group: "b" }, {}], [{ group: "a" }, { group: "b" }], []), ["a", "b"]);
});
