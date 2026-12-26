import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOCK } from "../../../scripts/fake-clock.mjs";
import { judge } from "./wait-checks.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "wait-checks.mjs");
const A = "a".repeat(40), B = "b".repeat(40), X = "f".repeat(40);
const run = (name, conclusion = "success", over = {}) =>
  ({ id: 1, name, status: conclusion ? "completed" : "in_progress", conclusion, started_at: "2026-12-22T10:00:00Z", app: 1, suite: 1, url: `https://x/${name}`, ...over });
const status = (context, state) => ({ context, state, url: null });

test("judge: a check is its latest run; another app's run of the same name is another check", () => {
  const j = (runs) => judge({ runs, statuses: [], required: ["ci"] });
  const replaced = [run("ci", "success", { id: 2, started_at: "2026-12-22T10:05:00Z" }), run("ci", "cancelled")];
  assert.equal(j(replaced).verdict, "green");
  assert.equal(j([...replaced, run("ci", "failure", { app: 9 })]).verdict, "red");
  assert.equal(j([run("ci"), run("ci", null, { id: 3, started_at: null })]).verdict, "pending", "a rerun not started yet counts as the latest");
});

test("judge: a failure stays red when a later run of the same name passes in another suite", () => {
  const passed = run("test", "success", { id: 2, suite: 2, started_at: "2026-12-22T10:00:01Z" });
  for (const c of ["failure", "timed_out"]) {
    const d = judge({ runs: [run("test", c), passed], statuses: [], required: ["test"] });
    assert.deepEqual([d.verdict, d.failing.map((f) => [f.id, f.result])], ["red", [[1, c]]]);
  }
});

test("judge: a cancelled run is dropped only for a newer run of the same name and app", () => {
  const j = (...runs) => judge({ runs, statuses: [], required: ["test"] });
  const cancelled = run("test", "cancelled", { id: 5 });
  const other = (conclusion, over = {}) => run("test", conclusion, { id: 6, suite: 2, started_at: "2026-12-22T10:05:00Z", ...over });
  assert.equal(j(cancelled, other("success")).verdict, "green");
  assert.equal(j(cancelled, other(null, { started_at: null })).verdict, "pending");
  assert.equal(j(cancelled).verdict, "red", "nothing newer");
  assert.equal(j(cancelled, other("success", { started_at: "2026-12-22T09:55:00Z" })).verdict, "red", "the other run is older");
  assert.equal(j(cancelled, other("success", { app: 9 })).verdict, "red", "another app's run doesn't replace it");
  assert.deepEqual(j(cancelled, other("cancelled")).failing.map((c) => c.id), [6], "the newest cancelled run counts");
});

test("judge: green needs every required check there and everything finished; ship never counts", () => {
  const j = (runs, statuses = [], required = ["ci"]) => judge({ runs, statuses, required });
  assert.equal(j([run("ci"), run("dependabot", "skipped"), run("lint", "neutral")], [status("ship", "pending"), status("Vercel", "success")]).verdict, "green");
  assert.equal(j([run("ci"), run("web", null)]).verdict, "pending");
  assert.equal(j([run("ci")], [status("ci/build", "pending")]).verdict, "pending", "a status that isn't required holds it too");
  assert.deepEqual(j([run("lint")]).missing, ["ci"], "a required check that hasn't appeared isn't finished");
  assert.equal(j([run("lint")]).verdict, "pending");
  assert.equal(j([], [status("ci", "success")]).verdict, "green", "a required check may be a status");
  assert.equal(j([], [], []).verdict, "green", "no CI");
});

test("judge: red names each failing check, once all have finished", () => {
  for (const c of ["failure", "cancelled", "timed_out", "action_required"]) assert.equal(judge({ runs: [run("ci", c)], statuses: [], required: ["ci"] }).verdict, "red", c);
  const d = judge({ runs: [run("ci"), run("web", "failure")], statuses: [status("ci/build", "error")], required: ["ci"] });
  assert.deepEqual([d.verdict, d.failing.map((c) => c.name)], ["red", ["web", "ci/build"]]);
  assert.equal(judge({ runs: [run("web", "failure"), run("ci", null)], statuses: [], required: ["ci"] }).verdict, "pending");
});

