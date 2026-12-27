/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * The hub's own data: its machines and the bottom bar all browsers share, in
 * `<dir>/hub.json` (directory 0700, file 0600, write-then-rename). One hub
 * process owns the file. A second one by mistake cannot make it lose machines:
 * nothing is saved over a file that is not as this process last read or wrote it.
 *
 * A machine's port is handed out once and never reused: browsers keep drafts
 * per port, so a reused one would show one machine's drafts on another. The
 * next port is therefore saved, not derived from the machines left.
 *
 * A file that is damaged or unreadable is an error, never an empty store, and
 * is never written over. A failed write leaves memory as it was.
 * `grantId` and `secret` give full control of a machine; they only appear in
 * snapshots, never in error messages or logs.
 */
const catalog = require("./catalog.cjs");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const FIRST_MACHINE_PORT = 30151;
const MAX_PORT = 65535;
const MAX_MACHINES = 32;
// Same as lib/bottom-bar.ts, which a CJS file cannot import (a test keeps them equal).
const BOTTOM_BAR_MAX = 36;
const MAX_NAME_LENGTH = 60;
const MAX_LABEL_LENGTH = 200;
const MAX_PATH_LENGTH = 4096;
const MAX_CREDENTIAL_LENGTH = 512;
const MAX_FINGERPRINT_LENGTH = 200;
const MACHINE_FIELDS = ["name", "address", "grantId", "secret", "fingerprint", "plainHttpAccepted"];

/** `code`: hub_data_damaged, hub_data_unavailable, invalid_machine, invalid_address, machine_exists, machine_not_found, machine_limit, invalid_bar_entry, invalid_position, bar_full. */
class HubStoreError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const barKey = (machineId, projectRoot) => JSON.stringify([machineId, projectRoot]);
const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

/** One short line of visible text, cut to `max` characters. */
function cleanLine(value, max) {
  const text = typeof value === "string" ? value.replace(/[\p{C}\p{Z}]+/gu, " ").trim() : "";
  return Array.from(text).slice(0, max).join("").trim();
}

/** The origin of an http(s) address: case, default port and trailing slash do not make a different machine. */
function normalizeAddress(value) {
  let url;
  try { url = new URL(typeof value === "string" ? value.trim() : ""); } catch { url = null; }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) {
    throw new HubStoreError("invalid_address", "The address must be an http or https origin such as https://host:30141.");
  }
  return url.origin;
}

function isMachine(value) {
  return value && typeof value === "object" && isText(value.id, 100) && isText(value.name, MAX_NAME_LENGTH * 4)
    && typeof value.address === "string" && Number.isInteger(value.port) && value.port >= FIRST_MACHINE_PORT && value.port <= MAX_PORT
    && isText(value.grantId, MAX_CREDENTIAL_LENGTH) && isText(value.secret, MAX_CREDENTIAL_LENGTH)
    && (value.fingerprint === null || isText(value.fingerprint, MAX_FINGERPRINT_LENGTH))
    && typeof value.plainHttpAccepted === "boolean";
}

function isBarEntry(value) {
  return value && typeof value === "object" && isText(value.machineId, 100) && isText(value.projectRoot, MAX_PATH_LENGTH)
    && isText(value.cwd, MAX_PATH_LENGTH) && typeof value.label === "string" && value.label.length <= MAX_LABEL_LENGTH * 4
    && value.key === barKey(value.machineId, value.projectRoot);
}

const copyMachine = (m) => ({ id: m.id, name: m.name, address: m.address, port: m.port, grantId: m.grantId, secret: m.secret, fingerprint: m.fingerprint, plainHttpAccepted: m.plainHttpAccepted });
const copyEntry = (e) => ({ key: e.key, machineId: e.machineId, projectRoot: e.projectRoot, cwd: e.cwd, label: e.label });

function validState(stored) {
  if (!stored || typeof stored !== "object" || !Array.isArray(stored.machines) || !Array.isArray(stored.bar)) return false;
  if (!Number.isInteger(stored.nextPort) || stored.nextPort < FIRST_MACHINE_PORT || stored.nextPort > MAX_PORT + 1) return false;
  if (!stored.machines.every(isMachine) || !stored.bar.every(isBarEntry)) return false;
  const ids = new Set(stored.machines.map((m) => m.id));
  if (stored.catalog !== undefined && !catalog.valid(stored.catalog, ids)) return false;
  const addresses = new Set(stored.machines.map((m) => m.address));
  const ports = new Set(stored.machines.map((m) => m.port));
  if (ids.size !== stored.machines.length || addresses.size !== stored.machines.length || ports.size !== stored.machines.length) return false;
  if (stored.machines.some((m) => m.port >= stored.nextPort)) return false;
  const keys = new Set(stored.bar.map((e) => e.key));
  return keys.size === stored.bar.length && stored.bar.length <= BOTTOM_BAR_MAX && stored.bar.every((e) => ids.has(e.machineId));
}

