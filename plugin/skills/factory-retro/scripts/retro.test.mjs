// node --test plugin/skills/factory-retro/scripts/retro.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "retro.mjs");
const NOW = "2026-12-29T12:00:00Z";

// A gh stand-in. map: "<path with query>" (a GET), or "<METHOD> <path>" for a write → the REST response as GitHub sends it (before --jq), or
// { fail: "<stderr>" }. With --jq the response goes through jq, as gh does, so the script's projections
// are tested against GitHub's own shapes. With --paginate an array response is one page. Logs every call,
// with its method and the JSON it sent with --input -.
function fakeGh(map) {
  const dir = mkdtempSync(join(tmpdir(), "retro-gh-"));
  const mapFile = join(dir, "map.json");
  const log = join(dir, "log");
  writeFileSync(mapFile, JSON.stringify(map));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const { spawnSync } = require("child_process");
const args = process.argv.slice(2);
const path = args.find((a) => a.startsWith("repos/"));
const x = args.indexOf("-X");
const method = x < 0 ? "GET" : args[x + 1];
const input = args.includes("--input") ? fs.readFileSync(0, "utf8") : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, path, args, input }) + "\\n");
const map = JSON.parse(fs.readFileSync(${JSON.stringify(mapFile)}, "utf8"));
const key = method === "GET" ? path : method + " " + path;
const v = Object.hasOwn(map, key) ? map[key] : { fail: "gh: Not Found (HTTP 404)" };
if (v && v.fail) { process.stderr.write(v.fail + "\\n"); process.exit(1); }
const jq = args.indexOf("--jq");
if (jq < 0) { process.stdout.write(JSON.stringify(v)); process.exit(0); }
const r = spawnSync("jq", ["-r", args[jq + 1]], { input: JSON.stringify(v), encoding: "utf8" });
if (r.status !== 0) { process.stderr.write("jq: " + r.stderr); process.exit(1); }
process.stdout.write(r.stdout);
`);
  chmodSync(bin, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { bin, calls };
}

const run = (gh, ...argv) => spawnSync("node", [script, ...argv], { encoding: "utf8", env: { ...process.env, SHIP_GH: gh.bin } });
const collect = (gh, ...repos) => run(gh, "collect", "--now", NOW, ...repos);

// A pull request as GET repos/{r}/pulls returns it (the fields the script reads).
function pr(repo, number, { body = "", merged = "2026-12-20T10:00:00Z", closed = merged, title = `PR ${number}`, ref = `spec/${number + 100}-x`, fork = null, created = "2026-12-19T10:00:00Z" } = {}) {
  return {
    number, title, state: "closed", body, created_at: created, closed_at: closed, merged_at: merged, updated_at: closed,
    user: { login: "claude" },
    head: { ref, sha: `sha${number}`, repo: { full_name: fork ?? repo } },
    base: { ref: "main", repo: { full_name: repo } },
  };
}

const listPath = (repo, page = 1) => `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`;
const commentsPath = (repo, n) => `repos/${repo}/issues/${n}/comments?per_page=100`;
const runsPath = (repo, ref) => `repos/${repo}/actions/runs?branch=${encodeURIComponent(ref)}&status=failure&per_page=100`;

// The map for one repo's PRs: the list (one page, then an empty one), and empty comments and CI for each.
function repoMap(repo, prs, extra = {}) {
  const map = { [listPath(repo)]: prs, [listPath(repo, 2)]: [] };
  for (const p of prs) {
    map[commentsPath(repo, p.number)] = [];
    const spec = /^(?:spec|fix|ship)\/(\d+)/.exec(p.head.ref)?.[1];
    if (spec) map[commentsPath(repo, Number(spec))] = [];
    map[runsPath(repo, p.head.ref)] = { total_count: 0, workflow_runs: [] };
  }
  return { ...map, ...extra };
}

const notes = (...lines) => ["<!-- build:notes:start -->", "## Environment notes", ...lines.map((l) => `- ${l}`), "<!-- build:notes:end -->"].join("\n");

const fullDir = (stdout) => /^Full text: (.+)\/full\.json$/m.exec(stdout)?.[1];

test("collect: a factory PR's notes are in the digest, routine lines dropped", () => {
  const body = `Closes #120\n\nSummary.\n\n${notes("environment check passed: `node -v`", "origin/HEAD missing; took main")}\n`;
  const gh = fakeGh(repoMap("acme/app", [pr("acme/app", 20, { body })]));
  const out = collect(gh, "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^## acme\/app#20 PR 20 \(merged 2026-12-20\)$/m);
  assert.match(out.stdout, /origin\/HEAD missing; took main/);
  assert.doesNotMatch(out.stdout, /environment check passed/);
});

