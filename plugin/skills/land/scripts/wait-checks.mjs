#!/usr/bin/env node
// Waiting for a PR's checks before land merges it (skills/land/SKILL.md, step 4.4). It waits on one commit, the
// head land pushed or found up to date, never on "the PR": right after a push GitHub can still show the previous
// head and its finished checks.
//
// Checks that can't be read are an error, never "not finished yet": after 5 failed reads in a row it exits 1 with
// gh's error, so a broken call can't pass for a slow CI.
//
// GitHub: through `gh api` with projected --jq fields ($SHIP_GH stands in for gh in tests); a check's output text,
// which can carry PR content, never reaches the agent.
//
//   --repo <owner/repo> <pr> --head <sha> (--required <name> … | --no-required) [--mine <sha> …] [--minutes 30]
//     --required     a check shipping.md's "Checks" requires, as named there, other than `ship`; repeat it for each.
//     --no-required  it requires none: ends once the head shows and any check on it has finished. No check at all is
//                    "green" only 2 minutes (or --minutes, if shorter) after the first read that showed the head with
//                    none, as CI may not have registered yet; "pending" when time runs out before that.
//     --mine         a head that isn't someone else's push: the one the PR started from, or an earlier push of land's.
//     Prints {pr, head, verdict, failing, unfinished, missing}, a check being {name, kind, id, result, url}:
//       "green":          every required check is there and every check finished and passed;
//       "red":            all finished, and `failing` didn't pass;
//       "pending":        out of time: `unfinished`, and the required checks that never appeared, `missing`. Both are
//                         empty when GitHub didn't show <sha> as the PR's head in time to check it;
//       "branch-changed": the PR's head is neither <sha> nor one of --mine: someone else pushed.
//     A check is its latest run in each check suite: a failure counts even when a run of the same name passes later in
//     another suite. A `cancelled` run doesn't count once a newer run of the same name and app exists.
//     The `ship` status never counts: `gate` may still be catching up with the push.
//     Exits 1, printing `wait-checks: <why>`, on bad arguments or when GitHub can't be read.
// Run it in the background: it can outlast a foreground call. $SHIP_CI_POLL_SECONDS (30) is the time between reads.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { latestByCheck } from "../../../scripts/check-runs.mjs";

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const PASSING = ["success", "neutral", "skipped"];
const MAX_ERRORS = 5;
const NONE_GRACE_MS = 2 * 60_000;

// The runs that count: the latest per name, app and check suite. Two workflows can each have a job of the same name, all
// under the GitHub Actions app, so one suite's pass never hides another's failure. Only a cancelled run is dropped, when a
// newer run of the same name and app replaced it.
function counted(runs) {
  const newest = new Set(latestByCheck(runs, (r) => [r.name, r.app]));
  return latestByCheck(runs, (r) => [r.name, r.app, r.suite]).filter((r) => r.conclusion !== "cancelled" || newest.has(r));
}

// The commit's verdict from its check runs and statuses.
export function judge({ runs, statuses, required }) {
  const checks = [
    ...counted(runs).map((r) => ({ name: r.name, kind: "check", id: r.id, result: r.status === "completed" ? r.conclusion : null, url: r.url ?? null })),
    ...(statuses ?? []).filter((s) => s.context !== "ship").map((s) => ({ name: s.context, kind: "status", id: null, result: s.state === "pending" ? null : s.state, url: s.url ?? null })),
  ];
  const missing = required.filter((n) => !checks.some((c) => c.name === n));
  const unfinished = checks.filter((c) => c.result === null);
  const failing = checks.filter((c) => c.result !== null && !PASSING.includes(c.result));
  const verdict = missing.length || unfinished.length ? "pending" : failing.length ? "red" : "green";
  return { verdict, failing, unfinished, missing };
}

function gh(args) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`gh ${args.find((a) => a.startsWith("repos/"))}: ${(r.stderr || "").trim().split("\n")[0] || r.error?.message || `exit ${r.status}`}`);
  return r.stdout;
}
const lines = (out) => out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const sleep = (s) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);

// One look at the PR. `none`: the head shows, with no check on it. While GitHub still shows an earlier head of ours,
// there is nothing to judge, so no check is named.
function read({ repo, pr, head, required, mine }) {
  const prHead = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", "{sha: .head.sha}"])).sha;
  if (prHead !== head) return { verdict: mine.includes(prHead) ? "pending" : "branch-changed", failing: [], unfinished: [], missing: [], none: false };
  const runs = lines(gh(["api", "--paginate", `repos/${repo}/commits/${head}/check-runs?per_page=100`, "--jq", ".check_runs[] | {id, name, status, conclusion, started_at, app: .app.id, suite: .check_suite.id, url: .html_url}"]));
  const statuses = lines(gh(["api", "--paginate", `repos/${repo}/commits/${head}/status?per_page=100`, "--jq", ".statuses[] | {context, state, url: .target_url}"]));
  return { ...judge({ runs, statuses, required }), none: !runs.length && statuses.every((s) => s.context === "ship") };
}

export function wait(o) {
  const poll = Number(process.env.SHIP_CI_POLL_SECONDS ?? 30);
  const end = Date.now() + o.minutes * 60_000;
  const grace = Math.min(NONE_GRACE_MS, o.minutes * 60_000);
  let noneSince; // the first read that showed the head with no check: CI's time to register runs from there
  for (let errors = 0; ; ) {
    const now = Date.now(); // one time for both limits, so a grace period as long as the wait can pass by its last read
    try {
      const { none, ...d } = read(o);
      errors = 0;
      if (none) {
        noneSince ??= now;
        if (now - noneSince < grace) d.verdict = "pending";
      }
      if (d.verdict !== "pending" || now >= end) return { pr: o.pr, head: o.head, ...d };
    } catch (e) {
      if (++errors >= MAX_ERRORS || now >= end) throw e;
    }
    sleep(poll);
  }
}

export function parse(argv) {
  const o = { required: [], mine: [], minutes: 30 };
  let none = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-required") { none = true; continue; }
    if (!a.startsWith("--")) {
      if (o.pr !== undefined) throw new Error(`one PR at a time: ${a}`);
      o.pr = Number(a.replace(/^#/, ""));
      continue;
    }
    if (!["--repo", "--head", "--required", "--mine", "--minutes"].includes(a)) throw new Error(`unknown option ${a}`);
    const v = argv[++i];
    if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`);
    if (a === "--required" || a === "--mine") o[a.slice(2)].push(v);
    else o[a.slice(2)] = a === "--minutes" ? Number(v) : v;
  }
  if (!SAFE_REPO.test(o.repo ?? "")) throw new Error("--repo <owner/repo> is required");
  if (!Number.isInteger(o.pr) || o.pr <= 0) throw new Error("a PR number is required");
  if (!SHA.test(o.head ?? "")) throw new Error("--head <full 40-character sha> is required");
  if (!o.mine.every((s) => SHA.test(s))) throw new Error("--mine takes a full 40-character sha");
  const hasRequired = o.required.length > 0;
  if (none === hasRequired) throw new Error("say which checks are required: --required <name>, repeated, or --no-required");
  if (o.required.includes("ship")) throw new Error("ship isn't a check to wait for: leave it out of --required");
  if (!(o.minutes > 0 && o.minutes <= 120)) throw new Error("--minutes is up to 120");
  return o;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(wait(parse(process.argv.slice(2)))));
  } catch (e) {
    console.error(`wait-checks: ${e.message}`);
    process.exit(1);
  }
}
