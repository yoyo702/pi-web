"use strict";

const HEAP_OPTION = /^--(?:max[-_]old[-_]space[-_]size(?:[-_]percentage)?|max[-_]heap[-_]size)(?:=|$)/;
const ENV_HEAP_OPTION = /(?:^|[\s"'])--(?:max[-_]old[-_]space[-_]size(?:[-_]percentage)?|max[-_]heap[-_]size)(?=[=\s"']|$)/;

function serverNodeArgs(env = process.env, execArgv = process.execArgv, defaultHeapMb = 8192) {
  const explicitHeap = [];
  for (let index = 0; index < execArgv.length; index++) {
    if (!HEAP_OPTION.test(execArgv[index])) continue;
    explicitHeap.push(execArgv[index]);
    if (!execArgv[index].includes("=") && index + 1 < execArgv.length) explicitHeap.push(execArgv[++index]);
  }
  const heapArgs = explicitHeap.length ? explicitHeap
    : ENV_HEAP_OPTION.test(env.NODE_OPTIONS || "") ? [] : [`--max-old-space-size=${defaultHeapMb}`];
  return ["--expose-gc", ...heapArgs];
}

module.exports = { serverNodeArgs };
