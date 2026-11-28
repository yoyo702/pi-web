// Server-only facade: one CJS-backed recorder is shared with the custom server
// and survives Next HMR. Never pass task contents to this API.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const attribution = require("../server/memory-attribution.cjs") as {
  beginOperation(name: string): (failed?: boolean) => void;
  traceOperation<T>(name: string, callback: () => Promise<T>): Promise<T>;
  traceSync<T>(name: string, callback: () => T): T;
};
export const { beginOperation, traceOperation, traceSync } = attribution;
