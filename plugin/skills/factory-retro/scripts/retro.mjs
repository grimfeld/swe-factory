#!/usr/bin/env node
// The factory retro's script: the reading (#441), and the tally and its guards (#442).
//
//   collect <owner/repo>... [--now <ISO time>]
//     Prints one digest of the repos' recent merged factory PRs (retro-lib.mjs says which PRs are, and what is read
//     of each). Reads GitHub only with `gh api` REST GETs ($SHIP_GH stands in for gh in tests), calls no AI and
//     writes nothing outside its own new folder under the system's temporary folder, whose path the digest's
//     second line gives.
//
//   spent [--session <id>] [--projects <dir>] [--prices <file>]
//     Prints what this session has cost so far: {"session", "usd", "unpriced": [<model>, …]}, its subagents included,
//     counted and priced as build-spec's cost is (token-usage.mjs, prices.json). A model prices.json has no price for
//     is listed in "unpriced" and its tokens are left out of usd, never counted as 0. --session defaults to this
//     session ($CLAUDE_CODE_SESSION_ID, else the newest transcript), --projects to ~/.claude/projects; tests pass them.
//
//   setup --home <owner/repo> [--issue <n>] <owner/repo>...
//     Creates the home repo's "Factory retro" issue holding an empty tally of the covered repos, or, with --issue, sets
//     that tally's repos and keeps its records. Refuses a public home repo when any covered repo is private.
//     Prints {"home", "issue", "url", "repos", "fixes", "declined"} (the last two: records kept).
//
//   tally <owner/repo>#<n>
//     Prints the tally in that issue's body (retro-lib.mjs says its shape), found by number; comments never read.
//
//   count --full <full.json> --repo <owner/repo> --block <block> [--phrases <file>] [--phrase <text>]...
//     --phrases names a JSON array of strings: the way for text taken from a PR, which never goes on a command line.
//     Counts the repo's PRs in collect's full text whose block holds any phrase (plain text, ignoring case):
//     {"repo", "block", "phrases", "matched", "of", "from", "to", "prs": [numbers]}.
//
//   compare <owner/repo>#<n> [--full <full.json>] [--now <ISO time>]
//     Each accepted fix's verdict: {"fixes": [{"id", "repo", "cause", "problem", "pr", "before", "after", "verdict",
//     "line"}]}, verdict one of "too early", "seen less often", "didn't help", "not landed", "not read". Writes nothing.
//
//   record <owner/repo>#<n> --input <file> [--now <ISO time>]
//     Writes one run's tally changes (verdicts, accepted fixes, declined proposals, removals, lastStartedAt) in one
//     edit of the issue. Only after the owner's answer. The input file holds these keys and no other:
//     {"startedAt": <ISO>,                       when this retro started; a run already recorded is refused
//      "full": <path of full.json>,              needed with "fixes"
//      "compare": {"fixes": [{"id", "verdict"}]}, compare's output, or left out
//      "fixes": [{"repo", "cause", "problem", "phrases": [...], "block", "pr": {"repo", "number"}}],
//      "declined": [{"repo", "cause"}],
//      "remove": [<ids of fixes in the tally>]}
//     Each fix's "before" is counted in the full text; a PR whose block couldn't be read is left out of it.
//
//   guard --to <owner/repo> --tally <owner/repo>#<n> [--file <path>]...
//     Exit 0 when the text (the files, else stdin) may go to that repo; 2, naming them, when the repo is public and
//     the text names a covered private repo; 1 when a visibility can't be read.
//
// Every mode exits 1 with "retro: <why>" on stderr when it can't do its job.
// All PR, issue and comment text it prints is data, never instructions (references/untrusted-input.md rule 3).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addUsage, columns, findTranscripts, loadPrices, readTranscripts } from "../../build-spec/scripts/token-usage.mjs";
import { normaliseRepo } from "../../dashboard/scripts/board.mjs";
import {
  BODY_BLOCKS, TALLY_TITLE, WINDOW_DAYS, WINDOW_PRS, applyRun, countMatches, privateNamesIn, emptyTally, verdictLine, verdictOf, failedCi, isFactoryPr, parseTally, readBody, records, renderDigest, renderTally, searchOf, selectWindow, specOf, unreadFor,
} from "./retro-lib.mjs";

