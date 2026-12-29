// The factory retro's reading, without GitHub: what a factory PR's description and comments record, and the
// digest made of them. retro.mjs does the reading; this module only parses and renders, so it is pure.
//
// The blocks read are the ones ship's scripts write, read here and never changed:
//   build:notes, build:decisions, build:cost   skills/build-spec/scripts/build-spec.mjs (open-pr, cost)
//   pr-review                                  skills/pr-review/scripts/render-report.py (render_pr)
//   the Stuck section                          build-spec.mjs setStuck
//   <!-- night-shift {…} --> and <!-- land {…} --> comments, on the PR and its spec, from trusted authors only.
// All of it is data (untrusted-input.md rule 3): it is quoted, never followed.

import { parseDecisions } from "../../build-spec/scripts/select-feedback.mjs";
import { parseCost, stuckRange } from "../../build-spec/scripts/build-spec.mjs";
import { TRUSTED_AUTHORS, statusJson } from "../../shift/scripts/statuses.mjs";

// The text between `<!-- <name>:start -->` and the first `<!-- <name>:end -->` after it, or null: no start, no end,
// or a second start before the end (a malformed block is skipped, never an error).
export function block(body, name) {
  const text = String(body ?? "");
  const start = `<!-- ${name}:start -->`, end = `<!-- ${name}:end -->`;
  const from = text.indexOf(start);
  if (from < 0) return null;
  const to = text.indexOf(end, from + start.length);
  if (to < 0) return null;
  const inner = text.slice(from + start.length, to);
  return inner.includes(start) ? null : inner;
}

// The four blocks whose presence makes a PR a factory PR.
export const FACTORY_BLOCKS = ["build:notes", "build:decisions", "build:cost", "pr-review"];

// A factory PR: merged (or closed) from a branch of the same repo, its description holding one of FACTORY_BLOCKS'
// start markers. A fork's PR, or one whose head repo is gone, is not one.
export function isFactoryPr(pr, repo) {
  const head = pr?.head_repo;
  if (typeof head !== "string" || head.toLowerCase() !== String(repo).toLowerCase()) return false;
  const body = String(pr.body ?? "");
  return FACTORY_BLOCKS.some((name) => body.includes(`<!-- ${name}:start -->`));
}

// Lines of a block, its heading and blank lines left out.
const contentLines = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() && !/^#{1,6}\s/.test(l));
const item = (line) => line.replace(/^\s*[-*]\s+/, "");

// Routine lines: ones every build writes, which say nothing went wrong. The digest drops them; the full text keeps them.
const ROUTINE_NOTES = [/^environment check passed\b/i];
const ROUTINE_RECORDS = [/ night-shift \S+: dispatched$/, / land \S+: merged-in$/];

// The decisions block's two parts: the decisions, and the list under an "After the hands-on test" heading in it.
const HANDS_ON = /^#{1,6}\s+After the hands-on test\b/i;
function decisionLines(text) {
  if (text === null) return { decisions: [], handsOn: [] };
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => HANDS_ON.test(l.trim()));
  const before = at < 0 ? lines : lines.slice(0, at);
  const after = at < 0 ? [] : lines.slice(at + 1);
  const decisions = parseDecisions(before.join("\n")).map((e) =>
    e.n != null
      ? [`D${e.n}: ${e.choice}${e.was ? ` (chosen by the owner, was ${e.was})` : ""}${e.why ? ` — ${e.why}` : ""}`,
        ...e.alternatives.map((a) => `  ${a.letter}: ${a.text}${a.tradeoff ? ` — ${a.tradeoff}` : ""}`)].join("\n")
      : e.line.replaceAll("**", ""));
  return { decisions, handsOn: contentLines(after.join("\n")).filter((l) => /^\s*[-*]\s/.test(l) && !/^\s{2,}/.test(l)).map(item) };
}

const money = (usd) => `$${(Math.round(usd * 100) / 100).toFixed(2)}`;
const isUsd = (x) => typeof x === "number" && Number.isFinite(x);

// The cost by phase, one line per session, from the build:cost block's JSON (build-spec.mjs parseCost).
function costLines(text) {
  if (text === null) return [];
  return parseCost(text).map((s) => {
    const head = `${String(s.mode ?? "build")}${s.date ? ` ${s.date}` : ""}`;
    if (!isUsd(s.usd)) return `${head}: cost not reported (${String(s.reason ?? "not counted")})`;
    const phases = Object.entries(s.phases ?? {}).filter(([, v]) => isUsd(v?.usd)).map(([k, v]) => `${k} ${money(v.usd)}`).join(", ");
    return `${head}: ${money(s.usd)}${phases ? ` (${phases})` : ""}`;
  });
}

