/**
 * Favorite groups: a name the user gives starred conversations, projects and
 * files to sort them under. One set of names is shared by all three kinds; a
 * group exists while something is in it.
 */
export const FAVORITE_GROUP_MAX = 40;

/** The group name as stored: trimmed, single-spaced and capped; undefined for none. */
export function normalizeFavoriteGroup(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\s+/g, " ").trim().slice(0, FAVORITE_GROUP_MAX).trim();
  return name || undefined;
}

export interface FavoriteSection<T> {
  /** null for the starred items in no group. */
  group: string | null;
  items: T[];
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** Items in no group first, then each group by name; items keep their order within a section. */
export function groupFavorites<T>(items: readonly T[], groupOf: (item: T) => string | undefined): FavoriteSection<T>[] {
  const sections = new Map<string | null, T[]>();
  for (const item of items) {
    const group = groupOf(item) ?? null;
    const section = sections.get(group);
    if (section) section.push(item);
    else sections.set(group, [item]);
  }
  return [...sections].map(([group, sectionItems]) => ({ group, items: sectionItems }))
    .sort((a, b) => a.group === null ? -1 : b.group === null ? 1 : byName(a.group, b.group));
}

/** Every group name in use, sorted. */
export function favoriteGroupNames(...lists: ReadonlyArray<readonly { group?: string }[]>): string[] {
  return [...new Set(lists.flatMap((list) => list.flatMap((item) => item.group ? [item.group] : [])))].sort(byName);
}
