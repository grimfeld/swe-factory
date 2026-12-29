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
import { parseCost } from "../../build-spec/scripts/build-spec.mjs";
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

// The Stuck section's lines: a `Stuck` heading up to the next heading of the same or a higher level, or a `<!--`
// line (the bounds build-spec.mjs removeStuck uses).
function stuckLines(body) {
  const lines = String(body ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s+Stuck\s*$/i.test(l));
  if (start < 0) return [];
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.findIndex((l, i) => i > start && (/^<!--/.test(l.trim()) || (/^#{1,6}\s/.test(l) && l.match(/^#+/)[0].length <= level)));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
}

// Top-level list items of the lines from a heading matching `from` to the first line matching `to`.
const topItems = (lines) => lines.filter((l) => /^ ?[-*+]\s+\S/.test(l)).map((l) => l.replace(/^ ?[-*+]\s+/, "").replace(/\s+$/, ""));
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

// The digest's lines for one PR's records, routine lines dropped, in this order.
const PARTS = [
  ["notes", "Notes"], ["decisions", "Decisions"], ["handsOn", "After the hands-on test"], ["cost", "Cost"],
  ["stuck", "Stuck", { bare: true }], ["fixBeforeMerge", "Fix before merge"], ["worthFixingLater", "Worth fixing later"],
  ["records", "Records"], ["ci", "Failed CI"], ["unread", "Not read"],
];
const isPolish = (line) => /^\*\*Polish:\*\*/i.test(line);
function prSection(p, { polish = true } = {}) {
  const out = [`## ${p.repo}#${p.number} ${oneLine(p.title)} (merged ${String(p.merged_at).slice(0, 10)})`];
  const r = p.recorded;
  const kept = { ...r, notes: r.notes.filter((l) => !ROUTINE_NOTES.some((x) => x.test(l))), decisions: r.decisions.map((d) => d.split("\n")[0]),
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
export const DIGEST_MAX = 80_000;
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
    ...notRead.map((x) => `Not read: ${x.repo} (${oneLineReason(x.reason)})`)];
  const polishCount = prs.reduce((n, p) => n + p.recorded.worthFixingLater.filter(isPolish).length, 0);
  const render = (polish, keep) => {
    const dropped = prs.slice(keep).map((p) => `${p.repo}#${p.number}`);
    const left = [...(polish ? [] : [plural(polishCount, "Polish finding")]),
      ...(dropped.length === 1 ? [`the oldest PR: ${dropped[0]}`] : dropped.length ? [`the ${dropped.length} oldest PRs: ${dropped.join(", ")}`] : [])];
    const top = [...head, ...(left.length ? [`Left out to stay under 80,000 characters: ${left.join("; ")}.`] : [])].join("\n");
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