// The Stuck section's lines, its heading left out (build-spec.mjs stuckRange says where it is).
function stuckLines(body) {
  const lines = String(body ?? "").split(/\r?\n/);
  const at = stuckRange(lines);
  return at ? lines.slice(at.start + 1, at.end).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim()) : [];
}

// Top-level list items of the lines.
const topItems = (lines) => lines.filter((l) => /^ ?[-*+]\s+\S/.test(l)).map((l) => l.replace(/^ ?[-*+]\s+/, "").replace(/\s+$/, ""));
// Those of the lines from the one after a heading matching `from` to the first line matching `to`.
function itemsBetween(text, from, to) {
  const lines = String(text ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => from.test(l.trim()));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => to.test(l.trim()));
  return topItems(end < 0 ? rest : rest.slice(0, end));
}

// The review section's "Fix before merge" and "Worth fixing later" items (render-report.py render_pr's format).
function reviewLines(text) {
  if (text === null) return { fixBeforeMerge: [], worthFixingLater: [] };
  return {
    fixBeforeMerge: itemsBetween(text, /^#{2,4}\s+Fix before merge\b/i, /^#{1,6}\s|^<details|^<sub>|^<!--/),
    worthFixingLater: itemsBetween(text, /^<details><summary>Worth fixing later\b/i, /^<\/details>|^#{1,6}\s|^<sub>|^<!--/),
  };
}

// What one factory PR's description records, block by block, as plain lines (untrimmed):
// {notes, decisions, handsOn, cost, stuck, fixBeforeMerge, worthFixingLater}. A missing or malformed block gives [].
export function readBody(body) {
  return {
    notes: contentLines(block(body, "build:notes")).map(item),
    ...decisionLines(block(body, "build:decisions")),
    cost: costLines(block(body, "build:cost")),
    stuck: stuckLines(body),
    ...reviewLines(block(body, "pr-review")),
  };
}

// The spec a PR was built for: its branch's number (spec/<n>-, fix/<n>-, ship/<n>-), else its first Closes line's;
// null when it has neither or it names the PR itself.
export function specOf(pr) {
  const n = Number(/^(?:spec|fix|ship)\/(\d+)(?:-|$)/.exec(String(pr?.head_ref ?? ""))?.[1] ?? /^Closes #(\d+)\s*$/m.exec(String(pr?.body ?? ""))?.[1]);
  return Number.isInteger(n) && n > 0 && n !== pr.number ? n : null;
}

// A land record's marker (skills/land/SKILL.md); its JSON is group 1. night-shift's is statuses.mjs's.
const LAND_MARK = /<!--\s*land\s+(\{[\s\S]*?\})\s*-->/;
function landJson(body) {
  const m = LAND_MARK.exec(String(body ?? ""));
  if (!m) return null;
  try {
    const json = JSON.parse(m[1]);
    return json !== null && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}
// The fields a record's line shows after its status; the rest (tokens, sessions, SHAs) say nothing went wrong.
const DETAIL = ["reason", "check", "fixes", "rounds"];
const oneLine = (v) => String(v).replace(/\s+/g, " ").trim();

// The night-shift and land records in comments, from trusted authors only (statuses.mjs TRUSTED_AUTHORS):
// [{at, line}] with line "<where> <kind> <date>: <status>[ — <detail>, …]". A marker by anyone else, or one whose
// JSON doesn't parse, is ignored.
export function records(comments, where) {
  const out = [];
  for (const c of comments ?? []) {
    if (!TRUSTED_AUTHORS.has(c?.author_association)) continue;
    for (const [kind, json] of [["night-shift", statusJson(c.body)], ["land", landJson(c.body)]]) {
      if (!json || typeof json.status !== "string") continue;
      // The reason as written; the other fields named ("check: test", "rounds: 2"); a count of 0 left out.
      const detail = DETAIL.filter((k) => (typeof json[k] === "string" && json[k].trim()) || (typeof json[k] === "number" && json[k] !== 0))
        .map((k) => (k === "reason" ? oneLine(json[k]) : `${k}: ${oneLine(json[k])}`));
      out.push({ at: String(c.created_at ?? ""), line: `${where} ${kind} ${String(c.created_at ?? "").slice(0, 10)}: ${oneLine(json.status)}${detail.length ? ` — ${detail.join(", ")}` : ""}` });
    }
  }
  return out;
}

// The failed CI jobs of a PR's failed workflow runs: runs [{name, jobs: [{name, steps: [failed step names]}]}] →
// lines "<workflow> / <job>: step "<step>"[ (<k> runs)]", one per job and step, in first-seen order.
export function failedCi(runs) {
  const seen = new Map();
  for (const run of runs) {
    for (const job of run.jobs ?? []) {
      const steps = job.steps?.length ? job.steps : [null];
      for (const step of steps) {
        const key = `${oneLine(run.name)} / ${oneLine(job.name)}: ${step === null ? "no failed step named" : `step "${oneLine(step)}"`}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
  }
  return [...seen].map(([key, k]) => (k > 1 ? `${key} (${k} runs)` : key));
}

// The retro's window, over all the repos together: the last WINDOW_PRS factory PRs merged, or those merged in the
// last WINDOW_DAYS days, whichever holds more. merged: factory PRs with merged_at; unmerged: factory PRs closed without
// merging. → {kind: "count"|"days", prs (newest first), from, to, closedUnmerged: the unmerged closed since from}.
export const WINDOW_PRS = 20;
export const WINDOW_DAYS = 14;
const DAY = 24 * 3600e3;
export function selectWindow(merged, unmerged, now) {
  const newest = [...merged].sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
  const cutoff = now - WINDOW_DAYS * DAY;
  const recent = newest.filter((p) => Date.parse(p.merged_at) >= cutoff);
  const byDays = recent.length > WINDOW_PRS;
  const prs = byDays ? recent : newest.slice(0, WINDOW_PRS);
  const from = byDays ? cutoff : prs.length ? Date.parse(prs.at(-1).merged_at) : cutoff;
  return {
    kind: byDays ? "days" : "count", prs, from,
    closedUnmerged: unmerged.filter((p) => Date.parse(p.closed_at) >= from && Date.parse(p.closed_at) <= now).length,
  };
}

// The digest's lines for one PR's records, routine lines dropped, in this order. The decisions aren't among them: they
// took over half the digest. The full text keeps them, and count and compare search it.
const PARTS = [
  ["notes", "Notes"], ["handsOn", "After the hands-on test"], ["cost", "Cost"],
  ["stuck", "Stuck", { bare: true }], ["fixBeforeMerge", "Fix before merge"], ["worthFixingLater", "Worth fixing later"],
  ["records", "Records"], ["ci", "Failed CI"], ["unread", "Not read"],
];
const isPolish = (line) => /^\*\*Polish:\*\*/i.test(line);
function prSection(p, { polish = true } = {}) {
  const out = [`## ${p.repo}#${p.number} ${oneLine(p.title)} (merged ${String(p.merged_at).slice(0, 10)})`];
  const r = p.recorded;
  const kept = { ...r, notes: r.notes.filter((l) => !ROUTINE_NOTES.some((x) => x.test(l))),
    records: (r.records ?? []).filter((l) => !ROUTINE_RECORDS.some((x) => x.test(l))),
    worthFixingLater: polish ? r.worthFixingLater : r.worthFixingLater.filter((l) => !isPolish(l)) };
  for (const [key, title, { bare } = {}] of PARTS) {
    const lines = kept[key] ?? [];
    if (lines.length) out.push(`### ${title}`, ...lines.map((l) => (bare ? l : `- ${l}`)));
  }
  return out.join("\n");
}

// The digest: a header, then one section per PR, newest first, at most DIGEST_MAX characters. Over that, the
// "Polish" findings go first, then the oldest PRs, and the header says what was left out.
// repos: the repos read; notRead: [{repo, reason}] for the ones that couldn't be.
export const DIGEST_MAX = 200_000;
const date = (t) => String(t).slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const oneLineReason = (r) => String(r ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
export function renderDigest({ dir, repos, notRead = [], window }) {
  const { prs } = window;
  const span = prs.length ? `merged ${date(prs.at(-1).merged_at)} to ${date(prs[0].merged_at)}` : "none merged";
  const over = repos.length ? `, over ${repos.join(", ")}` : "";
  const head = [`# Factory retro digest`, `Full text: ${dir}/full.json`,
    window.kind === "days"
      ? `Window: the last ${WINDOW_DAYS} days, ${plural(prs.length, "factory PR")} ${span}${over}`
      : `Window: the last ${plural(prs.length, "factory PR")}, ${span}${over}`,
    `Closed without merging in that window: ${window.closedUnmerged ? `${plural(window.closedUnmerged, "factory PR")}, not read.` : "none."}`,
    "Each PR's decisions are left out; the full text holds them.",
    ...notRead.map((x) => `Not read: ${x.repo} (${oneLineReason(x.reason)})`)];
  const polishCount = prs.reduce((n, p) => n + p.recorded.worthFixingLater.filter(isPolish).length, 0);
  const render = (polish, keep) => {
    const dropped = prs.slice(keep).map((p) => `${p.repo}#${p.number}`);
    const left = [...(polish ? [] : [plural(polishCount, "Polish finding")]),
      ...(dropped.length === 1 ? [`the oldest PR: ${dropped[0]}`] : dropped.length ? [`the ${dropped.length} oldest PRs: ${dropped.join(", ")}`] : [])];
    const top = [...head, ...(left.length ? [`Left out to stay under ${DIGEST_MAX.toLocaleString("en-US")} characters: ${left.join("; ")}.`] : [])].join("\n");
    return [top, ...prs.slice(0, keep).map((p) => prSection(p, { polish }))].join("\n\n") + "\n";
  };
  let polish = true, keep = prs.length;
  let digest = render(polish, keep);
  while (digest.length > DIGEST_MAX && keep > 0) {
    if (polish && polishCount) polish = false;
    else keep--;
    digest = render(polish, keep);
  }
  return digest;
}

// ---- The tally: the factory retro's memory between runs, JSON in one HTML comment in the body of the home repo's
// "Factory retro" issue, found by its number (never its title; its comments are never read):
//   <!-- factory-retro-tally {"version": 1, "repos": [...], "lastStartedAt": ISO|null, "fixes": [...], "declined": [...]} -->
// fixes: {id, repo, cause ("file:line"), problem, phrases: [plain text], block (a key of RECORDED_BLOCKS),
//   before: {matched, of, from, to}, pr: {repo, number}, accepted (date), verdict (the last compare's, or null),
//   helped (retros in a row whose verdict was "seen less often")}.
// declined: {repo, cause, date}.
// Written with every "<" and ">" in its JSON escaped (\u003c, \u003e), so no string in it can end the comment.
export const TALLY_VERSION = 1;
export const TALLY_TITLE = "Factory retro";
const TALLY_START = "<!-- factory-retro-tally ";
const TALLY_END = " -->";

export const emptyTally = (repos) => ({ version: TALLY_VERSION, repos: [...repos], lastStartedAt: null, fixes: [], declined: [] });

const isTally = (t) => t !== null && typeof t === "object" && !Array.isArray(t) && typeof t.version === "number"
  && Array.isArray(t.repos) && Array.isArray(t.fixes) && Array.isArray(t.declined);

// Where an issue body's tally is: {tally, start, end} (end just past its " -->"), or null: no marker, or no JSON object
// of the tally's shape in it. Each " -->" after the marker is tried as its end in turn, so a hand-written tally with
// "-->" in a string still reads.
function tallySpan(body) {
  const text = String(body ?? "");
  const start = text.indexOf(TALLY_START);
  if (start < 0) return null;
  const from = start + TALLY_START.length;
  for (let end = text.indexOf(TALLY_END, from); end >= 0; end = text.indexOf(TALLY_END, end + 1)) {
    try {
      const tally = JSON.parse(text.slice(from, end));
      if (isTally(tally)) return { tally, start, end: end + TALLY_END.length };
    } catch { /* try the next " -->" */ }
  }
  return null;
}

// The tally in an issue body, or null (tallySpan's rules).
export const parseTally = (body) => tallySpan(body)?.tally ?? null;

const markerOf = (tally) => `${TALLY_START}${JSON.stringify(tally).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")}${TALLY_END}`;

// The issue body holding tally: body with its tally replaced and the text around it kept, or a new body when body is
// null. A body with no readable tally is an error: the caller never overwrites one it couldn't read.
export function renderTally(tally, body = null) {
  if (body === null) {
    return [`The factory retro's memory between runs: \`/swe-factory:factory-retro\` writes it after the owner answers.`,
      "Its JSON is the tally; edit it only by hand and with care.", "", markerOf(tally), ""].join("\n");
  }
  const span = tallySpan(body);
  if (!span) throw new Error("the issue holds no readable tally");
  return body.slice(0, span.start) + markerOf(tally) + body.slice(span.end);
}

// ---- Search phrases: plain text, matched ignoring case, never as regular expressions, against the full recorded text
// collect saves (full.json's prs[].recorded), one block of it.
// BODY_BLOCKS are the ones read from the description alone (readBody); the others take more reads.
export const BODY_BLOCKS = ["notes", "decisions", "handsOn", "cost", "stuck", "fixBeforeMerge", "worthFixingLater"];
export const RECORDED_BLOCKS = [...BODY_BLOCKS, "records", "ci"];

// Why a PR's recorded block couldn't be read, or null: the failed read retro.mjs named under "unread" that the
// block is made of. Such a PR says nothing about the problem, either way.
const READ_FOR = { records: /^(PR|spec #\d+) comments: /, ci: /^CI runs: / };
export const unreadFor = (recorded, block) => (recorded?.unread ?? []).find((u) => READ_FOR[block]?.test(u)) ?? null;

// Checks a fix's search: a block of RECORDED_BLOCKS and at least one non-blank phrase; → the phrases, or throws.
export function searchOf(block, phrases) {
  if (!RECORDED_BLOCKS.includes(block)) throw new Error(`not a block: ${block} (one of ${RECORDED_BLOCKS.join(", ")})`);
  const kept = (phrases ?? []).map((p) => String(p));
  if (!kept.length || kept.some((p) => !p.trim())) throw new Error("a search needs at least one phrase, none blank");
  return kept;
}

// Whether a PR's recorded block holds any of the phrases, ignoring case.
const holds = (recorded, block, phrases) => {
  const text = (recorded?.[block] ?? []).join("\n").toLowerCase();
  return phrases.some((p) => text.includes(p.toLowerCase()));
};

// The PRs of repo in prs ([{repo, number, merged_at, recorded}]) whose block holds a phrase:
// {matched, of, from, to (merge dates of the PRs counted, or null), prs: [numbers matched, oldest first]}.
export function countMatches(prs, repo, block, phrases) {
  const mine = prs.filter((p) => String(p.repo).toLowerCase() === String(repo).toLowerCase())
    .sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at));
  const hit = mine.filter((p) => holds(p.recorded, block, phrases));
  return { matched: hit.length, of: mine.length, from: mine.length ? date(mine[0].merged_at) : null, to: mine.length ? date(mine.at(-1).merged_at) : null, prs: hit.map((p) => p.number) };
}

// ---- compare's verdicts on an accepted fix. A lower count reads "seen less often", never "fixed": missing words
// prove nothing.
export const TOO_EARLY_UNDER = 10;
// before {matched, of}, after {matched, of}: the factory PRs of the fix's repo merged after its PR did.
export function verdictOf(before, after) {
  if (after.of < TOO_EARLY_UNDER) return "too early";
  // Halved at least: after.matched / after.of <= (before.matched / before.of) / 2, in integers.
  return after.matched * before.of * 2 <= before.matched * after.of ? "seen less often" : "didn't help";
}

// compare's line for a fix: "<repo> <cause> (fix <pr repo>#<n>): before X of Y[, after A of B]: <verdict>[ (<why>)]".
export function verdictLine(fix, { verdict, after = null, why = null }) {
  const b = fix.before ?? {};
  return `${fix.repo} ${fix.cause} (fix ${fix.pr?.repo}#${fix.pr?.number}): before ${b.matched} of ${b.of}${after ? `, after ${after.matched} of ${after.of}` : ""}: ${verdict}${why ? ` (${oneLineReason(why)})` : ""}`;
}

// ---- One run's changes to the tally, all written together after the owner answers (record).
export const TALLY_MAX = 20;
export const DECLINED_DAYS = 60;
export const HELPED_RUNS = 2;

const requireText = (v, what) => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  return v;
};
const repoName = (v, what) => {
  if (typeof v !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(v)) throw new Error(`${what} must be <owner/repo>`);
  return v;
};

// tally + {startedAt, verdicts: [{id, verdict}] (compare's), fixes: [{repo, cause, problem, phrases, block, pr: {repo,
// number}, before}] (before counted by the caller), declined: [{repo, cause}], remove: [ids]} at now →
// {tally, added: [ids], dropped: [ids], declinedAdded, declinedDropped}. In order: verdicts set (a "not read" changes
// nothing; "seen less often" adds one to helped, any other resets it), removed fixes and ones that helped
// HELPED_RUNS retros in a row dropped, the new ones added, declined entries over DECLINED_DAYS old dropped, then each
// list cut to its newest TALLY_MAX.
export function applyRun(tally, { startedAt, verdicts = [], fixes = [], declined = [], remove = [] }, now) {
  if (Number.isNaN(Date.parse(startedAt ?? ""))) throw new Error("startedAt must be an ISO time: when this retro started");
  if (tally.lastStartedAt === startedAt) throw new Error(`the run started at ${startedAt} is already recorded`);
  const today = date(new Date(now).toISOString());
  const byId = new Map(verdicts.map((v) => [v.id, v.verdict]));
  const dropped = [];
  const kept = [];
  for (const f of tally.fixes) {
    const v = byId.get(f.id);
    const g = v === undefined || v === "not read" ? f : { ...f, verdict: v, helped: v === "seen less often" ? (f.helped ?? 0) + 1 : 0 };
    if (remove.includes(g.id) || g.helped >= HELPED_RUNS) dropped.push(g.id);
    else kept.push(g);
  }
  let next = Math.max(0, ...tally.fixes.map((f) => Number(f.id) || 0));
  const added = fixes.map((f, i) => {
    const what = `fixes[${i}]`;
    const pr = f.pr ?? {};
    if (!Number.isInteger(pr.number) || pr.number <= 0) throw new Error(`${what}.pr.number must be a PR number`);
    return { id: ++next, repo: repoName(f.repo, `${what}.repo`), cause: requireText(f.cause, `${what}.cause`), problem: requireText(f.problem, `${what}.problem`),
      phrases: searchOf(f.block, f.phrases), block: f.block, pr: { repo: repoName(pr.repo, `${what}.pr.repo`), number: pr.number },
      before: f.before, accepted: today, verdict: null, helped: 0 };
  });
  const newDeclined = declined.map((d, i) => ({ repo: repoName(d.repo, `declined[${i}].repo`), cause: requireText(d.cause, `declined[${i}].cause`), date: today }));
  const fresh = tally.declined.filter((d) => !(Date.parse(today) - Date.parse(d.date) > DECLINED_DAYS * DAY));
  const allFixes = [...kept, ...added];
  const allDeclined = [...fresh, ...newDeclined];
  dropped.push(...allFixes.slice(0, Math.max(0, allFixes.length - TALLY_MAX)).map((f) => f.id));
  return {
    tally: { ...tally, lastStartedAt: startedAt, fixes: allFixes.slice(-TALLY_MAX), declined: allDeclined.slice(-TALLY_MAX) },
    added: added.map((f) => f.id), dropped,
    declinedAdded: newDeclined.length, declinedDropped: tally.declined.length + newDeclined.length - Math.min(TALLY_MAX, allDeclined.length),
  };
}

// ---- The guard on text bound for a public repo: does it name a covered private repo? A repo is named by its full
// name, anywhere in a line, or by its bare name as a whole word: not inside a longer name ("secret-apps",
// "my-vault-2"), where a name runs over letters, digits, "_" and "-", and a dot before it. Both in any case, with
// percent-encoding decoded. Refusing a word that only looks like a name costs a reword; letting a name through
// can't be undone.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const nameRe = (name) => new RegExp(`(?<![\\w.-])${escapeRe(name)}(?![\\w-])`, "i");
// Each run of %XX decoded; a run that isn't valid stays as it is, so one stray "%" hides nothing else.
const decoded = (line) => line.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
  try { return decodeURIComponent(run); } catch { return run; }
});

// text → [{repo, line}]: each private repo named and the first line (1-based) naming it.
export function privateNamesIn(text, privateRepos) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => decoded(l).toLowerCase());
  const out = [];
  for (const repo of privateRepos) {
    const full = repo.toLowerCase(), bare = nameRe(repo.split("/")[1]);
    const at = lines.findIndex((l) => l.includes(full) || bare.test(l));
    if (at >= 0) out.push({ repo, line: at + 1 });
  }
  return out;
}