const day = (d, h = 10) => `2026-12-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`;
const review = (...lines) => ["<!-- pr-review:start -->", "## Review", "", ...lines, "<!-- pr-review:end -->"].join("\n");
const sections = (stdout) => [...stdout.matchAll(/^## (\S+#\d+) /gm)].map((m) => m[1]);

test("collect: the window is the last 20 factory PRs over all repos together, when 14 days hold fewer", () => {
  // 24 factory PRs, one a day from 28 Dec back to 5 Dec, alternating between two repos: 14 days (from 15 Dec 12:00) hold 13.
  const a = [], b = [];
  for (let i = 0; i < 24; i++) (i % 2 ? b : a).push(pr(i % 2 ? "acme/b" : "acme/a", 100 + i, { body: notes(`note ${i}`), merged: day(28 - i) }));
  // A factory PR closed without merging inside the window, one before it, and a closed PR that isn't a factory PR.
  a.push(pr("acme/a", 300, { body: notes("x"), merged: null, closed: day(20) }));
  a.push(pr("acme/a", 301, { body: notes("x"), merged: null, closed: day(1) }));
  b.push(pr("acme/b", 302, { body: "no blocks", merged: null, closed: day(21) }));
  const gh = fakeGh({ ...repoMap("acme/a", a), ...repoMap("acme/b", b) });
  const out = collect(gh, "acme/a", "acme/b");
  assert.equal(out.status, 0, out.stderr);
  const got = sections(out.stdout);
  assert.equal(got.length, 20);
  assert.equal(got[0], "acme/a#100");
  assert.equal(got.at(-1), "acme/b#119");
  assert.match(out.stdout, /^Window: the last 20 factory PRs, merged 2026-12-09 to 2026-12-28, over acme\/a, acme\/b$/m);
  assert.match(out.stdout, /^Closed without merging in that window: 1 factory PR, not read\.$/m);
});

test("collect: the window is the last 14 days when they hold more than 20 factory PRs", () => {
  const a = [];
  for (let i = 0; i < 30; i++) a.push(pr("acme/a", 100 + i, { body: notes(`note ${i}`), merged: day(28 - Math.floor(i / 2), i % 2 ? 9 : 11) }));
  const gh = fakeGh(repoMap("acme/a", a));
  const out = collect(gh, "acme/a");
  assert.equal(out.status, 0, out.stderr);
  // 28 Dec down to 16 Dec, two a day: 26 PRs.
  assert.equal(sections(out.stdout).length, 26);
  assert.match(out.stdout, /^Window: the last 14 days, 26 factory PRs merged 2026-12-16 to 2026-12-28, over acme\/a$/m);
  assert.match(out.stdout, /^Closed without merging in that window: none\.$/m);
});

test("collect: a fork's PR is not a factory PR, nor is one without a block", () => {
  const prs = [
    pr("acme/a", 1, { body: notes("from a fork"), fork: "stranger/a" }),
    pr("acme/a", 2, { body: "Plain description" }),
    pr("acme/a", 3, { body: review("**Approve.** fine", "<sub>pr-review · head `abcdef0`</sub>") }),
  ];
  prs[0].head.repo = { full_name: "stranger/a" };
  const out = collect(fakeGh(repoMap("acme/a", prs)), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(sections(out.stdout), ["acme/a#3"]);
  assert.doesNotMatch(out.stdout, /from a fork/);
});

// A description as build-spec and pr-review leave it (formats from build-spec.mjs renderCost and render-report.py render_pr).
const costJson = (sessions) => `<!-- build:cost ${JSON.stringify({ sessions }).replace(/--/g, "-\\u002d")} -->`;
const fullBody = [
  "Closes #150", "", "Summary.", "",
  "<!-- build:decisions:start -->", "## Decisions made during the build", "",
  "- D1: **Kept one table** — fewer joins", "  - b: two tables — clearer", "- **Retried the fetch once.** It times out on cold starts.",
  "", "### After the hands-on test", "", "- The empty state needed a hint", "<!-- build:decisions:end -->", "",
  notes("tests failed on first run: missing fixture"), "",
  "<!-- build:cost:start -->", "## Build cost", "- **Total:** $4.10 over 2 sessions", "- build, 2026-12-19: $3.00 (start $0.50, build $2.00, review $0.50)",
  costJson([
    { session: "s1", mode: "build", date: "2026-12-19", usd: 3, turns: 40, cold_writes: 2, phases: { start: { usd: 0.5 }, build: { usd: 2 }, review: { usd: 0.5 } }, agents: {} },
    { session: "s2", mode: "fix", date: "2026-12-20", usd: 1.1, phases: { "fix-1": { usd: 1.1 } }, agents: {} },
    { session: "s3", mode: "adjust", date: "2026-12-20", usd: null, reason: "count failed" },
  ]),
  "<!-- build:cost:end -->", "",
  "## Stuck", "", "Question: which store?", "- **A** Postgres", "",
  review(
    "**Changes requested.** 1 to fix before merge · 3 smaller improvements · CI green", "",
    "### Risks", "", "- None found: no migration.", "",
    "### Fix before merge", "", "- **The retry hides a real outage** (major): it never reports the second failure.", "",
    "<details><summary>Worth fixing later (3)</summary>", "",
    "- **Tests:** No test covers the timeout; The fixture is shared", "- **Polish:** A comment is stale", "", "</details>", "",
    "<sub>pr-review · head `abcdef0` · 2026-12-20 10:00 UTC · reviewers: quality</sub>", ""),
].join("\n");

const fullOf = (stdout) => JSON.parse(readFileSync(join(fullDir(stdout), "full.json"), "utf8"));

test("collect: each block of a factory PR, where present", () => {
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 7, { body: fullBody })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  const s = out.stdout;
  assert.match(s, /^### After the hands-on test\n- The empty state needed a hint$/m);
  assert.match(s, /^### Notes\n- tests failed on first run: missing fixture$/m);
  assert.match(s, /^### Cost\n- build 2026-12-19: \$3\.00 \(start \$0\.50, build \$2\.00, review \$0\.50\)\n- fix 2026-12-20: \$1\.10 \(fix-1 \$1\.10\)\n- adjust 2026-12-20: cost not reported \(count failed\)$/m);
  assert.match(s, /^### Stuck\nQuestion: which store\?\n- \*\*A\*\* Postgres$/m);
  assert.match(s, /^### Fix before merge\n- \*\*The retry hides a real outage\*\* \(major\): it never reports the second failure\.$/m);
  assert.match(s, /^### Worth fixing later\n- \*\*Tests:\*\* No test covers the timeout; The fixture is shared\n- \*\*Polish:\*\* A comment is stale$/m);
});

test("collect: the decisions are left out of the digest, which says so, and count still finds them in the full text", () => {
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 7, { body: fullBody })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Each PR's decisions are left out; the full text holds them\.$/m);
  assert.doesNotMatch(out.stdout, /### Decisions|Kept one table|Retried the fetch/);
  assert.match(out.stdout, /^### After the hands-on test\n- The empty state needed a hint$/m);
  assert.deepEqual(fullOf(out.stdout).prs[0].recorded.decisions,
    ["D1: Kept one table — fewer joins\n  b: two tables — clearer", "Retried the fetch once. It times out on cold starts."]);
  const counted = run(fakeGh({}), "count", "--full", join(fullDir(out.stdout), "full.json"), "--repo", "acme/a", "--block", "decisions", "--phrase", "kept one table");
  assert.equal(counted.status, 0, counted.stderr);
  assert.deepEqual(JSON.parse(counted.stdout).prs, [7]);
});

test("collect: a missing or malformed block is skipped, never an error, and the others are read", () => {
  const body = [
    "<!-- build:notes:start -->", "## Environment notes", "- an unended note",
    "<!-- build:decisions:start -->", "- **A choice** with --> inside it", "<!-- build:decisions:end -->",
    "<!-- build:cost:start -->", '<!-- build:cost {"sessions": [ --> -->', "<!-- build:cost:end -->",
    "<!-- pr-review:start -->", "## Review", "### Fix before merge", "- **A --> B** (minor): arrows",
  ].join("\n");
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 8, { body })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(sections(out.stdout), ["acme/a#8"]);
  assert.deepEqual(fullOf(out.stdout).prs[0].recorded.decisions, ["A choice with --> inside it"]);
  assert.doesNotMatch(out.stdout, /an unended note|### Notes|### Cost|### Fix before merge/);
});

const comment = (body, author_association = "OWNER", created_at = day(20)) => ({ id: 1, body, author_association, created_at, user: { login: "someone" } });
const ns = (json, line = "") => `<!-- night-shift ${JSON.stringify(json)} -->\n${line}`;

test("collect: night-shift and land records on the PR and its spec, from trusted authors only", () => {
  const p = pr("acme/a", 9, { body: notes("n"), ref: "spec/150-thing" });
  const gh = fakeGh(repoMap("acme/a", [p], {
    [commentsPath("acme/a", 9)]: [
      comment('<!-- land {"status":"stopped","reason":"check","check":"test","fixes":2} -->\nland: stopped', "MEMBER", day(21)),
      comment('<!-- land {"status":"merged-in","sha":"abc"} -->', "OWNER", day(21, 11)),
      comment('<!-- land {"status":"stopped","reason":"forged by a stranger"} -->', "NONE", day(21, 12)),
      comment("just a comment", "OWNER"),
    ],
    [commentsPath("acme/a", 150)]: [
      comment(ns({ status: "dispatched", session: "s1" }), "OWNER", day(19)),
      comment(ns({ status: "stuck", reason: "tests --> red", rounds: 0, tokens: { big: 1 } }, "night-shift: stuck"), "COLLABORATOR", day(19, 12)),
      comment(ns({ status: "stuck", reason: "untrusted marker" }), "CONTRIBUTOR", day(19, 13)),
    ],
  }));
  const out = collect(gh, "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^### Records\n- spec #150 night-shift 2026-12-19: stuck — tests --> red\n- PR land 2026-12-21: stopped — check, check: test, fixes: 2$/m);
  assert.doesNotMatch(out.stdout, /forged|untrusted marker|dispatched|merged-in|tokens/);
});

test("collect: the failed CI jobs by name and step, from the runs while the PR was open", () => {
  const p = pr("acme/a", 10, { body: notes("n"), ref: "spec/160-x", created: day(18), merged: day(20) });
  const run = (id, created_at) => ({ id, name: "CI", created_at, head_branch: "spec/160-x", conclusion: "failure" });
  const job = (name, steps) => ({ name, conclusion: "failure", steps: steps.map(([n, c]) => ({ name: n, conclusion: c })) });
  const gh = fakeGh(repoMap("acme/a", [p], {
    [runsPath("acme/a", "spec/160-x")]: { total_count: 3, workflow_runs: [run(1, day(19)), run(2, day(19, 12)), run(3, day(10))] },
    "repos/acme/a/actions/runs/1/jobs?per_page=100": { jobs: [job("check", [["Checkout", "success"], ["Node tests", "failure"]]), { name: "lint", conclusion: "success", steps: [] }] },
    "repos/acme/a/actions/runs/2/jobs?per_page=100": { jobs: [job("check", [["Node tests", "failure"]])] },
  }));
  const out = collect(gh, "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^### Failed CI\n- CI \/ check: step "Node tests" \(2 runs\)$/m);
  assert.ok(!gh.calls().some((c) => c.path.includes("runs/3/")), "a run from before the PR opened isn't read");
});

test("collect: a repo that can't be read is named as not read, and the others are still read", () => {
  const gh = fakeGh({ ...repoMap("acme/a", [pr("acme/a", 1, { body: notes("n") })]), [listPath("acme/secret")]: { fail: "gh: Not Found (HTTP 404)" } });
  const out = collect(gh, "acme/secret", "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Not read: acme\/secret \(gh: Not Found \(HTTP 404\)\)$/m);
  assert.deepEqual(sections(out.stdout), ["acme/a#1"]);
  assert.match(out.stdout, /over acme\/a$/m);
});

const polish = (i, size) => review("**Approve.** ok", "", "<details><summary>Worth fixing later (1)</summary>", "",
  `- **Tests:** keep me ${i}`, `- **Polish:** polish-${i} ${"p".repeat(size)}`, "", "</details>", "", "<sub>pr-review · head `abcdef0`</sub>");
const bigPrs = (noteSize, polishSize) => Array.from({ length: 20 }, (_, i) =>
  pr("acme/a", 100 + i, { title: `Change ${i}`, merged: day(28 - i), body: `${notes(`note-${i} ${"n".repeat(noteSize)}`)}\n${polish(i, polishSize)}` }));

test("collect: over 200,000 characters, Polish findings go first, and the digest says so; the full text keeps them", () => {
  const out = collect(fakeGh(repoMap("acme/a", bigPrs(200, 11000))), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.length <= 200_000, String(out.stdout.length));
  assert.equal(sections(out.stdout).length, 20);
  assert.doesNotMatch(out.stdout, /polish-\d/);
  assert.match(out.stdout, /keep me 19/);
  assert.match(out.stdout, /^Left out to stay under 200,000 characters: 20 Polish findings\.$/m);
  const full = JSON.parse(readFileSync(join(fullDir(out.stdout), "full.json"), "utf8"));
  assert.equal(full.prs.length, 20);
  assert.match(full.prs[0].recorded.worthFixingLater[1], /^\*\*Polish:\*\* polish-0 p{11000}$/);
});

test("collect: still over, the oldest PRs go next, named in the digest", () => {
  const out = collect(fakeGh(repoMap("acme/a", bigPrs(12000, 100))), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.length <= 200_000, String(out.stdout.length));
  const kept = sections(out.stdout);
  assert.ok(kept.length >= 12 && kept.length < 20, kept.join(" "));
  assert.equal(kept[0], "acme/a#100");
  const dropped = Array.from({ length: 20 - kept.length }, (_, i) => `acme/a#${100 + kept.length + i}`);
  assert.match(out.stdout, new RegExp(`^Left out to stay under 200,000 characters: 20 Polish findings; the ${dropped.length} oldest PRs: ${dropped.join(", ")}\\.$`, "m"));
});

test("collect: the full text is saved untrimmed in the run's own folder under the temporary folder, routine lines kept", () => {
  const body = notes("environment check passed: `node -v`", "real note");
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 5, { body })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  const dir = fullDir(out.stdout);
  assert.ok(realpathSync(dir).startsWith(realpathSync(tmpdir())), dir);
  const full = JSON.parse(readFileSync(join(dir, "full.json"), "utf8"));
  assert.deepEqual(full.repos, ["acme/a"]);
  assert.deepEqual(full.prs[0].recorded.notes, ["environment check passed: `node -v`", "real note"]);
  assert.equal(full.prs[0].repo, "acme/a");
  assert.equal(full.prs[0].number, 5);
  assert.equal(readFileSync(join(dir, "digest.md"), "utf8"), out.stdout);
});

// ---- spent

const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } };
const msg = (id, model) => JSON.stringify({ type: "assistant", gitBranch: "main", cwd: "/w", message: { id, model, usage, content: [] } });

function transcripts() {
  const projects = mkdtempSync(join(tmpdir(), "retro-projects-"));
  const dir = join(projects, "-home-user-repo");
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  writeFileSync(join(dir, "s1.jsonl"), [msg("m1", "claude-opus-5-5"), msg("m1", "claude-opus-5-5"), msg("m2", "claude-mystery-9"), '{"type":"user"}'].join("\n"));
  writeFileSync(join(dir, "s1", "subagents", "agent-a.jsonl"), msg("a1", "claude-opus-5-5"));
  writeFileSync(join(dir, "other.jsonl"), msg("o1", "claude-opus-5-5"));
  return projects;
}

test("spent: the session's cost so far in USD, its subagents included; a model with no price is named, not counted as 0", () => {
  const out = spawnSync("node", [script, "spent", "--session", "s1", "--projects", transcripts()], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  // Each message at claude-opus-5-5's prices (prices.json: in 4, out 20, cache read 0.20, 5m write 5, 1h write 8 per million):
  // 10*4 + 100*20 + 1000*0.2 + 20*5 + 30*8 = 2580 per million, twice.
  assert.deepEqual(JSON.parse(out.stdout), { session: "s1", usd: 0.0052, unpriced: ["claude-mystery-9"] });
});

test("spent: a session with no transcript is an error, never 0", () => {
  const out = spawnSync("node", [script, "spent", "--session", "nope", "--projects", transcripts()], { encoding: "utf8" });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^retro: no transcript found for session nope/);
});

// ---- the tally: setup, tally, record

const repoPath = (repo) => `repos/${repo}`;
const visibility = (repos) => Object.fromEntries(Object.entries(repos).map(([r, priv]) => [repoPath(r), { full_name: r, private: priv }]));
const issuePath = (repo, n) => `repos/${repo}/issues/${n}`;
// A tally issue as GET repos/{r}/issues/{n} returns it, its body holding the tally's marker as written by hand.
const tallyIssue = (tally, { before = "Factory retro's memory.\n\n", after = "\n" } = {}) =>
  ({ number: 7, title: "Factory retro", body: `${before}<!-- factory-retro-tally ${JSON.stringify(tally)} -->${after}`, html_url: "https://github.com/acme/home/issues/7" });
const TALLY_MARK = /<!-- factory-retro-tally ([\s\S]*?) -->/;
const tallyOf = (body) => JSON.parse(TALLY_MARK.exec(body)[1]);
const writes = (gh) => gh.calls().filter((c) => c.method !== "GET");

test("setup: creates the Factory retro issue in the home repo, holding an empty tally of the covered repos", () => {
  const gh = fakeGh({ ...visibility({ "acme/home": true, "acme/a": true, "acme/b": false }),
    "POST repos/acme/home/issues": { number: 7, html_url: "https://github.com/acme/home/issues/7" } });
  const out = run(gh, "setup", "--home", "acme/home", "acme/a", "acme/b");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { home: "acme/home", issue: 7, url: "https://github.com/acme/home/issues/7", repos: ["acme/a", "acme/b"], fixes: 0, declined: 0 });
  const [post] = writes(gh);
  assert.equal(post.path, "repos/acme/home/issues");
  const sent = JSON.parse(post.input);
  assert.equal(sent.title, "Factory retro");
  assert.deepEqual(tallyOf(sent.body), { version: 1, repos: ["acme/a", "acme/b"], lastStartedAt: null, fixes: [], declined: [] });
});

test("setup: refuses a public home repo when a covered repo is private, and writes nothing", () => {
  const gh = fakeGh({ ...visibility({ "acme/home": false, "acme/a": false, "acme/secret": true }), "POST repos/acme/home/issues": { number: 7 } });
  const out = run(gh, "setup", "--home", "acme/home", "acme/a", "acme/secret");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^retro: acme\/home is public and acme\/secret is private/);
  assert.deepEqual(writes(gh), []);
});

test("setup: a public home repo is fine when every covered repo is public", () => {
  const gh = fakeGh({ ...visibility({ "acme/home": false, "acme/a": false }), "POST repos/acme/home/issues": { number: 3, html_url: "u" } });
  const out = run(gh, "setup", "--home", "acme/home", "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).issue, 3);
});

test("setup: a repo whose visibility can't be read is an error, nothing written", () => {
  const gh = fakeGh({ ...visibility({ "acme/home": true }), "POST repos/acme/home/issues": { number: 3 } });
  const out = run(gh, "setup", "--home", "acme/home", "acme/gone");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /acme\/gone/);
  assert.deepEqual(writes(gh), []);
});

const FIX = { id: 1, repo: "acme/a", cause: "scripts/x.mjs:12", problem: "The check --> fails.", phrases: ["origin/HEAD missing"], block: "notes",
  before: { matched: 20, of: 22, from: "2026-12-01", to: "2026-12-14" }, pr: { repo: "acme/a", number: 50 }, accepted: "2026-12-15", verdict: null, helped: 0 };
const DECLINED = { repo: "acme/a", cause: "skills/y/SKILL.md:40", date: "2026-12-15" };

test("setup: run again on its issue, it keeps the tally's records and the text around it, and only changes the repos", () => {
  const old = { version: 1, repos: ["acme/a"], lastStartedAt: "2026-12-15T09:00:00Z", fixes: [FIX], declined: [DECLINED] };
  const gh = fakeGh({ ...visibility({ "acme/home": true, "acme/a": true, "acme/b": true }), [issuePath("acme/home", 7)]: tallyIssue(old, { before: "Hand-written intro.\n\n" }),
    "PATCH repos/acme/home/issues/7": { number: 7, html_url: "https://github.com/acme/home/issues/7" } });
  const out = run(gh, "setup", "--home", "acme/home", "--issue", "7", "acme/a", "acme/b");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { home: "acme/home", issue: 7, url: "https://github.com/acme/home/issues/7", repos: ["acme/a", "acme/b"], fixes: 1, declined: 1 });
  const w = writes(gh);
  assert.equal(w.length, 1);
  assert.equal(w[0].path, "repos/acme/home/issues/7");
  const body = JSON.parse(w[0].input).body;
  assert.ok(body.startsWith("Hand-written intro.\n\n"), body);
  assert.deepEqual(tallyOf(body), { ...old, repos: ["acme/a", "acme/b"] });
  assert.ok(!gh.calls().some((c) => c.path.includes("/comments")), "the issue's comments are never read");
});

test("setup: run again on an issue without a readable tally refuses, so no record is lost", () => {
  const gh = fakeGh({ ...visibility({ "acme/home": true, "acme/a": true }), [issuePath("acme/home", 7)]: { number: 7, body: "<!-- factory-retro-tally {broken -->" },
    "PATCH repos/acme/home/issues/7": { number: 7 } });
  const out = run(gh, "setup", "--home", "acme/home", "--issue", "7", "acme/a");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^retro: acme\/home#7 holds no readable tally/);
  assert.deepEqual(writes(gh), []);
});

test("tally: prints the tally read from the issue by its number, a \"-->\" inside a string kept, its comments never read", () => {
  const t = { version: 1, repos: ["acme/a"], lastStartedAt: null, fixes: [FIX], declined: [] };
  const gh = fakeGh({ [issuePath("acme/home", 7)]: tallyIssue(t) });
  const out = run(gh, "tally", "acme/home#7");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), t);
  assert.deepEqual(gh.calls().map((c) => c.path), ["repos/acme/home/issues/7"]);
});

test("tally: a body with no marker, or a pull request, holds no tally", () => {
  const gh = fakeGh({ [issuePath("acme/home", 7)]: { number: 7, body: "nothing here" }, [issuePath("acme/home", 8)]: { ...tallyIssue(emptyT()), pull_request: { url: "x" } } });
  for (const n of [7, 8]) {
    const out = run(gh, "tally", `acme/home#${n}`);
    assert.equal(out.status, 1);
    assert.match(out.stderr, new RegExp(`^retro: acme/home#${n} holds no readable tally`));
  }
});

function emptyT(over = {}) { return { version: 1, repos: ["acme/a"], lastStartedAt: null, fixes: [], declined: [], ...over }; }

// A full.json as collect saves it: prs [{repo, number, merged_at, recorded}], recorded's blocks as given.
function fullJson(prs) {
  const dir = mkdtempSync(join(tmpdir(), "retro-full-"));
  const file = join(dir, "full.json");
  const blank = { notes: [], decisions: [], handsOn: [], cost: [], stuck: [], fixBeforeMerge: [], worthFixingLater: [], records: [], ci: [], unread: [] };
  writeFileSync(file, JSON.stringify({ repos: [...new Set(prs.map((p) => p.repo))], notRead: [], window: { kind: "count", from: "2026-12-01T00:00:00.000Z", closedUnmerged: 0 },
    prs: prs.map((p) => ({ title: `PR ${p.number}`, created_at: p.merged_at, head_ref: "x", ...p, recorded: { ...blank, ...p.recorded } })) }));
  return file;
}

test("count: PRs of one repo whose block holds a phrase, ignoring case, as plain text", () => {
  const file = fullJson([
    { repo: "acme/a", number: 1, merged_at: day(10), recorded: { notes: ["Origin/HEAD MISSING; took main"] } },
    { repo: "acme/a", number: 2, merged_at: day(11), recorded: { notes: ["fine"], ci: ["origin/head missing"] } },
    { repo: "acme/a", number: 3, merged_at: day(12), recorded: { notes: ["the a.c step"] } },
    { repo: "acme/a", number: 4, merged_at: day(13), recorded: { notes: ["the abc step"] } },
    { repo: "acme/b", number: 5, merged_at: day(14), recorded: { notes: ["origin/HEAD missing"] } },
  ]);
  const out = run(fakeGh({}), "count", "--full", file, "--repo", "acme/a", "--block", "notes", "--phrase", "origin/head missing", "--phrase", "a.c");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { repo: "acme/a", block: "notes", phrases: ["origin/head missing", "a.c"], matched: 2, of: 4, from: "2026-12-10", to: "2026-12-13", prs: [1, 3] });
});

test("count: an unknown block or an empty phrase is an error", () => {
  const file = fullJson([{ repo: "acme/a", number: 1, merged_at: day(10) }]);
  for (const args of [["--block", "everything", "--phrase", "x"], ["--block", "notes", "--phrase", "  "], ["--block", "notes"]]) {
    const out = run(fakeGh({}), "count", "--full", file, "--repo", "acme/a", ...args);
    assert.equal(out.status, 1, args.join(" "));
    assert.match(out.stderr, /^retro: /);
  }
});

// ---- compare

const prPath = (repo, n) => `repos/${repo}/pulls/${n}`;
// A fix on acme/a, its PR acme/a#50 merged on 15 Dec, searched for "origin/HEAD missing" in the notes, before 20 of 22
// unless given; and acme/a's factory PRs merged after it: `of` of them, the first `matched` with the phrase.
function compareMap({ matched, of, before = FIX.before, merged = day(15), extra = [] }) {
  const after = Array.from({ length: of }, (_, i) =>
    pr("acme/a", 200 + i, { merged: day(16 + Math.floor(i / 3), 8 + (i % 3)), body: notes(i < matched ? "ORIGIN/HEAD Missing again" : "all fine") }));
  const t = emptyT({ fixes: [{ ...FIX, before }] });
  return { [issuePath("acme/home", 7)]: tallyIssue(t), [prPath("acme/a", 50)]: { number: 50, merged_at: merged },
    ...repoMap("acme/a", [...after, ...extra]) };
}
const compare = (gh, ...args) => run(gh, "compare", "acme/home#7", "--now", NOW, ...args);
const verdicts = (out) => JSON.parse(out.stdout).fixes.map((f) => [f.verdict, f.line]);

test("compare: under 10 factory PRs since the fix's PR merged reads too early (9 after)", () => {
  const out = compare(fakeGh(compareMap({ matched: 1, of: 9 })));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(verdicts(out), [["too early", "acme/a scripts/x.mjs:12 (fix acme/a#50): before 20 of 22, after 1 of 9: too early"]]);
});

test("compare: from 10 PRs after, a rate that at least halved reads seen less often, never fixed", () => {
  const out = compare(fakeGh(compareMap({ matched: 1, of: 10 })));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(verdicts(out), [["seen less often", "acme/a scripts/x.mjs:12 (fix acme/a#50): before 20 of 22, after 1 of 10: seen less often"]]);
  const [f] = JSON.parse(out.stdout).fixes;
  assert.deepEqual(f.after, { matched: 1, of: 10, prs: [200] });
});

test("compare: a rate of exactly half reads seen less often; a little over half reads didn't help", () => {
  const half = compare(fakeGh(compareMap({ matched: 5, of: 10, before: { matched: 20, of: 20, from: "2026-12-01", to: "2026-12-14" } })));
  assert.equal(half.status, 0, half.stderr);
  assert.deepEqual(verdicts(half).map((v) => v[0]), ["seen less often"]);
  const over = compare(fakeGh(compareMap({ matched: 6, of: 10, before: { matched: 20, of: 20, from: "2026-12-01", to: "2026-12-14" } })));
  assert.deepEqual(verdicts(over), [["didn't help", "acme/a scripts/x.mjs:12 (fix acme/a#50): before 20 of 20, after 6 of 10: didn't help"]]);
});

test("compare: a fix whose PR hasn't merged reads not landed", () => {
  const out = compare(fakeGh(compareMap({ matched: 0, of: 12, merged: null })));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(verdicts(out), [["not landed", "acme/a scripts/x.mjs:12 (fix acme/a#50): before 20 of 22: not landed"]]);
});

test("compare: counts only the repo's factory PRs merged after the fix's PR, the full text collect saved used where it has them", () => {
  // Before the fix (and the fix's own PR) aren't counted; a PR collect saved is matched on its saved text, not reread.
  const extra = [pr("acme/a", 50, { merged: day(15), body: notes("origin/HEAD missing") }), pr("acme/a", 40, { merged: day(14), body: notes("origin/HEAD missing") })];
  const map = compareMap({ matched: 0, of: 10, extra });
  const file = fullJson([{ repo: "acme/a", number: 201, merged_at: day(16, 9), recorded: { notes: ["saved: origin/head missing"] } }]);
  const gh = fakeGh(map);
  const out = compare(gh, "--full", file);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).fixes[0].after, { matched: 1, of: 10, prs: [201] });
  assert.ok(!gh.calls().some((c) => c.path.includes("/comments")), "a body block needs no comment read");
  assert.deepEqual(writes(gh), [], "compare writes nothing");
});

test("compare: a fix searched in the records reads each PR's records, as collect does", () => {
  const map = compareMap({ matched: 0, of: 10 });
  map[commentsPath("acme/a", 200)] = [{ author_association: "OWNER", created_at: day(16, 12), body: '<!-- night-shift {"status":"failed","reason":"Stale lock"} -->' }];
  const t = emptyT({ fixes: [{ ...FIX, block: "records", phrases: ["stale lock"] }] });
  map[issuePath("acme/home", 7)] = tallyIssue(t);
  const out = compare(fakeGh(map));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).fixes[0].after, { matched: 1, of: 10, prs: [200] });
});

