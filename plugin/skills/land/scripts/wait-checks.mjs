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
//     --no-required  it requires none. "green" then comes 2 minutes (or --minutes, if shorter) after the first read that
//                    showed the head, at the earliest, whatever has finished: CI may not have registered yet, and
//                    ship.yml's own jobs show within seconds. "pending" when time runs out before that.
//     --mine         a head that isn't someone else's push: the one the PR started from, or an earlier push of land's.
//     Prints {pr, head, verdict, failing, unfinished, missing, ignored}, a check being {name, kind, id, result, url}:
//       "green":          every required check is there and every check finished and passed;
//       "red":            all finished, and `failing` didn't pass;
//       "pending":        out of time: `unfinished`, and the required checks that never appeared, `missing`. Both are
//                         empty when GitHub didn't show <sha> as the PR's head in time to check it;
//       "branch-changed": the PR's head is neither <sha> nor one of --mine: someone else pushed.
//     A check is its latest run in each check suite: a failure counts even when a run of the same name passes later in
//     another suite. A `cancelled` run doesn't count once a newer run of the same name and app exists.
//     A Vercel deployment's status (`Vercel`, `Vercel – <project>`) counts only when --required names it. One that doesn't
//     count and failed or hasn't finished is in `ignored`, whatever the verdict.
//     The `ship` status never counts: `gate` may still be catching up with the push.
//     When the last reads fail as time runs out, fewer than 5 in a row, it prints the last good read's "pending".
//   --repo <owner/repo> --commit <sha>
//     Doesn't wait: how that commit's checks stand now, by the same rules, except that every Vercel deployment is listed: which
//     ones are required isn't known here. Prints {commit, checks: [{name, state}]}, one
//     entry per name: "failed" (a run that counts finished without passing), else "unfinished" (one hasn't finished),
//     else "passed". A name that isn't there has no result.
//   Both exit 1, printing `wait-checks: <why>`, on bad arguments or when GitHub can't be read.
// Run it in the background: it can outlast a foreground call. $SHIP_CI_POLL_SECONDS (30) is the time between reads.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isVercelStatus, latestByCheck, MAX_ERRORS, NONE_GRACE_MS, PASSING, pollSeconds, sleep } from "../../../scripts/check-runs.mjs";

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;

// The runs that count: the latest per name, app and check suite. Two workflows can each have a job of the same name, all
// under the GitHub Actions app, so one suite's pass never hides another's failure. Only a cancelled run is dropped, when a
// newer run of the same name and app exists (references/github.md says what that misses).
function counted(runs) {
  const newest = new Set(latestByCheck(runs, (r) => [r.name, r.app]));
  return latestByCheck(runs, (r) => [r.name, r.app, r.suite]).filter((r) => r.conclusion !== "cancelled" || newest.has(r));
}

// The checks that count, from a commit's check runs and statuses. `result` is null until the check finishes.
function checksOf({ runs, statuses }) {
  return [
    ...counted(runs).map((r) => ({ name: r.name, kind: "check", id: r.id, result: r.status === "completed" ? r.conclusion : null, url: r.url ?? null })),
    ...(statuses ?? []).filter((s) => s.context !== "ship").map((s) => ({ name: s.context, kind: "status", id: null, result: s.state === "pending" ? null : s.state, url: s.url ?? null })),
  ];
}
const failed = (c) => c.result !== null && !PASSING.has(c.result);

// The commit's verdict.
export function judge({ runs, statuses, required }) {
  const all = checksOf({ runs, statuses });
  const counts = (c) => c.kind !== "status" || !isVercelStatus(c.name) || required.includes(c.name);
  const checks = all.filter(counts);
  const ignored = all.filter((c) => !counts(c) && (c.result === null || failed(c)));
  const missing = required.filter((n) => !checks.some((c) => c.name === n));
  const unfinished = checks.filter((c) => c.result === null);
  const failing = checks.filter(failed);
  const verdict = missing.length || unfinished.length ? "pending" : failing.length ? "red" : "green";
  return { verdict, failing, unfinished, missing, ignored };
}

function gh(args) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`gh ${args.find((a) => a.startsWith("repos/"))}: ${(r.stderr || "").trim().split("\n")[0] || r.error?.message || `exit ${r.status}`}`);
  return r.stdout;
}
const lines = (out) => out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