test("judge: a Vercel deployment that failed or hasn't finished doesn't block, and is named in ignored", () => {
  const j = (statuses, runs = [run("ci")], required = ["ci"]) => judge({ runs, statuses, required });
  for (const state of ["failure", "error", "pending"]) {
    const d = j([status("Vercel – synesis", state), status("Vercel – synesis-site", "success")]);
    assert.deepEqual([d.verdict, d.failing, d.unfinished], ["green", [], []], state);
    assert.deepEqual(d.ignored.map((c) => [c.name, c.result]), [["Vercel – synesis", state === "pending" ? null : state]], "a deployment that passed isn't news");
  }
  assert.equal(j([status("Vercel", "failure")], [run("ci")], []).verdict, "green", "nothing required");
  const red = j([status("Vercel", "failure")], [run("ci"), run("web", "failure")]);
  assert.deepEqual([red.verdict, red.failing.map((c) => c.name), red.ignored.map((c) => c.name)], ["red", ["web"], ["Vercel"]]);
});

test("judge: a required Vercel deployment counts, and so does a check that only looks like one", () => {
  const name = "Vercel – synesis";
  const j = (state) => judge({ runs: [run("ci")], statuses: [status(name, state), status("Vercel – synesis-site", "failure")], required: ["ci", name] });
  assert.deepEqual([j("failure").verdict, j("failure").failing.map((c) => c.name), j("failure").ignored.map((c) => c.name)], ["red", [name], ["Vercel – synesis-site"]]);
  assert.equal(j("pending").verdict, "pending");
  assert.equal(judge({ runs: [run("ci"), run("Vercel", "failure")], statuses: [], required: ["ci"] }).verdict, "red", "a check run is CI, whatever its name");
  assert.equal(judge({ runs: [run("ci")], statuses: [status("Vercel e2e", "failure")], required: ["ci"] }).verdict, "red");
});

// A gh whose answers per path are a list, one per call, the last repeating. {fail: "…"} exits 1.
function fakeGh(map) {
  const dir = mkdtempSync(join(tmpdir(), "wait-checks-"));
  const file = join(dir, "map.json"), log = join(dir, "log"), bin = join(dir, "gh");
  writeFileSync(file, JSON.stringify(map));
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const path = args.find((a) => a.startsWith("repos/"));
const before = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter((l) => l && JSON.parse(l).includes(path)).length : 0;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"))[path] ?? [{ fail: "HTTP 404: " + path }];
const v = answers[Math.min(before, answers.length - 1)];
if (v.fail) { process.stderr.write(v.fail); process.exit(1); }
process.stdout.write(Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join("\\n") : JSON.stringify(v));
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}
const R = "repos/acme/app";
const paths = (heads, runs, statuses = [[]]) => ({
  [`${R}/pulls/12`]: heads.map((sha) => (typeof sha === "string" ? { sha } : sha)),
  [`${R}/commits/${B}/check-runs?per_page=100`]: runs,
  [`${R}/commits/${B}/status?per_page=100`]: statuses,
});
const cli = (gh, args, env = {}) => {
  const r = spawnSync("node", [script, "--repo", "acme/app", "12", "--head", B, ...args], { encoding: "utf8", timeout: 20_000, env: { ...process.env, SHIP_GH: gh.bin, SHIP_CI_POLL_SECONDS: "0", ...env } });
  return { ...r, json: r.status === 0 ? JSON.parse(r.stdout) : null };
};

test("cli: waits for the pushed head to show and its checks to finish, then green", () => {
  const gh = fakeGh(paths([A, B], [[], [run("ci", null)], [run("ci")]], [[status("ship", "pending")]]));
  const r = cli(gh, ["--mine", A, "--required", "ci"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.json.pr, r.json.head, r.json.verdict], [12, B, "green"]);
  for (const c of gh.calls()) assert.ok(c.includes("--jq"), `projected: ${c.join(" ")}`);
  const jq = gh.calls().find((c) => c.some((a) => a.includes("/check-runs?"))).at(-1);
  assert.match(jq, /suite: \.check_suite\.id/, "judge tells suites apart");
});

