"use strict";

const defaults = { preview: false, sound: true, muted: [], quiet: null };
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const formatters = new Map();
function clockFor(zone) {
  if (!formatters.has(zone)) {
    const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (formatters.size >= 40) formatters.clear();
    formatters.set(zone, formatter);
  }
  return formatters.get(zone);
}
function settings(value) {
  if (value === undefined) return defaults;
  const invalid = () => { throw Object.assign(new Error("Invalid notification settings"), { code: "invalid_request" }); };
  if (!value || (value.reminders !== undefined && typeof value.reminders !== "boolean") || typeof value.preview !== "boolean" || typeof value.sound !== "boolean" ||
      !Array.isArray(value.muted) || value.muted.length > 100 || value.muted.some(key => typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key))) invalid();
  if (value.silentEvents !== undefined && (!Array.isArray(value.silentEvents) || value.silentEvents.length > 4 ||
      value.silentEvents.some(event => !["approval", "failed", "stalled", "connection"].includes(event)))) invalid();
  if (value.persistence !== undefined && !["system", "important", "all"].includes(value.persistence)) invalid();
  let quiet = null;
  if (value.quiet !== null) {
    const { start, end, zone } = value.quiet ?? {};
    if (typeof start !== "string" || typeof end !== "string" || !clock.test(start) || !clock.test(end) ||
        start === end || typeof zone !== "string" || !zone || zone.length > 100) invalid();
    try { clockFor(zone); } catch { invalid(); }
    quiet = { start, end, zone };
  }
  return { ...(value.silentEvents?.length && { silentEvents: [...new Set(value.silentEvents)] }), ...(value.persistence && { persistence: value.persistence }), ...(value.reminders && { reminders: true }), preview: value.preview, sound: value.sound, muted: [...new Set(value.muted)], quiet };
}

function quietNow(quiet, now) {
  if (!quiet) return false;
  const { start, end, zone } = quiet;
  const at = clockFor(zone).format(now);
  return start < end ? at >= start && at < end : at >= start || at < end;
}

module.exports = { settings, quietNow };
