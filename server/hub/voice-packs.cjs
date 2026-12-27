/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "../../assets/voice-packs");
const categories = { approval: "input.required", completed: "task.complete" };

async function regular(file, limit) {
  const stat = await fs.lstat(file);
  return stat.isFile() && stat.size > 0 && stat.size <= limit;
}

// Only the local manifest supplies paths. The client can request a digest, never a filename.
async function scan(directory = root, wanted) {
  const packs = [];
  const folders = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const folder of folders.filter(f => f.isDirectory() && /^[a-z0-9_-]+$/i.test(f.name)).slice(0, 40)) {
    const base = path.join(directory, folder.name);
    const file = path.join(base, "openpeon.json");
    try {
      if (!await regular(file, 256 * 1024)) continue;
      const manifest = JSON.parse(await fs.readFile(file, "utf8"));
      const pack = { id: folder.name, name: String(manifest.display_name || folder.name).slice(0, 100), clips: {} };
      for (const [kind, category] of Object.entries(categories)) {
        const list = manifest.categories?.[category]?.sounds;
        if (!Array.isArray(list)) continue;
        for (const sound of list.slice(0, 20)) {
          const id = sound?.sha256;
          if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || (wanted && wanted !== id)) continue;
          if (typeof sound.file !== "string" || !/^[^./\\:]+\/[^/\\:]+\.wav$/i.test(sound.file)) continue;
          const clip = path.join(base, sound.file);
          if (!(await fs.lstat(path.dirname(clip)).catch(() => null))?.isDirectory() ||
              !await regular(clip, 2_000_000).catch(() => false)) continue;
          if (wanted) {
            const data = await fs.readFile(clip);
            if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WAVE" &&
                createHash("sha256").update(data).digest("hex") === wanted) return data;
            continue;
          }
          (pack.clips[kind] ??= []).push({ id, label: String(sound.label || path.basename(clip)).slice(0, 128) });
        }
      }
      if (Object.keys(pack.clips).length) packs.push(pack);
    } catch { /* A broken local pack must not hide the others. */ }
  }
  return wanted ? null : packs;
}
module.exports = { scan };