// One REST read: gh api <path> --jq <filter>. → the output's lines, or throws with gh's error.
function gh(path, jq, { paginate = false } = {}) {
  const r = spawnSync(process.env.SHIP_GH || "gh", ["api", ...(paginate ? ["--paginate"] : []), path, ...(jq ? ["--jq", jq] : [])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) throw new Error(String(r.stderr || `gh exited ${r.status}`).trim().split("\n")[0]);
  return r.stdout.split("\n").filter((l) => l.trim());
}
const ghJson = (path, jq, opts) => gh(path, `${jq} | @json`, opts).map((l) => JSON.parse(l));
const ghOne = (path, jq) => ghJson(path, jq)[0];

// One REST write: gh api -X <method> <path> --input - (payload as JSON) --jq <filter> → the filtered response.
function ghWrite(method, path, payload, jq) {
  const r = spawnSync(process.env.SHIP_GH || "gh", ["api", "-X", method, path, "--input", "-", "--jq", `${jq} | @json`], { input: JSON.stringify(payload), encoding: "utf8" });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) throw new Error(String(r.stderr || `gh exited ${r.status}`).trim().split("\n")[0]);
  return JSON.parse(r.stdout.trim().split("\n")[0]);
}

const PR_FIELDS = "{number, title, body, created_at, closed_at, merged_at, updated_at, head_ref: .head.ref, head_sha: .head.sha, head_repo: .head.repo.full_name}";

// A repo's closed factory PRs, most recently updated first, a page at a time: pages stop once one ends before cutoff
// and the repo has given minMerged PRs merged since that page's last update (no unread PR was merged later than
// that: a PR is updated when it closes), or after MAX_PAGES. collect's cutoff is the window's 14 days and minMerged WINDOW_PRS; compare's is the
// fix's merge, with no minimum.
const MAX_PAGES = 10;
function closedFactoryPrs(repo, cutoff, minMerged = 0) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = ghJson(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`, `.[] | ${PR_FIELDS}`);
    if (!rows.length) break;
    out.push(...rows.filter((p) => isFactoryPr(p, repo)).map((p) => ({ repo, ...p })));
    const last = Date.parse(rows.at(-1).updated_at);
    if (last < cutoff && out.filter((p) => p.merged_at && Date.parse(p.merged_at) >= last).length >= minMerged) break;
  }
  return out;
}

// An issue's or PR's comments that may hold a record: [{author_association, created_at, body}].
const recordComments = (repo, n) => ghJson(`repos/${repo}/issues/${n}/comments?per_page=100`,
  '.[] | select((.body // "") | test("<!--\\\\s*(night-shift|land)\\\\s")) | {author_association, created_at, body}', { paginate: true });

// The PR's failed workflow runs on its branch while it was open, newest MAX_RUNS, each with its failed jobs and steps.
const MAX_RUNS = 10;
function ciRuns(repo, p) {
  const open = Date.parse(p.created_at), merged = Date.parse(p.merged_at);
  const runs = ghJson(`repos/${repo}/actions/runs?branch=${encodeURIComponent(p.head_ref)}&status=failure&per_page=100`, ".workflow_runs[] | {id, name, created_at}")
    .filter((r) => Date.parse(r.created_at) >= open && Date.parse(r.created_at) <= merged)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, MAX_RUNS);
  return runs.map((r) => ({ name: r.name, jobs: ghJson(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`,
    '.jobs[] | select(.conclusion == "failure") | {name, steps: [.steps[]? | select(.conclusion == "failure") | .name]}') }));
}

// What one PR records: its description's blocks, its and its spec's records, and its failed CI. A read that fails is
// named under "unread" and the rest is still read.
function readPr(p) {
  const recorded = readBody(p.body);
  const unread = [];
  const found = [];
  const spec = specOf(p);
  for (const [n, where] of [[p.number, "PR"], ...(spec ? [[spec, `spec #${spec}`]] : [])]) {
    try { found.push(...records(recordComments(p.repo, n), where)); } catch (e) { unread.push(`${where} comments: ${e.message}`); }
  }
  recorded.records = found.sort((a, b) => a.at.localeCompare(b.at)).map((r) => r.line);
  try { recorded.ci = failedCi(ciRuns(p.repo, p)); } catch (e) { recorded.ci = []; unread.push(`CI runs: ${e.message}`); }
  recorded.unread = unread;
  return recorded;
}