test("cli: a head that is neither the pushed one nor ours ends the wait", () => {
  assert.equal(cli(fakeGh(paths([X], [[run("ci")]])), ["--mine", A, "--required", "ci"]).json.verdict, "branch-changed");
});

test("cli: red gives the failing check's link and id", () => {
  const r = cli(fakeGh(paths([B], [[run("ci", "failure", { id: 77 })]])), ["--required", "ci"]);
  assert.equal(r.json.verdict, "red");
  assert.deepEqual(r.json.failing, [{ name: "ci", kind: "check", id: 77, result: "failure", url: "https://x/ci" }]);
});

test("cli: a rate-limited Vercel deployment doesn't stop the landing, and the output names it", () => {
  const r = cli(fakeGh(paths([B], [[run("ci")]], [[status("Vercel – synesis", "failure")]])), ["--required", "ci"]);
  assert.equal(r.json.verdict, "green");
  assert.deepEqual(r.json.ignored, [{ name: "Vercel – synesis", kind: "status", id: null, result: "failure", url: null }]);
});

test("cli: checks that can't be read fail the wait with gh's error, never a silent wait", () => {
  const r = cli(fakeGh(paths([B], [{ fail: "flag needs an argument: 'q' in -q" }])), ["--required", "ci"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^wait-checks: .*flag needs an argument/);
});

test("cli: a passing read error is retried", () => {
  assert.equal(cli(fakeGh(paths([B], [{ fail: "HTTP 503" }, { fail: "HTTP 503" }, [run("ci")]])), ["--required", "ci"]).json.verdict, "green");
});

test("cli: only failed reads in a row end the wait", () => {
  const down = Array(3).fill({ fail: "HTTP 503" });
  const r = cli(fakeGh(paths([B], [...down, [run("ci", null)], ...down, [run("ci")]])), ["--required", "ci"]);
  assert.equal(r.json?.verdict, "green", r.stderr);
});

test("cli: with no required checks, no check yet isn't green until the grace period ends", () => {
  const late = cli(fakeGh(paths([B], [[], [run("ci", "failure")]], [[status("ship", "pending")]])), ["--no-required"]);
  assert.equal(late.json.verdict, "red", "CI registered after the first read");
  const never = cli(fakeGh(paths([B], [[]], [[status("ship", "pending")]])), ["--no-required", "--minutes", "0.001"]);
  assert.equal(never.json.verdict, "green", "no CI");
});

test("cli: out of time is pending, naming what's missing or unfinished", () => {
  const r = cli(fakeGh(paths([B], [[run("web", null)]])), ["--required", "ci", "--minutes", "0.001"]);
  assert.deepEqual([r.json.verdict, r.json.missing, r.json.unfinished.map((c) => c.name)], ["pending", ["ci"], ["web"]]);
  const lag = cli(fakeGh(paths([A], [[run("ci")]])), ["--mine", A, "--required", "ci", "--minutes", "0.001"]);
  assert.equal(lag.json.verdict, "pending", "finished checks don't count while GitHub shows the old head");
  assert.deepEqual([lag.json.unfinished, lag.json.missing], [[], []], "only the head is late: no check to name");
});

// The same CLI on a fake clock (fake-clock.mjs). Each path answers with a timeline, [[<second it starts>, <answer>], …]. Reads are 30 seconds apart, as in a real wait.
function timed({ heads, runs = [[0, []]] }, args) {
  const dir = mkdtempSync(join(tmpdir(), "wait-checks-"));
  const bin = join(dir, "gh"), log = join(dir, "log");
  const map = {
    [`${R}/pulls/12`]: heads.map(([at, v]) => [at, typeof v === "string" ? { sha: v } : v]),
    [`${R}/commits/${B}/check-runs?per_page=100`]: runs,
    [`${R}/commits/${B}/status?per_page=100`]: [[0, [status("ship", "pending")]]],
  };
  writeFileSync(bin, `#!/usr/bin/env node
const path = process.argv.find((a) => a.startsWith("repos/")), second = Number(process.env.FAKE_SECOND);
const v = ${JSON.stringify(map)}[path].filter(([at]) => at <= second).at(-1)[1];
if (path.includes("/pulls/")) require("fs").appendFileSync(${JSON.stringify(log)}, second + "\\n");
if (v.fail) { process.stderr.write(v.fail); process.exit(1); }
process.stdout.write(Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join("\\n") : JSON.stringify(v));
`);
  chmodSync(bin, 0o755);
  const r = spawnSync("node", ["--import", CLOCK, script, "--repo", "acme/app", "12", "--head", B, "--mine", A, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, SHIP_GH: bin, SHIP_CI_POLL_SECONDS: "30" } });
  assert.equal(r.status, 0, r.stderr);
  return { ...JSON.parse(r.stdout), endedAt: Number(readFileSync(log, "utf8").trim().split("\n").at(-1)) };
}

