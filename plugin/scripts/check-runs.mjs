// Each check by its latest run, as references/github.md says, shared by land's wait
// (skills/land/scripts/wait-checks.mjs) and build-spec's ci-wait (skills/build-spec/scripts/build-spec.mjs).
// skills/dashboard/scripts/board.mjs has its own copy of the rule, `latestRuns`: a change here goes there too.
//
// latestByCheck(runs, identity) keeps one run per check, unchanged: the latest started_at (not started yet counts as the
// latest), then the highest id. `identity(run)` returns the list of values that say which check a run is of.

export function latestByCheck(runs, identity) {
  const by = new Map();
  const when = (r) => r.started_at ?? "~";
  const later = (a, b) => when(a) > when(b) || (when(a) === when(b) && (a.id ?? 0) > (b.id ?? 0));
  for (const r of runs ?? []) {
    const key = JSON.stringify(identity(r));
    if (!by.has(key) || later(r, by.get(key))) by.set(key, r);
  }
  return [...by.values()];
}
