# Running another skill

Call a skill with the Skill tool when it lists it, passing the arguments. Call a ship skill only by its full name, `swe-factory:<name>`: a project can have its own skill with the same short name. Follow it in this session to the end, then go back to the caller's next step. Where the caller says it replaces or skips one of the skill's steps, the caller wins.

Don't use the Skill tool for:
- **a user-invoked skill** (`disable-model-invocation: true`): `implement-spec`, `to-tickets` and `retro`, and the ship skill `project-me`, which only the user starts: never run it for them, by reading it either;
- **a ship skill, when the skill you're following was itself read from a file**, such as in a routine's session or from a clone: read the next one from that same plugin root, even if the Skill tool lists it, because the listed copy may be another version;
- **any skill the Skill tool doesn't list**, or in a subagent without the Skill tool.

Run those, `project-me` apart, by reading them instead:

1. **Find its `SKILL.md`.**
   - A ship skill: `${CLAUDE_PLUGIN_ROOT}/skills/<name>/SKILL.md`.
   - Any other: `find -L ~/.claude ~/.agents -path '*/<name>/SKILL.md' | head -1`. A skill can be listed twice, once through a symlink (`~/.claude/skills/<name>` pointing into `~/.agents`); the first match, under `~/.claude`, is the one to use.
   - Not found: clone its repository (`git clone --depth 1 https://github.com/<owner>/<repo> /tmp/<owner>-<repo>`), then find it there with `find /tmp/<owner>-<repo> -path '*/<name>/SKILL.md'`. Ship skills come from grimfeld/swe-factory (under `plugin/skills/`); `implement-spec`, `to-tickets`, `retro` and `prototype` from mattpocock/skills (`prototype` is model-invocable, so it is called with the Skill tool and cloned only when missing). In a pull request or ticket, record that it ran from a clone.
2. **Fill in what the harness would have.** The file isn't expanded when you read it.
   - `${CLAUDE_SKILL_DIR}`: the folder holding that `SKILL.md`.
   - `${CLAUDE_PLUGIN_ROOT}`: the plugin's root, two folders above a ship skill's `SKILL.md`.
   - `$ARGUMENTS`: the arguments the caller passes.
3. **Follow it in this session, to the end.** Then go back to the caller's next step. Where the caller says it replaces or skips one of the skill's steps, the caller wins.

## Subagents' scratch folders

Subagents that run side by side must not write into the same folder: they overwrite each other.

- **`<scratch>`** is the session's scratchpad directory when it has one, else `.scratch/` in the repository, kept untracked (if `git check-ignore -q .scratch` fails, append `.scratch/` to `.git/info/exclude`).
- **Each subagent that writes files gets its own folder,** `<scratch>/<skill>-<n>/`: `<skill>` is the skill or task it runs, `<n>` the spec or issue number it works on, or a short slug when there is none.
- **The caller makes the folder before the dispatch** and gives its absolute path in the brief. The brief says to write only there and in the repository.
- **Two subagents never share a folder.** A subagent that needs another's output reads it from that one's folder, which its brief names.
