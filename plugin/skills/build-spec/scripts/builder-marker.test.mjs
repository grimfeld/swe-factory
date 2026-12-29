// node --test skills/build-spec/scripts/builder-marker.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, chmodSync, chownSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { markerDir, markerDirProblem, writeMarker, readMarker, handBack, recordWait, clearWait, originHead, localOriginHead, MAX_WAIT_MINUTES } from "./builder-marker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const markerCli = join(here, "builder-marker.mjs");
const fresh = () => ({ SHIP_BUILDER_MARKERS: mkdtempSync(join(tmpdir(), "markers-")) });
const cli = (args, env) => spawnSync(process.execPath, [markerCli, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("the default folder is per user: /tmp/ship-builder-<uid> (os.tmpdir() only on Windows)", () => {
  if (process.platform === "win32") return;
  assert.equal(markerDir({}), `/tmp/ship-builder-${process.getuid()}`);
});

test("the folder is made 0700, and a folder of ours left wider is narrowed to 0700", () => {
  const parent = mkdtempSync(join(tmpdir(), "markers-parent-"));
  const env = { SHIP_BUILDER_MARKERS: join(parent, "new") };
  assert.ok(writeMarker({ session: "s1", specs: [314] }, env));
  assert.equal(statSync(env.SHIP_BUILDER_MARKERS).mode & 0o777, 0o700);
  assert.equal(statSync(join(env.SHIP_BUILDER_MARKERS, "s1.json")).mode & 0o777, 0o600);
  const wide = { SHIP_BUILDER_MARKERS: join(parent, "wide") };
  mkdirSync(wide.SHIP_BUILDER_MARKERS, { mode: 0o777 });
  chmodSync(wide.SHIP_BUILDER_MARKERS, 0o777);
  assert.equal(markerDirProblem(wide), null);
  assert.equal(statSync(wide.SHIP_BUILDER_MARKERS).mode & 0o777, 0o700);
});

test("a folder that is a symlink, or another user's, is refused: no marker is written or read", () => {
  const parent = mkdtempSync(join(tmpdir(), "markers-parent-"));
  const real = mkdtempSync(join(tmpdir(), "markers-real-"));
  const link = { SHIP_BUILDER_MARKERS: join(parent, "link") };
  symlinkSync(real, link.SHIP_BUILDER_MARKERS);
  assert.match(markerDirProblem(link), /symlink|not a folder/);
  assert.equal(writeMarker({ session: "s1", specs: [314] }, link), null);
  assert.deepEqual(readdirSync(real), []);
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const theirs = { SHIP_BUILDER_MARKERS: join(parent, "theirs") };
    mkdirSync(theirs.SHIP_BUILDER_MARKERS, { mode: 0o700 });
    chownSync(theirs.SHIP_BUILDER_MARKERS, 4242, 4242);
    assert.match(markerDirProblem(theirs), /owned by uid 4242/);
    assert.equal(writeMarker({ session: "s1", specs: [314] }, theirs), null);
    assert.equal(readMarker("s1", theirs), null);
  }
});

test("CLI: an unsafe folder writes nothing, says why, and exits 0", () => {
  const parent = mkdtempSync(join(tmpdir(), "markers-parent-"));
  const link = join(parent, "link");
  symlinkSync(mkdtempSync(join(tmpdir(), "markers-real-")), link);
  const r = cli(["write", "--specs", "#314"], { SHIP_BUILDER_MARKERS: link, CLAUDE_CODE_SESSION_ID: "s1" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.marker, null);
  assert.match(out.reason, /hooks are off/);
});

test("writes are atomic: no temp file is left beside the marker", () => {
  const env = fresh();
  writeMarker({ session: "s1", specs: [314] }, env);
  handBack("s1", [314], env);
  recordWait("s1", 30, env);
  assert.deepEqual(readdirSync(env.SHIP_BUILDER_MARKERS), ["s1.json"]);
});

test("a second write merges into the marker instead of replacing it (a subagent shares the session id)", () => {
  const env = fresh();
  writeMarker({ session: "s1", specs: [303, 305], mode: "build", now: "2026-12-08T22:00:00.000Z" }, env);
  handBack("s1", [305], env);
  writeMarker({ session: "s1", specs: [305, 304], mode: "resume", now: "2026-12-08T23:30:00.000Z" }, env);
  const m = readMarker("s1", env);
  assert.deepEqual(m.specs, [303, 305, 304]);
  assert.deepEqual(m.handed_back, [305]);
  assert.equal(m.written_at, "2026-12-08T22:00:00.000Z");
  assert.equal(m.mode, "build");
});

test("hand-back records only the marker's own specs", () => {
  const env = fresh();
  writeMarker({ session: "s1", specs: [303, 305] }, env);
  handBack("s1", [305, 999], env);
  assert.deepEqual(readMarker("s1", env).handed_back, [305]);
  const r = cli(["handback", "--specs", "#1 #303"], { ...env, CLAUDE_CODE_SESSION_ID: "s1" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).ignored, [1]);
  assert.deepEqual(readMarker("s1", env).handed_back, [305, 303]);
});

test("wait records an open wait that expires, capped; unwait clears it", () => {
  const env = fresh();
  writeMarker({ session: "s1", specs: [314] }, env);
  const now = Date.parse("2026-12-08T22:00:00.000Z");
  recordWait("s1", 30, env, now);
  assert.equal(readMarker("s1", env).waiting_until, "2026-12-08T22:30:00.000Z");
  recordWait("s1", 10_000, env, now);
  assert.equal(Date.parse(readMarker("s1", env).waiting_until), now + MAX_WAIT_MINUTES * 60_000);
  clearWait("s1", env);
  assert.equal(readMarker("s1", env).waiting_until, undefined);
  assert.equal(recordWait("nobody", 30, env), null);
});

test("CLI: wait and unwait", () => {
  const env = { ...fresh(), CLAUDE_CODE_SESSION_ID: "s1" };
  writeMarker({ session: "s1", specs: [314] }, env);
  const w = cli(["wait", "--minutes", "20"], env);
  assert.equal(w.status, 0, w.stderr);
  const until = Date.parse(JSON.parse(w.stdout).waiting_until);
  assert.ok(until > Date.now() + 19 * 60_000 && until <= Date.now() + 20 * 60_000);
  assert.equal(cli(["unwait"], env).status, 0);
  assert.equal(readMarker("s1", env).waiting_until, undefined);
});

test("CLI: the path subcommand is gone", () => {
  const r = cli(["path"], { ...fresh(), CLAUDE_CODE_SESSION_ID: "s1" });
  assert.equal(r.status, 2);
});

test("the CLI's written marker is valid JSON ending in a newline", () => {
  const env = { ...fresh(), CLAUDE_CODE_SESSION_ID: "s1" };
  const r = cli(["write", "--specs", "#314", "--default", "main"], env);
  const text = readFileSync(JSON.parse(r.stdout).marker, "utf8");
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(JSON.parse(text).specs, [314]);
});

// A clone as a fresh cloud session has it, with no origin/HEAD, of a repository whose default branch is `name`.
function freshClone(name = "master", { fetched = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "origin-head-"));
  const remote = join(root, "origin.git");
  const dir = join(root, "work");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "--bare", remote);
  git("init", "-q", dir);
  git("-C", dir, "commit", "-q", "--allow-empty", "-m", "seed");
  git("-C", dir, "push", "-q", remote, `HEAD:refs/heads/${name}`);
  git("--git-dir", remote, "symbolic-ref", "HEAD", `refs/heads/${name}`);
  git("-C", dir, "remote", "add", "origin", remote);
  if (fetched) git("-C", dir, "fetch", "-q", "origin");
  spawnSync("git", ["-C", dir, "remote", "set-head", "origin", "-d"]); // newer gits set origin/HEAD on fetch
  return { dir, remote, git: (...args) => git("-C", dir, ...args) };
}

