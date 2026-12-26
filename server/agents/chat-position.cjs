"use strict";

// Only completed chat records count. A delta, a tool call and an approval
// can all take sequence numbers without adding a message to the transcript.
function messageKey(event) {
  const item = event.params?.item;
  if (event.method === "item/completed" && ["agentMessage", "userMessage"].includes(item?.type)) {
    return item.id || event.piSeq;
  }
  if (!event.parentToolUseId && !event.parent_tool_use_id && ["user", "assistant"].includes(event.type)) {
    const content = event.message?.content;
    if (typeof content === "string" || (Array.isArray(content) && content.some(block => block?.type === "text"))) {
      return event.uuid || event.piSeq;
    }
  }
  return null;
}

function chatPosition(state, after) {
  if (!state) return { runtimeId: null };
  const lastEventSeq = state.nextEventSeq - 1;
  const result = { runtimeId: state.runtimeId, lastEventSeq };
  const [runtime, raw, ...extra] = String(after).split(":");
  const seq = Number(raw);
  if (runtime !== state.runtimeId || extra.length || !/^\d+$/.test(raw) || !Number.isSafeInteger(seq) || seq > lastEventSeq) return result;
  if (seq < (state.droppedThrough || 0)) return { ...result, expired: true };
  const records = new Set();
  for (let i = state.events.length - 1; i >= 0 && state.events[i].piSeq > seq; i--) {
    const key = messageKey(state.events[i]);
    if (key !== null) records.add(key);
  }
  return { ...result, missingMessages: records.size };
}

module.exports = { chatPosition };
