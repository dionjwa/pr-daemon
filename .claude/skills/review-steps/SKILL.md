---
name: review-steps
description: Change the chain of review and editing agents pr-daemon runs on each PR ([[review.steps]] in config.toml), and the plugins and skills those agents use. Use when the owner asks to add, remove, reorder or change a review step, give a step a skill or a model, write a step's prompt, set a repo's own chain, or install a plugin for the agents.
---

# Changing the review steps

The owner asks in plain words ("add a security review after the review",
"simplify before anything else", "use opus for the review"). You change the
live `config.toml`, check it, and say what will happen on the next PR.
README.md "Review steps" is the user-facing reference; this is the procedure.

## Where things are

- **The live config:** `just config-check` prints its path on the first
  line. It is `$PR_DAEMON_CONFIG_DIR/config.toml` from `docker/.env` when that
  is set (the container), else `~/.pr-daemon/config.toml`. Below, `<config dir>`
  is its directory.
- **Prompt files:** `<config dir>/prompts/<name>.md`.
- **Skills the owner wrote:** `<config dir>/skills/<name>/SKILL.md`. In the
  container, this is the agents' `~/.claude/skills`.
- It is gitignored and is the owner's own file. Never commit it, and never
  put a secret, token or key in it.

## Steps

1. **Read the current state.** Run `just config-check` (it shows the chain,
   per-repo chains and plugins), and read the `[agent]` and `[review]`
   sections of the file.
2. **Say the change back** in one or two lines, with the resulting order,
   e.g. `simplify (edit) → review (comment) → security (comment)`. Ask first
   only when the request is unclear, when it removes a step the owner didn't
   name, or when it adds a marketplace or plugin (that is third-party code
   the agents will run: name its source).
3. **Write a draft** next to the live file: copy `config.toml` to
   `config.toml.draft` in `<config dir>` and edit the draft. Change only the
   lines the request needs. Keep every comment.
4. **Check it:** `just config-check <config dir>/config.toml.draft`. Fix it
   until it says valid.
5. **Put it live:** `mv <config dir>/config.toml.draft <config dir>/config.toml`.
   A rename is atomic, so the daemon never reads half a file. It reloads
   within 5 seconds, and a running daemon keeps its old config if the new
   one doesn't parse.
6. **Verify:** `just config-check` again. If you added plugins, check the
   status page events (`plugins: all N present`, `installed for the agents:
   …`, or a warning with the fix), or run `just container-doctor` (in a
   container) or `just doctor`.
7. **Report** in the hand-over form (`.claude/skills/hand-over/SKILL.md`):
   the new chain, that it applies to the next PR that is built or labelled,
   and how to run it on an open PR now: a comment `/pr-daemon steps` on that
   PR. Don't post that comment yourself.

## The format

```toml
[agent]
marketplaces = ["cursor/plugins"]           # only marketplaces claude doesn't know yet
plugins = ["pstack@cursor-plugins"]         # name@marketplace; pr-daemon installs them

[review]

[[review.steps]]
name = "simplify"                 # one word, unique in the list
prompt = "simplify"               # built in, a file in prompts/, or the text itself
mode = "edit"                     # "comment" (default) or "edit"
skills = ["pstack:no-comments"]   # loaded with the Skill tool before it starts
# model = "claude-opus-5-5"       # unset = agent.model
# max_turns = 80                  # unset = agent.max_turns

[[review.steps]]
name = "review"
prompt = "review"
# revise = false                  # comment only: post the review, the builder does nothing
```

TOML rules that are easy to break:

- `marketplaces` and `plugins` go **inside** the existing `[agent]` table,
  above its next `[table]` line. Never add a second `[agent]`.
- The `[[review.steps]]` blocks follow `[review]`. Their order **is** the
  run order.
- A repo's own chain is `[[repos.steps]]` blocks placed **directly after
  that repo's `[[repos]]` block**, before the next `[[repos]]`. Anywhere else,
  TOML gives them to a different repo. A repo with its own chain does not
  get the top-level one.

What `parseConfig()` refuses: a missing or non-one-word `name`, two steps
with the same name, a missing `prompt`, a `.md` prompt with no file in
`prompts/`, a `mode` other than `comment` or `edit`, `revise` on an edit
step, an empty list, and a plugin that isn't `name` or `name@marketplace`.

## What each choice does

- **comment:** posts a review. When it asks for changes, or lists items under
  `### Just do`, the builder makes them and pushes (one round; needs
  `agent.auto_revise = true`). Then the next step starts.
- **edit:** changes the code and commits. The project's check runs: pass, it
  is pushed; fail, one fix round, then it is dropped (kept on a local branch).
- **Order:** put edit steps that tidy (simplify, comments) **before** the
  reviews, so the reviews see the final code. Each later step gets the earlier
  reviews and the builder's answers, so a second review doesn't repeat the
  first.
- **Cost:** each step is a fresh agent, and each comment step can add a
  revise round, all inside the token budget. Say so when the owner adds
  several steps. The status page shows each job's tokens.
- **Prompts:** `review` and `simplify` are built in (`prompts/review.md`,
  `prompts/simplify.md` in this repo). A prompt the owner writes says only
  **what to look at**. pr-daemon wraps it in `prompts/step-comment.md` or
  `prompts/step-edit.md`, which say how to read the PR and how to write the
  review or commit. So don't repeat that in it. Short text goes inline. Use a
  file in `<config dir>/prompts/` when it is more than a few lines.

## Skills

A step's skill must exist where the agent runs, or the job gets a warning
event (`<step> didn't load <skill> …`). Before you name one, find it:

- **In a plugin:** read the marketplace's `.claude-plugin/marketplace.json`
  (e.g. `gh api repos/<owner>/<repo>/contents/.claude-plugin/marketplace.json
  --jq .content | base64 -d`), find the plugin's `source`, then list
  `<source>/skills/`. Each directory there is a skill, named
  `<plugin>:<dir>`. Some plugins have only agents or commands, and no skills.
  Plugins from `claude-plugins-official` need no `marketplaces` line:
  claude knows that marketplace already.
- **In the target repo:** its `.claude/skills/<name>/`.
- **Written by the owner:** create `<config dir>/skills/<name>/SKILL.md`, with
  `name` and `description` front matter. The container sees it at once.
- **Claude's own:** `code-review`, `simplify`, `security-review`.

pr-daemon only adds plugins. Taking one off the list leaves it installed. To
remove it, hand the owner the commands (`just container-shell`, then
`claude plugin uninstall <name>`).
