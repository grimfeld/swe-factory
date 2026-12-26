import { test } from "node:test";
import assert from "node:assert/strict";
import { isVercelStatus, latestByCheck } from "./check-runs.mjs";

const run = (id, started_at, over = {}) => ({ id, name: "ci", started_at, app: 1, ...over });
const byName = (r) => [r.name];
const ids = (runs, identity = byName) => latestByCheck(runs, identity).map((r) => r.id);

test("the latest started_at wins, wherever it is in the list and whatever its id", () => {
  const older = run(9, "2026-12-22T10:00:00Z"), newer = run(2, "2026-12-22T10:05:00Z");
  assert.deepEqual(ids([older, newer]), [2]);
  assert.deepEqual(ids([newer, older]), [2]);
});

test("a run not started yet counts as the latest", () => {
  const started = run(9, "2026-12-22T10:00:00Z"), queued = run(2, null);
  assert.deepEqual(ids([started, queued]), [2]);
  assert.deepEqual(ids([queued, started]), [2]);
});

test("the highest id breaks a tie, compared as a number", () => {
  const at = "2026-12-22T10:00:00Z";
  assert.deepEqual(ids([run(9, at), run(10, at)]), [10]);
  assert.deepEqual(ids([run(10, null), run(9, null)]), [10]);
});

test("the caller's identity decides what is the same check", () => {
  const runs = [run(1, "2026-12-22T10:00:00Z"), run(2, "2026-12-22T10:05:00Z", { app: 9 }), run(3, "2026-12-22T10:10:00Z", { name: "lint" })];
  assert.deepEqual(ids(runs), [2, 3]);
  assert.deepEqual(ids(runs, (r) => [r.name, r.app]), [1, 2, 3]);
});

test("no runs, no checks; the runs come back as they were given", () => {
  assert.deepEqual(latestByCheck(undefined, byName), []);
  const only = run(1, null);
  assert.equal(latestByCheck([only], byName)[0], only);
});

test("isVercelStatus: Vercel, or Vercel – <project>, and nothing else", () => {
  for (const c of ["Vercel", "Vercel – synesis", "Vercel – synesis-site"]) assert.equal(isVercelStatus(c), true, c);
  for (const c of ["Vercel e2e", "Vercel –", "vercel", "ci/Vercel", "ship", "", null, undefined]) assert.equal(isVercelStatus(c), false, String(c));
});
