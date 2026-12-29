/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Magic Context 0.41.4 has already counted the image by dimensions when
// finalizeParts requests its hash. memoizedContent would also run BPE on the
// entire base64 string and evict the text cache. Only change that hash lookup.
function optimize(source) {
  const original = "function partHash(kind, content) {\n  return memoizedContent(kind, content).hash;\n}";
  if (
    !source.includes(original) ||
    !source.includes("hash: fnv1a32(key),") ||
    !source.includes("const key = `${kind}\\x00${content}`;")
  )
    return source;
  return source.replace(
    original,
    `function partHash(kind, content) {
  if (typeof content === "string" && content.startsWith("data:image/"))
    return fnv1a32(kind + "\\x00" + content);
  return memoizedContent(kind, content).hash;
}`,
  );
}

function install() {
  const { registerHooks } = require("node:module");
  if (!registerHooks) return;
  return registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (
        url.startsWith("file:") &&
        url.split("?")[0].endsWith("/@cortexkit/pi-magic-context/dist/index.js") &&
        result.source
      ) {
        const source = result.source.toString();
        const updated = optimize(source);
        if (updated !== source) return { ...result, source: updated };
      }
      return result;
    },
  });
}
module.exports = { install, optimize };