test("compare: a fix whose PR or repo can't be read says so, and the others are still compared", () => {
  const map = compareMap({ matched: 1, of: 10 });
  const t = emptyT({ fixes: [{ ...FIX, id: 1, pr: { repo: "acme/a", number: 99 } }, { ...FIX, id: 2 }] });
  map[issuePath("acme/home", 7)] = tallyIssue(t);
  const out = compare(fakeGh(map));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(verdicts(out).map((v) => v[0]), ["not read", "seen less often"]);
  assert.match(verdicts(out)[0][1], /: not read \(gh: Not Found \(HTTP 404\)\)$/);
});

// ---- record

const PATCH7 = "PATCH repos/acme/home/issues/7";
function recordRun(tally, input, { now = NOW } = {}) {
  const gh = fakeGh({ [issuePath("acme/home", 7)]: tallyIssue(tally, { before: "Intro.\n\n", after: "\nOutro.\n" }), [PATCH7]: { number: 7, html_url: "u" } });
  const dir = mkdtempSync(join(tmpdir(), "retro-in-"));
  writeFileSync(join(dir, "in.json"), JSON.stringify(input));
  const out = run(gh, "record", "acme/home#7", "--input", join(dir, "in.json"), "--now", now);
  const w = writes(gh);
  return { out, gh, writes: w, body: w[0] && JSON.parse(w[0].input).body };
}
const STARTED = "2026-12-29T11:00:00Z";
const newFix = { repo: "acme/a", cause: "scripts/x.mjs:12", problem: "The check --> fails.", phrases: ["origin/HEAD missing"], block: "notes", pr: { repo: "grimfeld/swe-factory", number: 900 } };