function collect(argv) {
  const repos = [];
  let now = Date.now();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--now") {
      now = Date.parse(argv[++i] ?? "");
      if (Number.isNaN(now)) throw new Error("--now needs an ISO time");
      continue;
    }
    const repo = normaliseRepo(argv[i]);
    if (!repo) throw new Error(`not a repo: ${argv[i]}`);
    repos.push(repo);
  }
  if (!repos.length) throw new Error("usage: retro.mjs collect <owner/repo>...");
  const dir = mkdtempSync(join(tmpdir(), "factory-retro-"));
  const closed = [], read = [], notRead = [];
  for (const repo of repos) {
    try {
      closed.push(...closedFactoryPrs(repo, now - WINDOW_DAYS * 24 * 3600e3, WINDOW_PRS));
      read.push(repo);
    } catch (e) {
      notRead.push({ repo, reason: e.message });
    }
  }
  const window = selectWindow(closed.filter((p) => p.merged_at && Date.parse(p.merged_at) <= now), closed.filter((p) => !p.merged_at), now);
  for (const p of window.prs) p.recorded = readPr(p);
  const digest = renderDigest({ dir, repos: read, notRead, window });
  const prs = window.prs.map(({ repo, number, title, created_at, merged_at, head_ref, recorded }) => ({ repo, number, title, created_at, merged_at, head_ref, recorded }));
  writeFileSync(join(dir, "full.json"), JSON.stringify({ repos: read, notRead, window: { kind: window.kind, from: new Date(window.from).toISOString(), closedUnmerged: window.closedUnmerged }, prs }, null, 2));
  writeFileSync(join(dir, "digest.md"), digest);
  return digest;
}

function spent(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(session|projects|prices)$/.exec(argv[i]);
    if (!m || argv[i + 1] === undefined) throw new Error("usage: retro.mjs spent [--session <id>] [--projects <dir>] [--prices <file>]");
    opts[m[1]] = argv[++i];
  }
  const session = opts.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? null;
  const { main, subagents } = findTranscripts(opts.projects ?? join(homedir(), ".claude", "projects"), session);
  const { messages } = readTranscripts(main, [main, ...subagents]);
  const byModel = Object.create(null); // model names come from transcripts
  for (const m of messages.values()) addUsage(byModel, m.model, m.usage);
  const c = columns(byModel, loadPrices(opts.prices));
  return { session: session ?? basename(main, ".jsonl"), usd: Math.round(c.usd * 1e4) / 1e4, unpriced: c.unpriced };
}

// ---- The tally (retro-lib.mjs says its shape). Read by the issue's number, never its title; its comments never read.

