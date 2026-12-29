import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { commandQuery, matchCommands } = await createJiti(import.meta.url).import("./composer-commands.ts");
const commands = [
  { name: "compact", description: "Compress context", group: "Built-in" }, { name: "name", description: "Rename it", group: "Built-in" },
  { name: "superpowers:brainstorming", aliases: ["ideas"], description: "Explore an idea first", group: "Skills" }, { name: "commit", description: "Write a commit", group: "Skills" },
];
const names = (query) => matchCommands(commands, query).map((command) => command.name);

test("a command is being typed until something follows it", () => {
  assert.deepEqual(["/", "/Com", "/plugin:skill", "/name x", " /name", "text", "/name\n"].map(commandQuery), ["", "com", "plugin:skill", null, null, null, null]);
});

test("commands are found by name, alias, the part after a plugin, and their description, best first and in groups", () => {
  assert.deepEqual(names(""), ["compact", "name", "commit", "superpowers:brainstorming"]);
  assert.deepEqual(names("com"), ["compact", "commit"]);
  assert.deepEqual(names("commit"), ["commit"]);
  assert.deepEqual(names("brain"), ["superpowers:brainstorming"]); assert.deepEqual(names("ideas"), ["superpowers:brainstorming"]);
  assert.deepEqual(names("context"), ["compact"], "by its description");
  assert.deepEqual(names("e"), [], "one letter does not search everything");
  assert.deepEqual(matchCommands([{ name: "check", aliases: ["review"] }, { name: "review" }, { name: "security-review" }], "review").map(({ name }) => name), ["review", "check", "security-review"], "the one of that name first");
  // The group with the better match comes first.
  assert.deepEqual(names("rename"), ["name"]); assert.deepEqual(names("write"), ["commit"]);
});