test("record: an accepted fix is stored with its phrases, its before count from the full text and its PR; a declined one with its cause", () => {
  const full = fullJson([
    { repo: "acme/a", number: 1, merged_at: day(10), recorded: { notes: ["origin/head missing"] } },
    { repo: "acme/a", number: 2, merged_at: day(12), recorded: { notes: ["fine"] } },
    { repo: "acme/a", number: 3, merged_at: day(20), recorded: { notes: ["ORIGIN/HEAD MISSING"] } },
  ]);
  const r = recordRun(emptyT({ fixes: [{ ...FIX, id: 4 }] }), { startedAt: STARTED, full, fixes: [newFix], declined: [{ repo: "acme/a", cause: "skills/y/SKILL.md:40" }] });
  assert.equal(r.out.status, 0, r.out.stderr);
  assert.equal(r.writes.length, 1, "one write, with all of the run's changes");
  assert.ok(r.body.startsWith("Intro.\n\n") && r.body.endsWith("\nOutro.\n"), r.body);
  assert.equal(r.body.split("-->").length, 2, "the problem's \"-->\" is escaped: only the marker's end is left");
  const t = tallyOf(r.body);
  assert.equal(t.lastStartedAt, STARTED);
  assert.deepEqual(t.fixes[1], { id: 5, ...newFix, before: { matched: 2, of: 3, from: "2026-12-10", to: "2026-12-20" }, accepted: "2026-12-29", verdict: null, helped: 0 });
  assert.deepEqual(t.declined, [{ repo: "acme/a", cause: "skills/y/SKILL.md:40", date: "2026-12-29" }]);
  assert.deepEqual(JSON.parse(r.out.stdout), { issue: "acme/home#7", added: [5], dropped: [], declinedAdded: 1, declinedDropped: 0, fixes: 2, declined: 1 });
});