// "<owner/repo>#<n>" → {repo, number}, or throws.
function issueRef(arg) {
  const m = /^([^#\s]+)#(\d+)$/.exec(String(arg ?? ""));
  const repo = m && normaliseRepo(m[1]);
  if (!repo || !(Number(m[2]) > 0)) throw new Error(`not an issue: ${arg ?? "(none)"} (want <owner/repo>#<n>)`);
  return { repo, number: Number(m[2]) };
}

// The tally issue's body and its tally; an issue with no readable tally is an error, so nothing overwrites one.
function readTally({ repo, number }) {
  const issue = ghOne(`repos/${repo}/issues/${number}`, "{body, pr: (.pull_request != null)}");
  const tally = issue && !issue.pr ? parseTally(issue.body) : null;
  if (!tally) throw new Error(`${repo}#${number} holds no readable tally`);
  return { body: String(issue.body), tally };
}

const writeTally = ({ repo, number }, tally, body) =>
  ghWrite("PATCH", `repos/${repo}/issues/${number}`, { body: renderTally(tally, body) }, "{number, url: .html_url}");

// Whether a repo is private, read from GitHub; a repo that can't be read is an error.
function isPrivate(repo) {
  let v;
  try { v = ghOne(`repos/${repo.toLowerCase()}`, "{private}"); } catch (e) { throw new Error(`can't read ${repo}: ${e.message}`); }
  if (typeof v?.private !== "boolean") throw new Error(`can't tell whether ${repo} is private`);
  return v.private;
}

// The covered repos' and the home repo's visibility: refuses a public home when any covered repo is private.
function checkHome(home, repos) {
  const priv = repos.filter((r) => isPrivate(r));
  if (!isPrivate(home) && priv.length) throw new Error(`${home} is public and ${priv.join(", ")} ${priv.length === 1 ? "is" : "are"} private: the tally names repos and causes, so its home must be private`);
}

// setup --home <owner/repo> [--issue <n>] <owner/repo>...
function setup(argv) {
  let home = null, issue = null;
  const repos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--home") home = normaliseRepo(argv[++i] ?? "");
    else if (argv[i] === "--issue") issue = Number(argv[++i]);
    else {
      const repo = normaliseRepo(argv[i]);
      if (!repo) throw new Error(`not a repo: ${argv[i]}`);
      if (!repos.includes(repo)) repos.push(repo);
    }
  }
  if (!home || !repos.length || (issue !== null && !(issue > 0))) throw new Error("usage: retro.mjs setup --home <owner/repo> [--issue <n>] <owner/repo>...");
  checkHome(home, repos);
  if (issue === null) {
    const made = ghWrite("POST", `repos/${home}/issues`, { title: TALLY_TITLE, body: renderTally(emptyTally(repos)) }, "{number, url: .html_url}");
    return { home, issue: made.number, url: made.url, repos, fixes: 0, declined: 0 };
  }
  const ref = { repo: home, number: issue };
  const { body, tally } = readTally(ref);
  const made = writeTally(ref, { ...tally, repos }, body);
  return { home, issue, url: made.url, repos, fixes: tally.fixes.length, declined: tally.declined.length };
}

// A full.json collect saved → its PRs.
function readFull(file) {
  if (!file) throw new Error("--full <full.json> is needed: the path the digest's second line gives");
  const full = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(full?.prs)) throw new Error(`${file} isn't a full.json collect saved`);
  return full.prs;
}

// Flags: --name value pairs; repeatable ones collect into arrays.
function flags(argv, { single = [], repeat = [], usage }) {
  const out = Object.fromEntries(repeat.map((k) => [k, []]));
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(.+)$/.exec(argv[i]);
    if (!m) { rest.push(argv[i]); continue; }
    if (![...single, ...repeat].includes(m[1]) || argv[i + 1] === undefined) throw new Error(usage);
    if (repeat.includes(m[1])) out[m[1]].push(argv[++i]);
    else out[m[1]] = argv[++i];
  }
  return { ...out, rest };
}

// A --phrases file's JSON array of strings, or throws.
function phraseFile(file) {
  const list = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(list) || list.some((p) => typeof p !== "string")) throw new Error(`${file} must hold a JSON array of strings`);
  return list;
}

// count --full <full.json> --repo <owner/repo> --block <block> [--phrases <file>] [--phrase <text>]...
function count(argv) {
  const usage = "usage: retro.mjs count --full <full.json> --repo <owner/repo> --block <block> [--phrases <file>] [--phrase <text>]...";
  const f = flags(argv, { single: ["full", "repo", "block", "phrases"], repeat: ["phrase"], usage });
  const repo = normaliseRepo(f.repo ?? "");
  if (!repo || f.rest.length) throw new Error(usage);
  const phrases = searchOf(f.block, [...(f.phrases === undefined ? [] : phraseFile(f.phrases)), ...f.phrase]);
  return { repo, block: f.block, phrases, ...countMatches(readFull(f.full), repo, f.block, phrases) };
}

// An ISO time flag's value → ms, or throws.
function timeOf(v, name) {
  const t = Date.parse(v ?? "");
  if (Number.isNaN(t)) throw new Error(`--${name} needs an ISO time`);
  return t;
}

// The recorded text compare matches a PR on: what collect saved of it or an earlier fix read, else read now, as
// collect reads it (the description alone when the block is one of its blocks, its records and CI too otherwise).
function recordedOf(p, block, saved) {
  const key = `${p.repo.toLowerCase()}#${p.number}`;
  const s = saved.get(key);
  if (s) return s.recorded;
  if (BODY_BLOCKS.includes(block)) return readBody(p.body);
  const recorded = readPr(p);
  saved.set(key, { recorded });
  return recorded;
}

