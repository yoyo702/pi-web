import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const root = fileURLToPath(new URL("..", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { "@": root } });
const { readUiLocales } = await jiti.import("./ui-locales.ts");
const { formatMessage, matchLanguage } = await jiti.import("./ui-messages.ts");
const { botAccessLabels } = await jiti.import("./bot-access-labels.ts");

test("a new file is discoverable without a registry, missing or invalid messages fall back individually", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "language-packs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(Object.keys(await readUiLocales(dir)), ["en"]);
  await writeFile(join(dir, "es.json"), JSON.stringify({
    name: "Español", dialog: { cancel: "Cancelar" }, chat: { search: "", backToChat: "Volver" },
    access: { stopWork: "Detener", confirmStopWork: "¿Detener «{title}»?", retryWork: "{unknown}",
      tools: { bot_stop_work: { label: "Detener tareas" }, other: { label: "unknown" } } },
    tasks: { tabs: null }, review: 4,
  }));
  await writeFile(join(dir, "es-MX.json"), JSON.stringify({ name: "Español (México)" }));
  await writeFile(join(dir, "bad_name!.json"), '{"name":"bad"}');
  await writeFile(join(dir, "fr.json"), "{");
  await writeFile(join(dir, "auto.json"), '{"name":"bad"}');
  await writeFile(join(dir, "de.json"), '{}');
  const catalog = await readUiLocales(dir);
  assert.deepEqual(Object.keys(catalog).sort(), ["en", "es", "es-MX"]);
  const { es, en } = catalog;
  assert.equal(matchLanguage(catalog, ["es_mx"]), "es-MX");
  assert.equal(matchLanguage(catalog, ["fr-FR", "es-ES"]), "es");
  assert.equal(matchLanguage(catalog, ["constructor", "invalid!", "xx"]), "en");
  assert.equal(es.chat.search, en.chat.search);
  assert.equal(es.chat.backToChat, en.chat.backToChat);
  assert.equal(es.access.retryWork, en.access.retryWork);
  assert.equal(es.tasks.tabs.tasks, en.tasks.tabs.tasks);
  assert.deepEqual(es.review, en.review);
  assert.equal(es.dialog.cancel, "Cancelar");
  const labels = botAccessLabels(es.access);
  assert.equal(labels.stopWork, "Detener");
  assert.equal(labels.confirmStopWork("{title} $&"), "¿Detener «{title} $&»?");
  assert.equal(es.access.tools.other, undefined);
  assert.equal(labels.groups.flatMap(group => group.tools).find(([id]) => id === "bot_stop_work")[1], "Detener tareas");
  assert.equal(formatMessage("{second} / {first}", { first: "A", second: "{first}" }), "{first} / A");
});

test("built-in translations match all English keys and preserve template parameters", async () => {
  const directory = join(root, "server/locales");
  const catalog = await readUiLocales(directory);
  for (const code of ["zh", "ja"]) {
    const source = JSON.parse(await readFile(join(directory, code + ".json"), "utf8"));
    assert.deepEqual(catalog[code], source);
    assert.equal(matchLanguage(catalog, [code]), code);
  }
  assert.equal(matchLanguage(catalog, ["zh-Hans-CN"]), "zh");
});

test("relay controls use the language catalog for visible text and accessible labels", async()=>{
  const {default:ts}=await import("typescript");
  const file="components/hub/HubRelay.tsx";
  const source=ts.createSourceFile(file,await readFile(join(root,file),"utf8"),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const literals=[];
  function visit(node) {
    if (ts.isJsxText(node) && /\p{L}/u.test(node.text) && node.text.trim()!=="CNAME") literals.push(node.text.trim());
    if (ts.isJsxAttribute(node) && ["title","aria-label","placeholder"].includes(node.name.getText()) &&
        node.initializer && ts.isStringLiteral(node.initializer) && !node.initializer.text.includes("example.com"))
      literals.push(node.initializer.text);
    ts.forEachChild(node,visit);
  }
  visit(source);
  assert.deepEqual(literals,[]);
});
