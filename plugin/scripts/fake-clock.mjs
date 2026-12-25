// For tests of a script that waits: `node --import <CLOCK> <script>` runs it on a fake clock that starts at 0. A sleep
// (check-runs.mjs) moves the clock on at once, and nothing else takes time. Programs the script starts, such as a
// stand-in gh, read the clock from $FAKE_SECOND.

export const CLOCK = "data:text/javascript," + encodeURIComponent(`
  let t = 0;
  process.env.FAKE_SECOND = "0";
  Date.now = () => t;
  Atomics.wait = (_a, _i, _v, ms) => { t += ms; process.env.FAKE_SECOND = String(t / 1000); return "timed-out"; };
`);