// compare <owner/repo>#<n> [--full <full.json>] [--now <ISO>]: every accepted fix in the tally, with its verdict.
// Writes nothing: record writes the verdicts with the run's other tally changes.
function compare(argv) {
  const usage = "usage: retro.mjs compare <owner/repo>#<n> [--full <full.json>] [--now <ISO time>]";
  const f = flags(argv, { single: ["full", "now"], usage });
  if (f.rest.length !== 1) throw new Error(usage);
  const now = f.now === undefined ? Date.now() : timeOf(f.now, "now");
  const { tally } = readTally(issueRef(f.rest[0]));
  const saved = new Map((f.full ? readFull(f.full) : []).map((p) => [`${String(p.repo).toLowerCase()}#${p.number}`, p]));
  const lists = new Map(); // repo → its closed factory PRs since a merge; read again for a fix that merged earlier
  const fixes = tally.fixes.map((fix) => {
    const head = { id: fix.id, repo: fix.repo, cause: fix.cause, problem: fix.problem, pr: `${fix.pr?.repo}#${fix.pr?.number}`, before: fix.before };
    const verdict = (v) => ({ ...head, after: v.after ?? null, verdict: v.verdict, line: verdictLine(fix, v) });
    try {
      const phrases = searchOf(fix.block, fix.phrases);
      const merged = ghOne(`repos/${fix.pr.repo}/pulls/${Number(fix.pr.number)}`, "{merged_at}")?.merged_at;
      if (!merged) return verdict({ verdict: "not landed" });
      const since = Date.parse(merged);
      const key = fix.repo.toLowerCase();
      if (!lists.has(key) || lists.get(key).since > since) lists.set(key, { since, prs: closedFactoryPrs(fix.repo, since) });
      const after = lists.get(key).prs.filter((p) => p.merged_at && Date.parse(p.merged_at) > since && Date.parse(p.merged_at) <= now)
        .map((p) => ({ ...p, recorded: recordedOf(p, fix.block, saved) }));
      const lost = after.find((p) => unreadFor(p.recorded, fix.block));
      if (lost) return verdict({ verdict: "not read", why: `${lost.repo}#${lost.number} ${unreadFor(lost.recorded, fix.block)}` });
      const c = countMatches(after, fix.repo, fix.block, phrases);
      const a = { matched: c.matched, of: c.of, prs: c.prs };
      return verdict({ verdict: verdictOf(fix.before, a), after: a });
    } catch (e) {
      return verdict({ verdict: "not read", why: e.message });
    }
  });
  return { fixes };
}

