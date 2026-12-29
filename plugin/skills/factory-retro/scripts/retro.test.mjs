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

// A gh stand-in. map: "<path with query>" → the REST response as GitHub sends it (before --jq), or
// { fail: "<stderr>" }. With --jq the response goes through jq, as gh does, so the script's projections
// are tested against GitHub's own shapes. With --paginate an array response is one page. Logs every call.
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
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ path, args }) + "\\n");
const map = JSON.parse(fs.readFileSync(${JSON.stringify(mapFile)}, "utf8"));
const v = Object.hasOwn(map, path) ? map[path] : { fail: "gh: Not Found (HTTP 404)" };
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

test("collect: each block of a factory PR, where present", () => {
  const out = collect(fakeGh(repoMap("acme/a", [pr("acme/a", 7, { body: fullBody })])), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  const s = out.stdout;
  assert.match(s, /^### Decisions\n- D1: Kept one table — fewer joins\n- Retried the fetch once\. It times out on cold starts\.$/m);
  assert.match(s, /^### After the hands-on test\n- The empty state needed a hint$/m);
  assert.match(s, /^### Notes\n- tests failed on first run: missing fixture$/m);
  assert.match(s, /^### Cost\n- build 2026-12-19: \$3\.00 \(start \$0\.50, build \$2\.00, review \$0\.50\)\n- fix 2026-12-20: \$1\.10 \(fix-1 \$1\.10\)\n- adjust 2026-12-20: cost not reported \(count failed\)$/m);
  assert.match(s, /^### Stuck\nQuestion: which store\?\n- \*\*A\*\* Postgres$/m);
  assert.match(s, /^### Fix before merge\n- \*\*The retry hides a real outage\*\* \(major\): it never reports the second failure\.$/m);
  assert.match(s, /^### Worth fixing later\n- \*\*Tests:\*\* No test covers the timeout; The fixture is shared\n- \*\*Polish:\*\* A comment is stale$/m);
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
  assert.match(out.stdout, /^### Decisions\n- A choice with --> inside it$/m);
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

test("collect: over 80,000 characters, Polish findings go first, and the digest says so; the full text keeps them", () => {
  const out = collect(fakeGh(repoMap("acme/a", bigPrs(200, 4500))), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.length <= 80_000, String(out.stdout.length));
  assert.equal(sections(out.stdout).length, 20);
  assert.doesNotMatch(out.stdout, /polish-\d/);
  assert.match(out.stdout, /keep me 19/);
  assert.match(out.stdout, /^Left out to stay under 80,000 characters: 20 Polish findings\.$/m);
  const full = JSON.parse(readFileSync(join(fullDir(out.stdout), "full.json"), "utf8"));
  assert.equal(full.prs.length, 20);
  assert.match(full.prs[0].recorded.worthFixingLater[1], /^\*\*Polish:\*\* polish-0 p{4500}$/);
});

test("collect: still over, the oldest PRs go next, named in the digest", () => {
  const out = collect(fakeGh(repoMap("acme/a", bigPrs(6000, 100))), "acme/a");
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.length <= 80_000, String(out.stdout.length));
  const kept = sections(out.stdout);
  assert.ok(kept.length >= 12 && kept.length < 20, kept.join(" "));
  assert.equal(kept[0], "acme/a#100");
  const dropped = Array.from({ length: 20 - kept.length }, (_, i) => `acme/a#${100 + kept.length + i}`);
  assert.match(out.stdout, new RegExp(`^Left out to stay under 80,000 characters: 20 Polish findings; the ${dropped.length} oldest PRs: ${dropped.join(", ")}\\.$`, "m"));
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
