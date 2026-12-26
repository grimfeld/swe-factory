// What land's wait (skills/land/scripts/wait-checks.mjs) and build-spec's ci-wait (skills/build-spec/scripts/build-spec.mjs)
// share: each check by its latest run, as references/github.md says, the conclusions that pass, and the limits of a wait.
// skills/dashboard/scripts/board.mjs has its own copies of the latest-run rule (`latestRuns`) and of `isVercelStatus`, as a
// page can't import this: a change here goes there too, and board.test.mjs compares them.

export const PASSING = new Set(["success", "neutral", "skipped"]);
export const MAX_ERRORS = 5; // failed reads in a row that end a wait
export const NONE_GRACE_MS = 2 * 60_000; // how long CI gets to register its checks
export const sleep = (s) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
export const pollSeconds = () => Number(process.env.SHIP_CI_POLL_SECONDS ?? 30); // the time between reads

// The commit status Vercel posts for a deployment: `Vercel`, or `Vercel – <project>` when several projects build the repo.
// It fails for reasons that aren't the code's (100 deployments a day on the free plan), so it blocks a landing only when
// shipping.md requires it.
export const isVercelStatus = (context) => /^Vercel( – .+)?$/.test(context ?? "");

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