test("record: compare's verdicts are written with the run; a fix that helped in two retros in a row is dropped", () => {
  const fixes = [{ ...FIX, id: 1, helped: 1 }, { ...FIX, id: 2, helped: 0 }, { ...FIX, id: 3, helped: 1 }, { ...FIX, id: 4, helped: 1, verdict: "seen less often" }];
  const compared = { fixes: [{ id: 1, verdict: "seen less often" }, { id: 2, verdict: "seen less often" }, { id: 3, verdict: "didn't help" }, { id: 4, verdict: "not read" }] };
  const r = recordRun(emptyT({ fixes }), { startedAt: STARTED, compare: compared });
  assert.equal(r.out.status, 0, r.out.stderr);
  const t = tallyOf(r.body);
  assert.deepEqual(t.fixes.map((f) => [f.id, f.verdict, f.helped]), [[2, "seen less often", 1], [3, "didn't help", 0], [4, "seen less often", 1]]);
  assert.deepEqual(JSON.parse(r.out.stdout).dropped, [1]);
});

test("record: a fix the owner chose to remove goes; a declined entry goes after 60 days, not at 60", () => {
  const declined = [{ ...DECLINED, cause: "old", date: "2026-10-29" }, { ...DECLINED, cause: "sixty", date: "2026-10-30" }];
  const r = recordRun(emptyT({ fixes: [{ ...FIX, id: 1 }, { ...FIX, id: 2 }], declined }), { startedAt: STARTED, remove: [1] });
  assert.equal(r.out.status, 0, r.out.stderr);
  const t = tallyOf(r.body);
  assert.deepEqual(t.fixes.map((f) => f.id), [2]);
  assert.deepEqual(t.declined.map((d) => d.cause), ["sixty"]);
});

