/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { execFileSync } = require("node:child_process");
const { appendEvent, filterEvents, MAX_REPLAY_BYTES } = require("./event-replay.cjs");
const { streamEvents, MAX_STREAM_BYTES } = require("./event-stream.cjs");

test("replay is bounded by UTF-8 bytes, discards giant events, and updates accounting after filtering", () => {
  const state = { events: [] };
  for (let piSeq = 1; piSeq <= 50; piSeq++) appendEvent(state, { piSeq, text: "诊断".repeat(100_000) });
  assert.ok(state.events.length < 50);
  assert.ok(state.droppedThrough > 1);
  assert.equal(state.eventBytes, state.events.reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event)), 0));
  assert.ok(state.eventBytes <= MAX_REPLAY_BYTES);
  appendEvent(state, { piSeq: 51, text: "x".repeat(MAX_REPLAY_BYTES + 1) });
  assert.equal(state.droppedThrough, 51);
  assert.ok(!state.events.some((event) => event.piSeq === 51));
  filterEvents(state, (event) => event.piSeq % 2 === 0);
  assert.equal(state.eventBytes, state.events.reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event)), 0));
});

function fixture({ replay = [], stalled = false } = {}) {
  const req = new EventEmitter(), res = new EventEmitter();
  const frames = [], listeners = new Set();
  Object.assign(res, {
    writableLength: 0, destroyed: false, writableEnded: false,
    write(frame) { frames.push(frame); if (stalled) this.writableLength += Buffer.byteLength(frame); return !stalled; },
    end() { this.writableEnded = true; this.emit("close"); },
    destroy() { this.destroyed = true; this.writableLength = 0; this.emit("close"); },
  });
  const off = streamEvents(req, res, (listener) => {
    for (const event of replay) listener(event);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, { runtimeId: "run1", connected: { type: "connected" }, reset: { type: "reset" }, isClosed: (event) => event.type === "closed" });
  return { req, res, frames, listeners, off, emit: (event) => { for (const listener of listeners) listener(event); } };
}

test("a paused browser cannot grow the response queue; disconnect removes only its subscription", () => {
  const f = fixture({ stalled: true });
  for (let piSeq = 1; piSeq < 100; piSeq++) f.emit({ piSeq, text: "x".repeat(32 * 1024) });
  assert.equal(f.res.destroyed, true);
  assert.equal(f.listeners.size, 0);
  assert.ok(Buffer.byteLength(f.frames.join("")) <= MAX_STREAM_BYTES);
  assert.equal(f.req.listenerCount("close"), 0);
  assert.equal(f.res.listenerCount("close"), 0);
  assert.equal(f.res.listenerCount("error"), 0);
});

test("oversized synchronous replay asks for history and cleans up even before subscribe returns", () => {
  const f = fixture({ replay: [{ piSeq: 1, text: "x".repeat(MAX_STREAM_BYTES) }] });
  assert.equal(f.res.writableEnded, true);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.frames.length, 2);
  assert.equal(f.frames[1], 'data: {"type":"reset"}\n\n');
});

test("a draining browser keeps receiving events and sequence ids; close/error cleanup is idempotent", () => {
  const f = fixture();
  for (let piSeq = 1; piSeq <= 100; piSeq++) f.emit({ piSeq, text: "progress" });
  assert.match(f.frames.at(-1), /^id: run1:100\n/);
  assert.equal(f.listeners.size, 1);
  f.res.emit("error", new Error("peer went away"));
  f.off();
  assert.equal(f.listeners.size, 0);
});

test("hundreds of MiB of replay traffic stay within a 64 MiB heap", () => {
  const script = `
    const assert = require('node:assert/strict');
    const {appendEvent, MAX_REPLAY_BYTES} = require('./server/agents/event-replay.cjs');
    const state = {events: []};
    for (let piSeq = 1; piSeq <= 12000; piSeq++) appendEvent(state, {piSeq, text: piSeq + 'x'.repeat(32768)});
    assert.ok(state.eventBytes <= MAX_REPLAY_BYTES);
    assert.ok(state.events.length < 300);
    process.stdout.write('bounded');
  `;
  assert.equal(execFileSync(process.execPath, ["--max-old-space-size=64", "-e", script], {
    cwd: require("node:path").resolve(__dirname, "../.."), encoding: "utf8", timeout: 20_000,
  }), "bounded");
});
