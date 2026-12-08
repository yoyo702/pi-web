// The order a plan's sub-specs run in: waves of specs whose dependencies are all in earlier waves. Specs in
// one wave can be prepared and dispatched at the same time (the plan has already made conflicting specs
// depend on each other); the pipeline runs at most two sub-agents per chat and four per server.
export function specWaves(specs: Array<{ id: string; dependsOn: string[] }>): string[][] {
  const ids = new Set(specs.map((spec) => spec.id));
  const placed = new Set<string>();
  const waves: string[][] = [];
  let left = specs.slice();
  while (left.length) {
    const wave = left.filter((spec) => spec.dependsOn.every((id) => placed.has(id) || !ids.has(id))).map((spec) => spec.id);
    // A cycle (plan validation refuses it) must not loop forever: put the rest in one last wave.
    if (!wave.length) { waves.push(left.map((spec) => spec.id)); break; }
    waves.push(wave);
    for (const id of wave) placed.add(id);
    left = left.filter((spec) => !wave.includes(spec.id));
  }
  return waves;
}
