"use strict";

const formatters = new Map();
function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    const value = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (formatters.size >= 32) formatters.delete(formatters.keys().next().value);
    formatters.set(timeZone, value);
  }
  return formatters.get(timeZone);
}
function parts(at, timeZone) {
  return Object.fromEntries(formatter(timeZone).formatToParts(new Date(at)).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
}
function wallUtc(value) { return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute); }

/** Earliest occurrence of a wall time; missing spring-forward times are skipped. */
function instant(value, timeZone) {
  const wall = wallUtc(value);
  const candidates = [];
  // Offsets on either side cover DST changes, including half-hour transitions.
  for (const hours of [-36, -12, 0, 12, 36]) {
    const probe = wall + hours * 3600000;
    const candidate = wall - (wallUtc(parts(probe, timeZone)) - probe);
    if (wallUtc(parts(candidate, timeZone)) === wall) candidates.push(candidate);
  }
  return candidates.length ? Math.min(...candidates) : null;
}

/** The instant of a wall time like "2027-01-02T09:00" in `timeZone`, as ISO time. */
function wallTime(at, timeZone) {
  const [, year, month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(at).trim()) ?? [];
  let found = null;
  try { if (year) found = instant({ year: +year, month: +month, day: +day, hour: +hour, minute: +minute }, timeZone); } catch { throw new Error("Invalid time zone"); }
  if (found === null) throw new Error("Choose a valid time, such as 2027-01-02T09:00");
  return new Date(found).toISOString();
}

function normalizeTiming(input, now) {
  if (!input || !["once", "interval", "daily", "weekly"].includes(input.kind)) throw new Error("Choose a valid schedule");
  const timeZone = input.timeZone;
  if (typeof timeZone !== "string" || timeZone.length > 80) throw new Error("Choose a time zone");
  try { formatter(timeZone); } catch { throw new Error("Invalid time zone"); }
  if (input.kind === "once") {
    const at = typeof input.at === "string" ? Date.parse(input.at) : NaN;
    if (!Number.isFinite(at) || at <= now || at > now + 366 * 86400000) throw new Error("Choose a future time within one year");
    return { kind: "once", at: new Date(at).toISOString(), timeZone };
  }
  if (input.kind === "interval") {
    if (!Number.isInteger(input.minutes) || input.minutes < 5 || input.minutes > 43200) throw new Error("Interval must be 5–43,200 minutes");
    return { kind: "interval", minutes: input.minutes, timeZone };
  }
  if (typeof input.time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new Error("Choose a valid time");
  if (input.kind === "weekly" && (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6)) throw new Error("Choose a weekday");
  return { kind: input.kind, time: input.time, timeZone, ...(input.kind === "weekly" ? { weekday: input.weekday } : {}) };
}

/** Next future occurrence; intervals keep their original cadence after missed runs. */
function nextTime(timing, after, previous) {
  if (timing.kind === "once") return Date.parse(timing.at) > after ? timing.at : null;
  if (timing.kind === "interval") {
    const step = timing.minutes * 60000;
    const base = previous ? Date.parse(previous) : after;
    return new Date(base + Math.max(1, Math.floor((after - base) / step) + 1) * step).toISOString();
  }
  const local = parts(after, timing.timeZone);
  const [hour, minute] = timing.time.split(":").map(Number);
  for (let offset = 0; offset < 16; offset++) {
    const day = new Date(Date.UTC(local.year, local.month - 1, local.day + offset));
    if (timing.kind === "weekly" && day.getUTCDay() !== timing.weekday) continue;
    const at = instant({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute }, timing.timeZone);
    if (at !== null && at > after) return new Date(at).toISOString();
  }
  throw new Error("Could not determine the next scheduled time");
}

module.exports = { wallTime, normalizeTiming, nextTime, parts };