test("record: the tally keeps at most 20 fixes and 20 declined, the oldest going first", () => {
  const fixes = Array.from({ length: 20 }, (_, i) => ({ ...FIX, id: i + 1 }));
  const declined = Array.from({ length: 20 }, (_, i) => ({ ...DECLINED, cause: `c${i}`, date: day(1 + i) }));
  const full = fullJson([{ repo: "acme/a", number: 1, merged_at: day(10), recorded: { notes: ["origin/head missing"] } }]);
  const r = recordRun(emptyT({ fixes, declined }), { startedAt: STARTED, full, fixes: [newFix], declined: [{ repo: "acme/a", cause: "new" }] });
  assert.equal(r.out.status, 0, r.out.stderr);
  const t = tallyOf(r.body);
  assert.equal(t.fixes.length, 20);
  assert.equal(t.fixes[0].id, 2);
  assert.equal(t.fixes.at(-1).id, 21);
  assert.equal(t.declined.length, 20);
  assert.equal(t.declined[0].cause, "c1");
  assert.equal(t.declined.at(-1).cause, "new");
});

test("record: input it can't use is refused and nothing is written", () => {
  const full = fullJson([{ repo: "acme/a", number: 1, merged_at: day(10) }]);
  for (const input of [
    { full, fixes: [newFix] }, // no startedAt
    { startedAt: STARTED, fixes: [newFix] }, // no full text to count "before" in
    { startedAt: STARTED, full, fixes: [{ ...newFix, phrases: [] }] },
    { startedAt: STARTED, full, fixes: [{ ...newFix, block: "everything" }] },
    { startedAt: STARTED, full, fixes: [{ ...newFix, pr: { repo: "acme/a" } }] },
    { startedAt: STARTED, full, fixes: [{ ...newFix, repo: "acme/b" }] }, // no PR of acme/b in the full text
    { startedAt: STARTED, declined: [{ repo: "acme/a" }] },
  ]) {
    const r = recordRun(emptyT(), input);
    assert.equal(r.out.status, 1, JSON.stringify(input));
    assert.match(r.out.stderr, /^retro: /);
    assert.deepEqual(r.writes, []);
  }
});