/** The file's text, null when there is none. */
function readText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new HubStoreError("hub_data_unavailable", `The hub data file ${file} cannot be read (${error?.code || "error"}).`);
  }
}

function parseState(file, content) {
  if (content === null) return { nextPort: FIRST_MACHINE_PORT, machines: [], bar: [] };
  let stored = null;
  // Not the parser's message, which quotes the file.
  try { stored = JSON.parse(content); } catch { /* damaged */ }
  if (!validState(stored)) {
    throw new HubStoreError("hub_data_damaged", `The hub data file ${file} is damaged. It was left as it is; fix or move it, then start the hub again.`);
  }
  return { nextPort: stored.nextPort, machines: stored.machines.map(copyMachine), bar: stored.bar.map(copyEntry), catalog: stored.catalog };
}

function writeFile(dir, file, content) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // `mode` only applies to a new file, so drop a temp file left by a crash.
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw new HubStoreError("hub_data_unavailable", `The hub data file ${file} cannot be saved (${error?.code || "error"}).`);
  }
}

/** `list` with `id` next to `targetId`; the same list when either is unknown. */
function moved(list, id, targetId, position, idOf) {
  if (id === targetId) return list;
  const source = list.find((item) => idOf(item) === id);
  if (!source || !list.some((item) => idOf(item) === targetId)) return list;
  const rest = list.filter((item) => item !== source);
  const index = rest.findIndex((item) => idOf(item) === targetId) + (position === "after" ? 1 : 0);
  return [...rest.slice(0, index), source, ...rest.slice(index)];
}

function checkPosition(position) {
  if (position !== "before" && position !== "after") throw new HubStoreError("invalid_position", "The position must be before or after.");
}