test("cli: the grace period starts when the pushed head shows, not when the wait does", () => {
  const d = timed({ heads: [[0, A], [150, B]], runs: [[0, []], [180, [run("ci", "failure")]]] }, ["--no-required"]);
  assert.deepEqual([d.verdict, d.failing.map((c) => c.name)], ["red", ["ci"]]);
});

test("cli: failed reads don't use up the grace period", () => {
  const d = timed({ heads: [[0, { fail: "HTTP 503" }], [120, B]], runs: [[0, []], [150, [run("ci", "failure")]]] }, ["--no-required"]);
  assert.equal(d.verdict, "red");
});

test("cli: a head that shows too late for the grace period to pass is pending, not green", () => {
  const d = timed({ heads: [[0, A], [29 * 60, B]] }, ["--no-required"]);
  assert.deepEqual([d.verdict, d.failing, d.unfinished, d.missing, d.endedAt], ["pending", [], [], [], 1800]);
});

test("cli: no CI at all ends green 2 minutes after the head shows, at once or late", () => {
  const at = (heads) => { const d = timed({ heads }, ["--no-required"]); return [d.verdict, d.endedAt]; };
  assert.deepEqual(at([[0, B]]), ["green", 120]);
  assert.deepEqual(at([[0, A], [150, B]]), ["green", 270]);
});

// ship.yml, which land requires, puts these two on every pushed head within seconds.
const SHIP_RUNS = [run("gate", "success", { id: 8, suite: 8 }), run("dependabot", "skipped", { id: 9, suite: 8 })];

test("cli: with no required checks, finished checks don't cut the grace period short", () => {
  const failsLate = timed({ heads: [[0, B]], runs: [[0, SHIP_RUNS], [30, [...SHIP_RUNS, run("ci", "failure")]]] }, ["--no-required"]);
  assert.deepEqual([failsLate.verdict, failsLate.failing.map((c) => c.name), failsLate.endedAt], ["red", ["ci"], 30], "red doesn't wait");
  const noCi = timed({ heads: [[0, A], [150, B]], runs: [[0, SHIP_RUNS]] }, ["--no-required"]);
  assert.deepEqual([noCi.verdict, noCi.endedAt], ["green", 270]);
});

test("cli: a required check needs no grace period", () => {
  const d = timed({ heads: [[0, B]], runs: [[0, [run("ci")]]] }, ["--required", "ci"]);
  assert.deepEqual([d.verdict, d.endedAt], ["green", 0]);
});

test("cli: reads that fail as time runs out leave the last good read's answer", () => {
  for (const from of [1800, 1710]) {
    const d = timed({ heads: [[0, B]], runs: [[0, [run("ci", null)]], [from, { fail: "HTTP 503" }]] }, ["--required", "ci"]);
    assert.deepEqual([d.verdict, d.unfinished.map((c) => c.name), d.endedAt], ["pending", ["ci"], 1800]);
  }
});

