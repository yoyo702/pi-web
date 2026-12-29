/** A command a chat takes after `/`. */
export interface ComposerCommand {
  name: string;
  description?: string;
  /** What it takes, such as `<file>`. */
  hint?: string;
  aliases?: string[];
  /** Where it comes from; commands of one group stay together. */
  group?: string;
}

/** What is typed of a command while nothing follows it; null when the text is something else. */
export const commandQuery = (value: string): string | null => /^\/\S*$/.test(value) ? value.slice(1).toLowerCase() : null;

/** `plugin:skill` is also found as `skill`. */
const namesOf = ({ name, aliases = [] }: ComposerCommand) => [name, ...aliases, ...(name.includes(":") ? [name.slice(name.indexOf(":") + 1)] : [])].map((item) => item.toLowerCase());
function rank(command: ComposerCommand, query: string): number {
  const names = namesOf(command);
  // Its own name before what another one is called too.
  if (names[0] === query) return 0;
  if (names.includes(query)) return 0.5;
  if (names.some((name) => name.startsWith(query))) return 1;
  // One or two letters are somewhere in most of them.
  if (query.length > 1 && names.some((name) => name.includes(query))) return 2;
  return query.length > 2 && command.description?.toLowerCase().includes(query) ? 3 : 4;
}

/** The commands `query` can mean, the best first. Without a query they keep their groups; a group stays together either way. */
export function matchCommands(commands: ComposerCommand[], query: string): ComposerCommand[] {
  const groups = [...new Set(commands.map((command) => command.group))], best = new Map<string | undefined, number>();
  const found = commands.map((command) => ({ command, rank: rank(command, query) })).filter((item) => item.rank < 4);
  for (const item of found) best.set(item.command.group, Math.min(best.get(item.command.group) ?? 4, item.rank));
  return found.sort((a, b) => {
    const [left, right] = [a.command.group, b.command.group];
    return left !== right ? (query ? best.get(left)! - best.get(right)! : 0) || groups.indexOf(left) - groups.indexOf(right) : a.rank - b.rank || a.command.name.localeCompare(b.command.name, undefined, { numeric: true, sensitivity: "base" });
  }).map((item) => item.command);
}