/** Throws `HubStoreError` `hub_data_damaged` / `hub_data_unavailable` for a file it cannot use. */
function openStore(dir) {
  const file = path.join(dir, "hub.json");
  const preferences = require("./drafts.cjs").createDrafts(path.join(dir,"preferences"), { readText, writeFile, HubStoreError });
  const drafts = require("./drafts.cjs").createDrafts(dir, { readText, writeFile, HubStoreError });
  // Reuse atomic, revision-checked private storage with an independent quota.
  const reviews = require("./drafts.cjs").createDrafts(path.join(dir, "reviews"), { readText, writeFile, HubStoreError });
  const reading = require("./drafts.cjs").createDrafts(path.join(dir, "reading"), { readText, writeFile, HubStoreError }, { readingLimit: 4096 });
  /** The file as this process knows it. */
  let saved = readText(file);
  let state = parseState(file, saved);
  const listeners = new Set();

  function notify() {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* a listener must not break the store or the others */ }
    }
  }

  /** Runs `change` on a copy; saves and notifies only when it changed something. A failed save keeps `state`. */
  function mutate(change) {
    const draft = { nextPort: state.nextPort, machines: state.machines.map(copyMachine), bar: state.bar.map(copyEntry), catalog: structuredClone(state.catalog) };
    const result = change(draft);
    if (JSON.stringify(draft) === JSON.stringify(state)) return result;
    if (readText(file) !== saved) {
      throw new HubStoreError("hub_data_unavailable", `The hub data file ${file} was changed by another program, such as a second hub with the same folder. Nothing was saved. Run only one hub per folder, then restart this one.`);
    }
    const content = JSON.stringify(draft);
    writeFile(dir, file, content);
    saved = content;
    state = draft;
    notify();
    return result;
  }

  const find = (draft, id) => draft.machines.find((m) => m.id === id);
  const missing = (message = "That machine is not in the hub.") => new HubStoreError("machine_not_found", message);

  /** Refuses an address machine `id` cannot have; without an `id`, one no new machine can, with `adding` others on their way. */
  function checkAddress(draft, address, { id = null, adding = 0 } = {}) {
    if (draft.machines.some((m) => m.id !== id && m.address === address)) throw new HubStoreError("machine_exists", "That machine is already in the hub.");
    if (id !== null) return;
    if (draft.machines.length + adding >= MAX_MACHINES) throw new HubStoreError("machine_limit", `The hub holds at most ${MAX_MACHINES} machines.`);
    if (draft.nextPort + adding > MAX_PORT) throw new HubStoreError("machine_limit", "The hub has no machine ports left.");
  }

  /** Validated machine fields; a patch only checks the ones it carries. */
  function checkFields(fields, partial) {
    const out = {};
    if ("name" in fields || !partial) {
      const name = cleanLine(fields.name, MAX_NAME_LENGTH);
      if (!name) throw new HubStoreError("invalid_machine", "The machine needs a name.");
      out.name = name;
    }
    if ("address" in fields || !partial) out.address = normalizeAddress(fields.address);
    for (const key of ["grantId", "secret"]) {
      if (key in fields || !partial) {
        if (!isText(fields[key], MAX_CREDENTIAL_LENGTH)) throw new HubStoreError("invalid_machine", `The machine needs a valid ${key}.`);
        out[key] = fields[key];
      }
    }
    if ("fingerprint" in fields || !partial) {
      const value = fields.fingerprint ?? null;
      if (value !== null && !isText(value, MAX_FINGERPRINT_LENGTH)) throw new HubStoreError("invalid_machine", "The fingerprint must be text or null.");
      out.fingerprint = value;
    }
    if ("plainHttpAccepted" in fields || !partial) {
      if (typeof fields.plainHttpAccepted !== "boolean") throw new HubStoreError("invalid_machine", "plainHttpAccepted must be true or false.");
      out.plainHttpAccepted = fields.plainHttpAccepted;
    }
    return out;
  }

  function checkEntry(draft, entry) {
    if (!entry || typeof entry !== "object" || !isText(entry.projectRoot, MAX_PATH_LENGTH) || !isText(entry.cwd, MAX_PATH_LENGTH) || typeof entry.machineId !== "string") {
      throw new HubStoreError("invalid_bar_entry", "A bottom bar entry needs a machine, a project root and a folder.");
    }
    if (!find(draft, entry.machineId)) throw missing();
    return { key: barKey(entry.machineId, entry.projectRoot), machineId: entry.machineId, projectRoot: entry.projectRoot, cwd: entry.cwd, label: cleanLine(entry.label, MAX_LABEL_LENGTH) || entry.projectRoot };
  }

  function editCatalog(edit) {
    return mutate(draft => {
      const data = draft.catalog ??= catalog.empty();
      edit(data,draft);
      if (!catalog.valid(data,new Set(draft.machines.map(m => m.id)))) throw new HubStoreError("invalid_catalog", "Invalid project catalog.");
      if (JSON.stringify(data) !== JSON.stringify(state.catalog)) data.revision++;
      return structuredClone(data);
    });
  }

  return {
    /** Throws what `addMachine`, or `updateMachine` for machine `id`, would refuse this normalized address with. `adding`: how many machines are being added already. */
    checkAddress(address, options) { checkAddress(state, address, options); },

    snapshot() { return { machines: state.machines.map(copyMachine), bar: state.bar.map(copyEntry) }; },

    forgetConversation(machine, kind, id) {
      const key = kind === "pi" ? id : kind + ":" + id;
      for (const [bucket, name] of [[drafts,key], [drafts,"side:"+key], [reviews,"review-v1:"+key], [reading,kind+":"+id]]) {
        const current = bucket.draft(machine, name);
        if (current.value) bucket.draft(machine, name, current.revision, "");
      }
    },
    quickReplies(base, items) {
      if (items !== undefined && (typeof base !== "string" || base.length > 64 ||
        !Array.isArray(items) || items.length > 20 ||
        !items.every(item => typeof item === "string" && !!item.trim() && item.trim() === item && item.length <= 400) ||
        new Set(items).size !== items.length)) {
        throw new HubStoreError("invalid_replies", "Use up to 20 different replies of 400 characters each.");
      }
      const { revision, value, conflict } = preferences.draft("hub","quick-replies",base,
        items === undefined ? undefined : JSON.stringify(items));
      return {revision, items: value ? JSON.parse(value) : null, conflict: !!conflict};
    },
    review: reviews.draft,
    reading: reading.draft,
    draft: drafts.draft,
    draftStats: drafts.stats,

    catalog() { return structuredClone(state.catalog ?? catalog.empty()); },
    syncProjects(id, projects, groups, favorites) {
      return editCatalog((data,draft) => {
        if (!find(draft,id)) throw missing();
        if (projects) catalog.sync(data,id,projects);
        catalog.migrate(data,id,groups,favorites);
      });
    },
    changeCatalog(body) {
      return editCatalog(data => {
        const editing = (body.action === "save" || body.action === "delete") && body.id !== undefined;
        if (body.base !== data.revision || (editing && !data.groups.some(g => g.id === body.id && g.revision === body.revision))) throw new HubStoreError("catalog_conflict", "Projects changed on another device. Check the latest list and retry.");
        catalog.change(data,body,() => new HubStoreError("invalid_catalog", "Invalid project or group change."));
      });
    },

    addMachine(input) {
      return mutate((draft) => {
        const fields = checkFields(input && typeof input === "object" ? input : {}, false);
        checkAddress(draft, fields.address);
        // copyMachine fixes the key order, which the unchanged-state comparison in `mutate` relies on.
        const machine = copyMachine({ id: crypto.randomUUID(), port: draft.nextPort, ...fields });
        draft.nextPort += 1;
        draft.machines.push(machine);
        return copyMachine(machine);
      });
    },

    updateMachine(id, patch) {
      return mutate((draft) => {
        const machine = find(draft, id);
        if (!machine) throw missing();
        if (!patch || typeof patch !== "object" || Object.keys(patch).some((key) => !MACHINE_FIELDS.includes(key))) {
          throw new HubStoreError("invalid_machine", "Only name, address, grantId, secret, fingerprint and plainHttpAccepted can change.");
        }
        const fields = checkFields(patch, true);
        if (fields.address) checkAddress(draft, fields.address, { id });
        Object.assign(machine, fields);
        return copyMachine(machine);
      });
    },

    /** Also removes the machine's bottom bar entries, in the same write. Its port is not handed out again. */
    removeMachine(id) {
      const removed = mutate((draft) => {
        if (!find(draft, id)) return false;
        draft.machines = draft.machines.filter((m) => m.id !== id);
        draft.bar = draft.bar.filter((e) => e.machineId !== id);
        if (draft.catalog) catalog.remove(draft.catalog,id);
        return true;
      });
      if (removed) { drafts.remove(id); reading.remove(id); reviews.remove(id); }
      return removed;
    },

    moveMachine(id, targetId, position) {
      checkPosition(position);
      mutate((draft) => { draft.machines = moved(draft.machines, id, targetId, position, (m) => m.id); });
    },

    /** An entry already there is returned unchanged. */
    addBar(input) {
      return mutate((draft) => {
        const entry = checkEntry(draft, input);
        const existing = draft.bar.find((e) => e.key === entry.key);
        if (existing) return copyEntry(existing);
        if (draft.bar.length >= BOTTOM_BAR_MAX) throw new HubStoreError("bar_full", `The bottom bar holds at most ${BOTTOM_BAR_MAX} projects.`);
        draft.bar.push(entry);
        return copyEntry(entry);
      });
    },

    removeBar(key) {
      return mutate((draft) => {
        const before = draft.bar.length;
        draft.bar = draft.bar.filter((e) => e.key !== key);
        return draft.bar.length !== before;
      });
    },

    moveBar(key, targetKey, position) {
      checkPosition(position);
      mutate((draft) => { draft.bar = moved(draft.bar, key, targetKey, position, (e) => e.key); });
    },

    /** Changes the folder an entry opens, such as another worktree of its project: `{cwd}`. */
    updateBar(key, patch) {
      return mutate((draft) => {
        const entry = draft.bar.find((e) => e.key === key);
        if (!entry) throw missing("That project is not in the bottom bar.");
        if (!patch || typeof patch !== "object" || Object.keys(patch).some((name) => name !== "cwd") || !isText(patch.cwd, MAX_PATH_LENGTH)) {
          throw new HubStoreError("invalid_bar_entry", "Only the folder of a bottom bar entry can change, to a valid path.");
        }
        entry.cwd = patch.cwd;
        return copyEntry(entry);
      });
    },

    /** Refreshes the labels of this machine's entries from its current projects `[{projectRoot, label}]`; other machines' entries are never touched.
     * Folders stay: a machine reports the project root, while an entry may open one of its worktrees. */
    syncBar(machineId, projects) {
      if (!Array.isArray(projects)) return;
      mutate((draft) => {
        for (const project of projects) {
          if (!project || typeof project !== "object" || !isText(project.projectRoot, MAX_PATH_LENGTH)) continue;
          const entry = draft.bar.find((e) => e.key === barKey(machineId, project.projectRoot));
          if (!entry) continue;
          entry.label = cleanLine(project.label, MAX_LABEL_LENGTH) || entry.projectRoot;
        }
      });
    },

    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

module.exports = { openStore, HubStoreError, BOTTOM_BAR_MAX, FIRST_MACHINE_PORT, normalizeAddress, cleanLine };
