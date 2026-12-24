"use strict";

// Preloaded into a server under test (`node --require`): each SIGUSR2 moves the
// clock it sees 25 hours ahead. Timers and the computer's own clock stay as they are.
const HOURS = 25;
const RealDate = Date;
let offset = 0;
const now = () => RealDate.now() + offset;
const ShiftedDate = globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget === ShiftedDate ? target : newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key) => key === "now" ? now : Reflect.get(target, key),
});
process.on("SIGUSR2", () => {
  offset += HOURS * 3_600_000;
  console.log(`Clock moved ${HOURS} hours ahead`);
});
