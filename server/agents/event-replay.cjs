"use strict";

const MAX_EVENTS = 2_000;
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
const sizes = new WeakMap();
function sizeOf(event) {
  let size = sizes.get(event);
  if (size === undefined) {
    size = Buffer.byteLength(JSON.stringify(event), "utf8");
    sizes.set(event, size);
  }
  return size;
}
function appendEvent(state, event) {
  state.eventBytes ??= state.events.reduce((sum, item) => sum + sizeOf(item), 0);
  const size = sizeOf(event);
  if (size > MAX_REPLAY_BYTES) {
    state.droppedThrough = Math.max(state.droppedThrough || 0, event.piSeq || 0);
    return; // Live delivery still proceeds; history is recovered from the agent.
  }
  state.events.push(event);
  state.eventBytes += size;
  while (state.events.length > MAX_EVENTS || state.eventBytes > MAX_REPLAY_BYTES) {
    const dropped = state.events.shift();
    state.eventBytes -= sizeOf(dropped);
    state.droppedThrough = Math.max(state.droppedThrough || 0, dropped.piSeq || 0);
  }
}
function filterEvents(state, keep) {
  state.events = state.events.filter(keep);
  state.eventBytes = state.events.reduce((sum, event) => sum + sizeOf(event), 0);
}

module.exports = { appendEvent, filterEvents, MAX_REPLAY_BYTES, MAX_EVENTS };
