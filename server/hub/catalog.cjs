/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { randomUUID } = require("node:crypto");

// A path is meaningful only on its owner. Node summaries supply availability,
// never the ordering or membership of a Hub group.
const keyOf = (id, root) => JSON.stringify([id, root]);
const text = (s, limit) => typeof s === "string" && s.length > 0 && s.length <= limit;
const empty = () => ({ revision: 0, projects: [], groups: [], imported: [], starred: [] });

function valid(c, ids) {
  if (!c || !Number.isSafeInteger(c.revision) || ![c.projects, c.groups, c.imported, c.starred].every(Array.isArray)) return false;
  if (![...c.imported, ...c.starred].every(id => ids.has(id))) return false;
  const keys = new Set();
  for (const p of c.projects) {
    if (!p || !ids.has(p.machineId) || !text(p.projectRoot,4096) || !text(p.cwd,4096) || !text(p.label,800) ||
        p.key !== keyOf(p.machineId,p.projectRoot) || keys.has(p.key) || typeof p.favorite !== "boolean" ||
        typeof p.closed !== "boolean" || typeof p.hidden !== "boolean") return false;
    keys.add(p.key);
  }
  const groups = new Set();
  for (const g of c.groups) {
    if (!g || !text(g.id,150) || groups.has(g.id) || !text(g.name,60) || !Number.isSafeInteger(g.revision) ||
        !Array.isArray(g.projectRoots) || !g.projectRoots.every(k => keys.delete(k))) return false;
    groups.add(g.id);
  }
  return true;
}

function sync(c, id, projects) {
  const incoming = new Map(projects.map(p => [p.projectRoot,p]));
  for (const p of c.projects) {
    if (p.machineId !== id) continue;
    const match = incoming.get(p.projectRoot);
    p.closed = !match;
    if (match) {
      p.cwd = match.cwd;
      p.label = match.label;
      incoming.delete(p.projectRoot);
    }
  }
  for (const {projectRoot, cwd, label} of incoming.values()) {
    c.projects.push({ key: keyOf(id, projectRoot), machineId: id, projectRoot, cwd, label, favorite: false, hidden: false, closed: false });
  }
}

// Keep references to closed projects. They may not appear in a heartbeat
// until the user explicitly opens them again.
function migrate(c, id, groups, favorites) {
  const known = new Set(c.projects.map(p => p.key));
  const remember = (root, meta) => {
    if (!text(root, 4096)) throw new Error("Invalid project path");
    const key = keyOf(id, root);
    if (known.has(key)) return;
    known.add(key);
    const label = text(meta?.label, 200) ? meta.label : (root.split(/[\\/]/).filter(Boolean).pop() || root).slice(0, 200);
    c.projects.push({ key, machineId: id, projectRoot: root, cwd: text(meta?.cwd, 4096) ? meta.cwd : root,
      label, closed: true, favorite: false, hidden: false });
  };
  if (Array.isArray(favorites) && !c.starred.includes(id)) {
    for (const item of favorites) remember(item?.path, item);
  }
  if (Array.isArray(groups) && !c.imported.includes(id)) {
    for (const group of groups) {
      if (!text(group?.name, 60) || !Array.isArray(group.projectRoots)) throw new Error("Invalid group");
      for (const root of group.projectRoots) remember(root);
    }
    const available = new Set(c.projects.filter(p => p.machineId === id).map(p => p.key));
    for (const g of c.groups) for (const k of g.projectRoots) available.delete(k);
    for (const g of [...groups]
      .sort((a,b) => (a.order ?? Infinity)-(b.order ?? Infinity) || a.name.localeCompare(b.name))) {
      const projectRoots = g.projectRoots.map(root => keyOf(id,root)).filter(key => available.delete(key));
      c.groups.push({ id: randomUUID(), name: g.name, projectRoots, revision: 1 });
    }
    c.imported.push(id);
  }
  if (Array.isArray(favorites) && !c.starred.includes(id)) {
    const paths = new Set(favorites.map(p => p?.path));
    for (const p of c.projects) if (p.machineId === id && paths.has(p.projectRoot)) p.favorite = true;
    c.starred.push(id);
  }
}

function remove(c,id) {
  c.projects = c.projects.filter(p => p.machineId !== id);
  const keep = new Set(c.projects.map(p => p.key));
  for (const g of c.groups) {
    const roots = g.projectRoots.filter(k => keep.has(k));
    if (roots.length !== g.projectRoots.length) g.revision++;
    g.projectRoots = roots;
  }
  c.imported = c.imported.filter(m => m !== id);
  c.starred = c.starred.filter(m => m !== id);
  c.revision++;
}

function change(c, body, invalid) {
  const { action, id, projectRoot, groupId, sourceId, targetId, position } = body;
  const entries = new Map(c.projects.map(p => [p.key,p]));
  const group = c.groups.find(g => g.id === id);
  const assign = (keys,target) => {
    const moved = new Set(keys);
    for (const g of c.groups) {
      const next = g.projectRoots.filter(k => !moved.has(k));
      if (next.length !== g.projectRoots.length) { g.projectRoots = next; g.revision++; }
    }
    if (target) { target.projectRoots.push(...keys); target.revision++; }
  };
  if (action === "save") {
    const { name, projectRoots } = body;
    if ((id !== undefined && !group) || !text(name,60) || !name.trim() || !Array.isArray(projectRoots) || !projectRoots.every(k => entries.has(k))) throw invalid();
    const target = group ?? { id: randomUUID(), revision: 0 };
    if (!group) c.groups.push(target);
    target.name = name.trim();
    target.projectRoots = [];
    assign([...new Set(projectRoots)],target);
  } else if (action === "delete" && group) {
    c.groups.splice(c.groups.indexOf(group),1);
  } else if (action === "assign" && entries.has(projectRoot)) {
    const target = c.groups.find(g => g.id === groupId);
    if (groupId !== null && !target) throw invalid();
    assign([projectRoot],target);
  } else if (action === "move" || action === "reorder") {
    const list = action === "move" ? c.projects : c.groups;
    const from = list.find(p => (p.key ?? p.id) === sourceId);
    const to = list.find(p => (p.key ?? p.id) === targetId);
    if (!from || !to || from === to || !["before","after"].includes(position)) throw invalid();
    list.splice(list.indexOf(from),1);
    list.splice(list.indexOf(to) + Number(position === "after"),0,from);
    if (action === "move") assign([sourceId],c.groups.find(g => g.projectRoots.includes(targetId)));
  } else if (["favorite","hidden"].includes(action) && entries.has(projectRoot) && typeof body.value === "boolean") {
    entries.get(projectRoot)[action] = body.value;
  } else throw invalid();
}
module.exports = { empty, valid, sync, migrate, remove, change };