test("cli: no read at all before time runs out is an error", () => {
  const r = cli(fakeGh(paths([B], [{ fail: "HTTP 503" }])), ["--required", "ci", "--minutes", "0.00001"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^wait-checks: .*HTTP 503/);
});

test("cli: out of time on a lagging head names no check, whatever the old one shows", () => {
  const d = timed({ heads: [[0, A]], runs: [[0, [run("web", null)]]] }, ["--required", "ci"]);
  assert.deepEqual([d.verdict, d.failing, d.unfinished, d.missing], ["pending", [], [], []]);
});

test("cli: the required checks must be said, even when there are none", () => {
  const gh = fakeGh(paths([B], [[]]));
  assert.match(cli(gh, []).stderr, /--required .* or --no-required/);
  assert.equal(cli(gh, ["--no-required", "--minutes", "0.001"]).json.verdict, "green");
  assert.equal(cli(gh, ["--required", "ci", "--no-required"]).status, 1);
  assert.equal(cli(gh, ["--required"]).status, 1);
  assert.equal(cli(gh, ["--required", "ship"]).status, 1, "ship is never waited for");
  assert.equal(cli(gh, ["--reqired", "ci"]).status, 1, "an unknown flag is an error");
  assert.equal(cli(gh, ["--required", "ci", "--mine", "abc"]).status, 1);
  assert.equal(cli(gh, ["--required", "ci", "--minutes", "x"]).status, 1);
});

const commit = (gh, args = []) => {
  const r = spawnSync("node", [script, "--repo", "acme/app", "--commit", B, ...args], { encoding: "utf8", timeout: 20_000, env: { ...process.env, SHIP_GH: gh.bin, SHIP_CI_POLL_SECONDS: "0" } });
  return { ...r, json: r.status === 0 ? JSON.parse(r.stdout) : null };
};

test("cli --commit: each check by name, judged by the runs that count", () => {
  const later = { id: 2, suite: 2, started_at: "2026-12-22T10:05:00Z" };
  const gh = fakeGh(paths([], [[
    run("ci"), run("ci", "skipped", later),
    run("test", "failure"), run("test", "success", later),
    run("lint", "cancelled"), run("lint", "success", later),
    run("web", "cancelled"),
    run("e2e"), run("e2e", null, later),
    run("docs", "failure"), run("docs", null, later),
  ]], [[status("ship", "pending"), status("Vercel", "failure"), status("Netlify", "error")]]));
  const r = commit(gh);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.commit, B);
  assert.deepEqual(Object.fromEntries(r.json.checks.map((c) => [c.name, c.state])),
    { ci: "passed", test: "failed", lint: "passed", web: "failed", e2e: "unfinished", docs: "failed", Vercel: "failed", Netlify: "failed" }, "a Vercel deployment is listed too: it may be a required one");
  assert.equal(r.json.checks.length, 8, "one entry per name");
  assert.ok(!gh.calls().some((c) => c.some((a) => a.includes("/pulls/"))), "it reads no PR");
  for (const c of gh.calls()) assert.ok(c.includes("--jq"), `projected: ${c.join(" ")}`);
});

test("cli --commit: retries a failed read, then fails with gh's error", () => {
  assert.deepEqual(commit(fakeGh(paths([], [{ fail: "HTTP 503" }, []]))).json.checks, []);
  const r = commit(fakeGh(paths([], [{ fail: "HTTP 503" }])));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^wait-checks: .*HTTP 503/);
});

test("cli --commit: gives up on GitHub well inside a foreground call's 2 minutes", () => {
  const bin = join(mkdtempSync(join(tmpdir(), "wait-checks-")), "gh");
  writeFileSync(bin, '#!/bin/sh\necho "HTTP 503 at second $FAKE_SECOND" >&2\nexit 1\n');
  chmodSync(bin, 0o755);
  const r = spawnSync("node", ["--import", CLOCK, script, "--repo", "acme/app", "--commit", B], { encoding: "utf8", timeout: 20_000, env: { ...process.env, SHIP_GH: bin, SHIP_CI_POLL_SECONDS: "30" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP 503 at second 20$/m);
});

test("cli --commit: takes only --repo beside it", () => {
  const gh = fakeGh(paths([B], [[run("ci")]]));
  for (const extra of [["12"], ["--head", B], ["--required", "ci"], ["--no-required"], ["--mine", A], ["--minutes", "5"]]) assert.equal(commit(gh, extra).status, 1, extra[0]);
  assert.equal(spawnSync("node", [script, "--repo", "acme/app", "--commit", "abc"], { env: { ...process.env, SHIP_GH: gh.bin } }).status, 1);
});
