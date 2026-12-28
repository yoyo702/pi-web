/** Brings a row of a list into view and marks it for a moment: it is often visible and selected already. */
export function locateRow(row: HTMLElement): void {
  row.scrollIntoView({ block: "nearest", inline: "nearest" });
  row.focus({ preventScroll: true });
  row.animate?.([{ boxShadow: "inset 0 0 0 2px var(--accent)" }, { boxShadow: "inset 0 0 0 2px var(--accent)", offset: .6 }, { boxShadow: "inset 0 0 0 2px transparent" }], 1400);
}
