/** Whether two objects or arrays hold the same values, one level deep. */
export function sameFields(left: object | null | undefined, right: object | null | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>, keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

/** `next` with the items of `before` that did not change, so that what shows them has nothing to do. */
export function keepSame<T extends { id: string }>(before: readonly T[], next: T[]): T[] {
  const known = new Map(before.map((item) => [item.id, item]));
  return next.map((item) => { const old = known.get(item.id); return old && sameFields(old, item) ? old : item; });
}
