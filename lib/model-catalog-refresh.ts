const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;

interface RefreshState {
  nextAttemptAt: number;
  pending: Promise<void> | null;
}

declare global {
  var __piModelCatalogRefreshState: RefreshState | undefined;
}

function state(): RefreshState {
  return globalThis.__piModelCatalogRefreshState ??= { nextAttemptAt: 0, pending: null };
}

/** A changed credential may expose a provider whose catalog was unavailable before. */
export function requestModelCatalogRefresh(): void {
  state().nextAttemptAt = 0;
}

/** Share one network refresh across workspaces and retry failed attempts later. */
export async function refreshModelCatalogIfDue(refresh: () => Promise<boolean>): Promise<void> {
  const current = state();
  if (current.pending) return current.pending;
  if (Date.now() < current.nextAttemptAt) return;

  current.nextAttemptAt = Date.now() + RETRY_INTERVAL_MS;
  const task = Promise.resolve()
    .then(refresh)
    .then((complete) => {
      if (current.nextAttemptAt !== 0) {
        current.nextAttemptAt = Date.now() + (complete ? REFRESH_INTERVAL_MS : RETRY_INTERVAL_MS);
      }
    })
    .catch(() => {
      if (current.nextAttemptAt !== 0) current.nextAttemptAt = Date.now() + RETRY_INTERVAL_MS;
    })
    .finally(() => {
      if (current.pending === task) current.pending = null;
    });
  current.pending = task;
  return task;
}