// ---- guard

function guardRun(text, { to = "grimfeld/swe-factory", vis = {}, files = null } = {}) {
  const gh = fakeGh({ [issuePath("acme/home", 7)]: tallyIssue(emptyT({ repos: ["acme/secret-app", "acme/open", "Acme/Vault"] })),
    ...visibility({ "grimfeld/swe-factory": false, "acme/secret-app": true, "acme/open": false, "acme/vault": true, "acme/home": true, ...vis }) });
  const args = ["guard", "--to", to, "--tally", "acme/home#7"];
  if (files) {
    const dir = mkdtempSync(join(tmpdir(), "retro-guard-"));
    files.forEach((t, i) => { writeFileSync(join(dir, `f${i}`), t); args.push("--file", join(dir, `f${i}`)); });
  }
  const out = spawnSync("node", [script, ...args], { encoding: "utf8", input: text ?? "", env: { ...process.env, SHIP_GH: gh.bin } });
  return { out, gh };
}

test("guard: text bound for a public repo naming a covered private repo is refused, by full name or bare name, any case", () => {
  for (const text of ["Seen in ACME/Secret-App#12 and others.", "See https://github.com/acme/secret-app/pull/3", "the secret-app build.", "diff --git a/x b/x\n+ vault: 1\n"]) {
    const { out } = guardRun(text);
    assert.equal(out.status, 2, text);
    assert.match(out.stderr, /^retro: refused: text bound for public grimfeld\/swe-factory names private (acme\/secret-app|Acme\/Vault)/, text);
  }
});

test("guard: text naming only public repos, or a longer word holding a private name, passes", () => {
  const { out } = guardRun("Seen in acme/open#4; the secret-apps folder; vaults; my-vault-2.");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), "ok: names no covered private repo");
});

test("guard: text bound for a private repo may name the private ones", () => {
  const { out } = guardRun("acme/secret-app#3", { to: "acme/vault" });
  assert.equal(out.status, 0, out.stderr);
});

test("guard: reads each --file, refusing when any one names a private repo", () => {
  const { out } = guardRun(null, { files: ["fine text", "title: fix for acme/secret-app"] });
  assert.equal(out.status, 2);
  assert.match(out.stderr, /f1:1/);
});

test("guard: a repo whose visibility can't be read is an error, never a pass", () => {
  const { out } = guardRun("nothing private", { vis: { "acme/vault": undefined } });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^retro: can't (read|tell whether) acme\/vault/i);
});

// ---- reads that fail, paging, and the guard's harder spellings

test("collect: a repo's name in another case is still the same repo, not a fork", () => {
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 1, { body: notes("n"), fork: "Acme/A" })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(sections(out.stdout), ["acme/a#1"]);
});