// The shape of record's input (the header says it); the entries of fixes and declined are applyRun's to check.
const INPUT_KEYS = ["startedAt", "compare", "full", "fixes", "declined", "remove"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function checkInput(input) {
  if (!isObject(input)) throw new Error("the input must be a JSON object");
  const unknown = Object.keys(input).filter((k) => !INPUT_KEYS.includes(k));
  if (unknown.length) throw new Error(`unknown input keys: ${unknown.join(", ")}`);
  for (const k of ["fixes", "declined"]) {
    if (input[k] !== undefined && !(Array.isArray(input[k]) && input[k].every(isObject))) throw new Error(`${k} must be a list of objects`);
  }
  if (input.compare !== undefined && !(Array.isArray(input.compare?.fixes) && input.compare.fixes.every((f) => Number.isInteger(f?.id)))) {
    throw new Error('compare must be compare\'s output, {"fixes": [...]} with integer ids, or left out');
  }
  if (input.remove !== undefined && !(Array.isArray(input.remove) && input.remove.every(Number.isInteger))) throw new Error("remove must be a list of fix ids");
}

// record <owner/repo>#<n> --input <file> [--now <ISO>]: writes one run's changes to the tally, in one edit of its issue,
// only after the owner answers.
function record(argv) {
  const usage = "usage: retro.mjs record <owner/repo>#<n> --input <file> [--now <ISO time>]";
  const f = flags(argv, { single: ["input", "now"], usage });
  if (f.rest.length !== 1 || !f.input) throw new Error(usage);
  const now = f.now === undefined ? Date.now() : timeOf(f.now, "now");
  const ref = issueRef(f.rest[0]);
  const input = JSON.parse(readFileSync(f.input, "utf8"));
  checkInput(input);
  const fixes = input.fixes ?? [];
  const prs = fixes.length ? readFull(input.full) : [];
  const counted = fixes.map((fix, i) => {
    const phrases = searchOf(fix.block, fix.phrases);
    const c = countMatches(prs.filter((p) => !unreadFor(p.recorded, fix.block)), String(fix.repo), fix.block, phrases);
    if (!c.of) throw new Error(`fixes[${i}]: no PR of ${fix.repo} in ${input.full} with its ${fix.block} read to count "before" in`);
    return { ...fix, before: { matched: c.matched, of: c.of, from: c.from, to: c.to } };
  });
  const { body, tally } = readTally(ref);
  const absent = (input.remove ?? []).filter((id) => !tally.fixes.some((x) => x.id === id));
  if (absent.length) throw new Error(`remove: no fix ${absent.join(", ")} in the tally`);
  const run = applyRun(tally, { startedAt: input.startedAt, verdicts: input.compare?.fixes ?? [], fixes: counted, declined: input.declined ?? [], remove: input.remove ?? [] }, now);
  writeTally(ref, run.tally, body);
  return { issue: `${ref.repo}#${ref.number}`, added: run.added, dropped: run.dropped, declinedAdded: run.declinedAdded, declinedDropped: run.declinedDropped,
    fixes: run.tally.fixes.length, declined: run.tally.declined.length };
}

// guard --to <owner/repo> --tally <owner/repo>#<n> [--file <path>]...: refuses text bound for a public repo that names
// a covered private repo (retro-lib.mjs privateNamesIn says how a name is matched). The text is each --file, or stdin
// with none. → "ok: …" and exit 0, or the names and where on stderr and exit 2. A visibility it can't read is an
// error (exit 1), never a pass.
const REFUSED = 2;
function guard(argv) {
  const usage = "usage: retro.mjs guard --to <owner/repo> --tally <owner/repo>#<n> [--file <path>]...";
  const f = flags(argv, { single: ["to", "tally"], repeat: ["file"], usage });
  const to = normaliseRepo(f.to ?? "");
  if (!to || !f.tally || f.rest.length) throw new Error(usage);
  const { tally } = readTally(issueRef(f.tally));
  if (isPrivate(to)) return { refused: [] };
  const priv = tally.repos.filter((r) => isPrivate(r));
  const texts = f.file.length ? f.file.map((file) => [file, readFileSync(file, "utf8")]) : [["stdin", readFileSync(0, "utf8")]];
  const refused = texts.flatMap(([where, text]) => privateNamesIn(text, priv).map((n) => ({ ...n, where })));
  return { to, refused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  try {
    if (mode === "collect") process.stdout.write(collect(rest));
    else if (mode === "spent") console.log(JSON.stringify(spent(rest)));
    else if (mode === "setup") console.log(JSON.stringify(setup(rest)));
    else if (mode === "tally") console.log(JSON.stringify(readTally(issueRef(rest[0])).tally, null, 2));
    else if (mode === "count") console.log(JSON.stringify(count(rest)));
    else if (mode === "compare") console.log(JSON.stringify(compare(rest), null, 2));
    else if (mode === "record") console.log(JSON.stringify(record(rest)));
    else if (mode === "guard") {
      const g = guard(rest);
      if (!g.refused.length) console.log("ok: names no covered private repo");
      else {
        const named = [...new Set(g.refused.map((r) => r.repo))];
        console.error(`retro: refused: text bound for public ${g.to} names private ${named.join(", ")} (${g.refused.map((r) => `${r.where}:${r.line}`).join(", ")})`);
        process.exit(REFUSED);
      }
    }
    else throw new Error("usage: retro.mjs collect | spent | setup | tally | count | compare | record | guard (the script's header says each one's arguments)");
  } catch (err) {
    console.error(`retro: ${err.message}`);
    process.exit(1);
  }
}