function readCommit(repo, sha) {
  const runs = lines(gh(["api", "--paginate", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--jq", ".check_runs[] | {id, name, status, conclusion, started_at, app: .app.id, suite: .check_suite.id, url: .html_url}"]));
  const statuses = lines(gh(["api", "--paginate", `repos/${repo}/commits/${sha}/status?per_page=100`, "--jq", ".statuses[] | {context, state, url: .target_url}"]));
  return { runs, statuses };
}

// One look at the PR. `shown`: GitHub shows the head. While it still shows an earlier head of ours, there is nothing to
// judge, so no check is named.
function read({ repo, pr, head, required, mine }) {
  const prHead = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", "{sha: .head.sha}"])).sha;
  if (prHead !== head) return { verdict: mine.includes(prHead) ? "pending" : "branch-changed", failing: [], unfinished: [], missing: [], ignored: [], shown: false };
  return { ...judge({ ...readCommit(repo, head), required }), shown: true };
}

export function wait(o) {
  const end = Date.now() + o.minutes * 60_000;
  const grace = o.required.length ? 0 : Math.min(NONE_GRACE_MS, o.minutes * 60_000);
  let headSince; // the first read that showed the head: CI's time to register runs from there
  let last; // the last good read, always "pending"
  for (let errors = 0; ; ) {
    const now = Date.now(); // one time for both limits, so a grace period as long as the wait can pass by its last read
    try {
      const { shown, ...d } = read(o);
      errors = 0;
      if (shown) headSince ??= now;
      if (d.verdict === "green" && now - headSince < grace) d.verdict = "pending";
      last = { pr: o.pr, head: o.head, ...d };
      if (d.verdict !== "pending" || now >= end) return last;
    } catch (e) {
      if (++errors >= MAX_ERRORS || (now >= end && !last)) throw e;
      if (now >= end) return last;
    }
    sleep(pollSeconds());
  }
}

// How a commit's checks stand now, one state per name.
export function standing({ repo, commit }) {
  const byName = new Map();
  for (const c of checksOf(readWithRetries(repo, commit))) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  const state = (checks) => (checks.some(failed) ? "failed" : checks.some((c) => c.result === null) ? "unfinished" : "passed");
  return { commit, checks: [...byName].map(([name, checks]) => ({ name, state: state(checks) })) };
}

// Quick retries, unlike the wait's: this runs in the foreground, where a call ends at 2 minutes by default.
function readWithRetries(repo, commit) {
  for (let errors = 0; ; ) {
    try {
      return readCommit(repo, commit);
    } catch (e) {
      if (++errors >= MAX_ERRORS) throw e;
    }
    sleep(Math.min(pollSeconds(), 5));
  }
}

export function parse(argv) {
  const o = { required: [], mine: [], minutes: 30 };
  let noRequired = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-required") { noRequired = true; continue; }
    if (!a.startsWith("--")) {
      if (o.pr !== undefined) throw new Error(`one PR at a time: ${a}`);
      o.pr = Number(a.replace(/^#/, ""));
      continue;
    }
    if (!["--repo", "--commit", "--head", "--required", "--mine", "--minutes"].includes(a)) throw new Error(`unknown option ${a}`);
    const v = argv[++i];
    if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`);
    if (a === "--required" || a === "--mine") o[a.slice(2)].push(v);
    else o[a.slice(2)] = a === "--minutes" ? Number(v) : v;
  }
  if (!SAFE_REPO.test(o.repo ?? "")) throw new Error("--repo <owner/repo> is required");
  if (o.commit !== undefined) {
    if (!SHA.test(o.commit)) throw new Error("--commit takes a full 40-character sha");
    if (argv.length !== 4) throw new Error("--commit goes with --repo alone");
    return o;
  }
  if (!Number.isInteger(o.pr) || o.pr <= 0) throw new Error("a PR number is required");
  if (!SHA.test(o.head ?? "")) throw new Error("--head <full 40-character sha> is required");
  if (!o.mine.every((s) => SHA.test(s))) throw new Error("--mine takes a full 40-character sha");
  const hasRequired = o.required.length > 0;
  // Exactly one of the two must be given.
  if (noRequired === hasRequired) throw new Error("say which checks are required: --required <name>, repeated, or --no-required");
  if (o.required.includes("ship")) throw new Error("ship isn't a check to wait for: leave it out of --required");
  if (!(o.minutes > 0 && o.minutes <= 120)) throw new Error("--minutes is up to 120");
  return o;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const o = parse(process.argv.slice(2));
    console.log(JSON.stringify(o.commit ? standing(o) : wait(o)));
  } catch (e) {
    console.error(`wait-checks: ${e.message}`);
    process.exit(1);
  }
}