test("collect: old PRs updated recently don't push newer merges on the next page out of the window", () => {
  // Page 1: 19 PRs merged in November but updated on 28 Dec, and one merged then too, last updated 10 Dec, before the
  // cutoff. Page 2: a PR merged later than all of them.
  const old = Array.from({ length: 19 }, (_, i) => ({ ...pr("acme/a", 100 + i, { body: notes("old"), merged: "2026-11-02T10:00:00Z" }), updated_at: day(28) }));
  old.push({ ...pr("acme/a", 119, { body: notes("old"), merged: "2026-11-01T10:00:00Z" }), updated_at: day(10) });
  const newer = pr("acme/a", 200, { body: notes("newer"), merged: "2026-11-30T10:00:00Z" });
  const map = { ...repoMap("acme/a", [...old, newer]), [listPath("acme/a")]: old, [listPath("acme/a", 2)]: [newer], [listPath("acme/a", 3)]: [] };
  const out = collect(fakeGh(map), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(sections(out.stdout)[0], "acme/a#200");
});

const recordsTally = (over = {}) => emptyT({ fixes: [{ ...FIX, block: "records", phrases: ["stale lock"], ...over }] });

test("compare: a counted PR whose comments or CI can't be read makes the fix not read, never seen less often", () => {
  for (const [block, path] of [["records", commentsPath("acme/a", 203)], ["ci", runsPath("acme/a", "spec/303-x")]]) {
    const map = compareMap({ matched: 0, of: 10 });
    map[issuePath("acme/home", 7)] = tallyIssue(recordsTally({ block }));
    map[path] = { fail: "gh: API rate limit exceeded" };
    const out = compare(fakeGh(map));
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(verdicts(out).map((v) => v[0]), ["not read"], block);
    assert.match(verdicts(out)[0][1], /: not read \(acme\/a#203 .*rate limit/, block);
  }
});

test("compare: a PR collect saved with that block unread is not read too; another block's failed read doesn't matter", () => {
  const unread = ["PR comments: gh: rate limit"];
  const file = fullJson([{ repo: "acme/a", number: 201, merged_at: day(16, 9), recorded: { unread } }]);
  const map = compareMap({ matched: 1, of: 10 });
  const notesFix = compare(fakeGh(map), "--full", file);
  assert.deepEqual(verdicts(notesFix).map((v) => v[0]), ["seen less often"]);
  map[issuePath("acme/home", 7)] = tallyIssue(recordsTally());
  assert.deepEqual(verdicts(compare(fakeGh(map), "--full", file)).map((v) => v[0]), ["not read"]);
});

test("compare: two fixes read a PR's comments and CI once", () => {
  const map = compareMap({ matched: 0, of: 10 });
  const fix = { ...FIX, block: "records", phrases: ["stale lock"] };
  map[issuePath("acme/home", 7)] = tallyIssue(emptyT({ fixes: [{ ...fix, id: 1 }, { ...fix, id: 2, block: "ci" }] }));
  const gh = fakeGh(map);
  const out = compare(gh);
  assert.equal(out.status, 0, out.stderr);
  for (const path of [commentsPath("acme/a", 200), commentsPath("acme/a", 300), runsPath("acme/a", "spec/300-x")]) {
    assert.equal(gh.calls().filter((c) => c.path === path).length, 1, path);
  }
});

test("record: a PR whose block couldn't be read is left out of the before count; none readable is refused", () => {
  const full = fullJson([
    { repo: "acme/a", number: 1, merged_at: day(10), recorded: { records: ["PR land 2026-12-10: stale lock"] } },
    { repo: "acme/a", number: 2, merged_at: day(12), recorded: { unread: ["spec #3 comments: gh: rate limit"] } },
  ]);
  const fix = { ...newFix, block: "records", phrases: ["stale lock"] };
  const r = recordRun(emptyT(), { startedAt: STARTED, full, fixes: [fix] });
  assert.equal(r.out.status, 0, r.out.stderr);
  assert.deepEqual(tallyOf(r.body).fixes[0].before, { matched: 1, of: 1, from: "2026-12-10", to: "2026-12-10" });
  const none = fullJson([{ repo: "acme/a", number: 2, merged_at: day(12), recorded: { unread: ["CI runs: gh: rate limit"] } }]);
  const refused = recordRun(emptyT(), { startedAt: STARTED, full: none, fixes: [{ ...newFix, block: "ci" }] });
  assert.equal(refused.out.status, 1);
  assert.deepEqual(refused.writes, []);
});

test("record: misshapen input is refused and nothing is written", () => {
  for (const input of [
    { startedAt: STARTED, compared: { fixes: [] } },
    { startedAt: STARTED, compare: [] },
    { startedAt: STARTED, compare: { verdicts: [] } },
    { startedAt: STARTED, compare: { fixes: [{ id: "1", verdict: "seen less often" }] } },
    { startedAt: STARTED, remove: ["1"] },
    { startedAt: STARTED, remove: 1 },
    { startedAt: STARTED, remove: [99] },
    { startedAt: STARTED, fixes: {} },
    { startedAt: STARTED, declined: {} },
    [],
  ]) {
    const r = recordRun(emptyT({ fixes: [{ ...FIX, id: 1 }] }), input);
    assert.equal(r.out.status, 1, JSON.stringify(input));
    assert.match(r.out.stderr, /^retro: /);
    assert.deepEqual(r.writes, []);
  }
});

test("record: a run already recorded is refused, so a retry adds nothing twice", () => {
  const r = recordRun(emptyT({ lastStartedAt: STARTED }), { startedAt: STARTED, declined: [{ repo: "acme/a", cause: "c" }] });
  assert.equal(r.out.status, 1);
  assert.match(r.out.stderr, /^retro: .*already recorded/);
  assert.deepEqual(r.writes, []);
});

test("count: phrases from a file, taken as they are; a file that isn't an array of strings is refused", () => {
  const file = fullJson([{ repo: "acme/a", number: 1, merged_at: day(10), recorded: { notes: ["ran $(touch x) `y`"] } }]);
  const dir = mkdtempSync(join(tmpdir(), "retro-phrases-"));
  const phrases = join(dir, "p.json");
  writeFileSync(phrases, JSON.stringify(["$(touch x) `y`"]));
  const argv = ["count", "--full", file, "--repo", "acme/a", "--block", "notes", "--phrases", phrases];
  const out = run(fakeGh({}), ...argv);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).matched, 1);
  for (const bad of ['"one"', "[1]", "[]"]) {
    writeFileSync(phrases, bad);
    assert.equal(run(fakeGh({}), ...argv).status, 1, bad);
  }
});

test("guard: a clone URL, a wiki's name or an encoded name of a private repo is refused", () => {
  for (const text of ["git clone https://github.com/acme/vault.git", "see acme/vault.wiki", "path=acme%2Fvault", "100% sure: acme%2Fvault", "open vault.git"]) {
    assert.equal(guardRun(text).out.status, 2, text);
  }
});