test("originHead: with no origin/HEAD it asks the remote, and keeps the answer in the clone", () => {
  const { dir, git } = freshClone("master");
  assert.equal(localOriginHead(dir), null);
  assert.equal(originHead(dir), "master");
  assert.equal(git("symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/master");
  assert.equal(localOriginHead(dir), "master");
  git("remote", "set-url", "origin", "/nonexistent.git");
  assert.equal(originHead(dir), "master", "a known origin/HEAD asks nobody");
});

test("originHead: the remote's answer stands when the clone never fetched that branch", () => {
  const { dir } = freshClone("master", { fetched: false });
  assert.equal(originHead(dir), "master");
  assert.equal(localOriginHead(dir), null, "no dangling origin/HEAD");
});

test("originHead: an odd branch name is returned whole, never read as an option", () => {
  for (const name of ["release/2.x", "-d"]) {
    const { dir } = freshClone(name);
    assert.equal(originHead(dir), name);
    assert.equal(localOriginHead(dir), name);
  }
});

test("originHead: with no answer, whichever of main and master was fetched, not recorded; else null", () => {
  const { dir, remote, git } = freshClone("master");
  execFileSync("git", ["--git-dir", remote, "update-ref", "--no-deref", "HEAD", git("rev-parse", "HEAD")]);
  assert.equal(originHead(dir), "master", "detached");
  git("remote", "set-url", "origin", "/nonexistent.git");
  assert.equal(originHead(dir), "master", "unreachable");
  assert.equal(localOriginHead(dir), null, "a guess isn't recorded");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(originHead(dir), "main", "main comes first");
  git("remote", "remove", "origin");
  assert.equal(originHead(dir), null, "no remote");
});

test("originHead: a remote that never answers is given up on", () => {
  const { dir, git } = freshClone();
  git("remote", "set-url", "origin", "ssh://example.invalid/x.git");
  git("config", "core.sshCommand", "sleep 30;:");
  const from = Date.now();
  assert.equal(originHead(dir, { timeout: 500 }), "master");
  assert.ok(Date.now() - from < 10_000);
});

test("originHead: the caller's askpass helper stays on, terminal prompts are off", () => {
  const { dir, git } = freshClone();
  const seen = join(dir, "seen");
  git("remote", "set-url", "origin", "ssh://example.invalid/x.git");
  git("config", "core.sshCommand", `echo "$GIT_ASKPASS $GIT_TERMINAL_PROMPT" > '${seen}';:`);
  const before = process.env.GIT_ASKPASS;
  process.env.GIT_ASKPASS = "/helper";
  try {
    originHead(dir);
  } finally {
    if (before === undefined) delete process.env.GIT_ASKPASS;
    else process.env.GIT_ASKPASS = before;
  }
  assert.equal(readFileSync(seen, "utf8").trim(), "/helper 0");
});
