// Configuration: one TOML file (default ~/.pr-daemon/config.toml).
// The web page edits the raw text, so comments survive; every save is parsed
// and validated first, and a bad file is never written.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { CONFIG_HOME, CREDENTIALS_HOME, DATA_HOME, HOME, WORK_HOME, parseAmount, parseDuration } from "./util.ts";

export { CONFIG_HOME, CREDENTIALS_HOME, DATA_HOME, HOME, WORK_HOME };

/** The login every workflow's GITHUB_TOKEN acts as (gh.ts re-exports it). */
export const ACTIONS_BOT = "github-actions[bot]";
export const CONFIG_PATH = process.env.PR_DAEMON_CONFIG ?? join(CONFIG_HOME, "config.toml");

/**
 * A repo's dev secrets (API keys its preview stack needs): one env file per
 * repo, `<credentials>/secrets/<org>__<repo>.env`, found from a worktree path
 * the way refsFor() finds its references. "" for a directory that isn't one of
 * pr-daemon's worktrees. The two roots are the same directory on a host
 * install; in a container the worktrees are on the work disk and the secrets
 * are on the read-only credentials mount. Pure.
 */
export function secretsFor(worktree: string, work = WORK_HOME, credentials = CREDENTIALS_HOME): string {
  const repo = repoOf(worktree, work);
  return repo ? join(credentials, "secrets", `${repo}.env`) : "";
}

/**
 * A repo's data directory, `<data>/<org>__<repo>/`: files the owner leaves for
 * the preview stack (a seed, a fixture, an export), outside every checkout so
 * nothing can commit them. "" for a directory that isn't one of pr-daemon's
 * worktrees. Pure.
 */
export function dataFor(worktree: string, work = WORK_HOME, data = DATA_HOME): string {
  const repo = repoOf(worktree, work);
  return repo ? join(data, repo) : "";
}

/** `<org>__<repo>` from a path under `<work>/worktrees/`, or "". */
function repoOf(worktree: string, work: string): string {
  const root = resolve(work, "worktrees") + sep;
  const abs = resolve(worktree) + sep;
  return abs.startsWith(root) ? abs.slice(root.length).split(sep)[0] : "";
}

/**
 * The repo's files, as paths, for the stack commands and the agents in that
 * worktree: `PR_DAEMON_SECRETS=<env file>` and `PR_DAEMON_DATA=<directory>`,
 * each only when it exists. Paths only, never contents: the project's `up`
 * reads what it wants, and an agent re-running `up` finds the same files.
 */
export function repoFilesEnv(worktree: string): Record<string, string> {
  const env: Record<string, string> = {};
  const f = secretsFor(worktree), d = dataFor(worktree);
  if (f && existsSync(f)) env.PR_DAEMON_SECRETS = f;
  if (d && existsSync(d)) env.PR_DAEMON_DATA = d;
  return env;
}

export interface RepoConfig {
  name: string;          // owner/repo
  base: string;          // "" = the repo's default branch
  up: string;            // start this branch's stack; last line of output = preview URL
  down: string;          // stop it
  check: string;         // "" = no harness check (trust the agent)
  /** Host header the app receives through the preview proxy: the public one, or its local one. */
  proxyHost: "public" | "upstream";
  /** Agents may edit .github/workflows/ and pr-daemon pushes it (flagged for your review), instead of holding it back. */
  workflows: boolean;
  /** github-actions[bot] may direct pr-daemon here, as an allowed user does. Private repos only. */
  actions: boolean;
  /** This repo's own review chain (`[[repos.steps]]`), instead of `[[review.steps]]`. */
  steps?: ReviewStep[];
  /** How a new PR's stack mode is chosen here; unset = `stacks.mode`. */
  stackMode?: StackChoice;
  /** The local gate on a CI-only branch: a check that needs no stack. "" = none, CI is the only test. */
  ciCheck: string;
}

/**
 * How a new branch's stack mode is chosen when its issue or PR has no mode
 * label yet: "auto" asks a short triage agent, the other two decide without
 * one. A mode label (`agent:stack`, `agent:ci-only`) always wins.
 */
export type StackChoice = "auto" | "stack" | "ci-only";

/**
 * One agent in the review chain that runs after a build or an adoption
 * (`[[review.steps]]`). Each is a fresh Claude session that sees only the PR.
 * A `comment` step writes a review; when it asks for changes (or lists
 * `### Just do` items) and `revise` is on, the builder implements it before
 * the next step runs. An `edit` step changes the code itself.
 */
export interface ReviewStep {
  name: string;
  /** A built-in prompt's name ("review"), a file under <config>/prompts/ ("simplify.md"), or the prompt's text. */
  prompt: string;
  /** Skills the agent loads with the Skill tool before it starts. */
  skills: string[];
  mode: "comment" | "edit";
  /** comment steps: the builder implements the review (with agent.auto_revise). */
  revise: boolean;
  model: string;          // "" = agent.model
  maxTurns: number;       // 0 = agent.max_turns
}

/**
 * Skills for the agents in a container: <config>/skills/<name>/SKILL.md. The
 * entrypoint links the container user's ~/.claude/skills here, so they sit
 * beside config.toml (backed up, edited from the host) and the agents find
 * them where Claude looks. A host install doesn't use it: its agents already
 * have the owner's own ~/.claude/skills.
 */
export const SKILLS_HOME = join(CONFIG_HOME, "skills");

/** Where a step's own prompt files live: next to config.toml. */
export const PROMPTS_HOME = join(dirname(CONFIG_PATH), "prompts");
/** pr-daemon's own prompts. */
export const BUILTIN_PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");

/** The chain you get with no [[review.steps]]: the one review pr-daemon always ran. */
export const DEFAULT_STEPS: ReviewStep[] = [{ name: "review", prompt: "review", skills: [], mode: "comment", revise: true, model: "", maxTurns: 0 }];

/**
 * What a step's `prompt` names: a built-in prompt (a bare name), a file in
 * PROMPTS_HOME (a name ending .md), or inline text (anything else). Pure.
 */
export function stepPromptKind(prompt: string): { kind: "builtin" | "file" | "text"; path?: string } {
  if (/^[\w-]+$/.test(prompt)) return { kind: "builtin", path: join(BUILTIN_PROMPTS, `${prompt}.md`) };
  if (/^[\w.-]+\.md$/.test(prompt)) return { kind: "file", path: join(PROMPTS_HOME, prompt) };
  return { kind: "text" };
}

function parseSteps(v: unknown, at: string, checkFiles: boolean): ReviewStep[] {
  if (!Array.isArray(v)) throw new Error(`${at} needs DOUBLE brackets, one block per step: [[${at}]]`);
  if (!v.length) throw new Error(`${at} is empty: leave it out for the default review, or add a step`);
  const steps = v.map((r: Raw, i) => {
    const where = `[[${at}]] #${i + 1}`;
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw new Error(`${where} must be a block of settings`);
    const name = str(r.name, "");
    if (!/^[\w-]+$/.test(name)) throw new Error(`${where}: name must be a short word (letters, digits, - or _), e.g. name = "security"`);
    const prompt = str(r.prompt, "").trim();
    if (!prompt) throw new Error(`${where} (${name}): set prompt = a built-in prompt ("review"), a file in ${PROMPTS_HOME} ("${name}.md"), or the prompt's text`);
    const k = stepPromptKind(prompt);
    if (checkFiles && k.path && !existsSync(k.path)) {
      throw new Error(`${where} (${name}): prompt "${prompt}" ${k.kind === "builtin" ? "isn't one of pr-daemon's prompts" : "doesn't exist"}: no file ${k.path}`);
    }
    const mode = oneOf(r.mode, ["comment", "edit"], "comment", `${where}: mode`);
    return {
      name, prompt, mode,
      skills: strList(r.skills, `${where}: skills`),
      revise: bool(r.revise, mode === "comment", `${where}: revise`),
      model: str(r.model, ""),
      maxTurns: num(r.max_turns, 0, `${where}: max_turns`),
    };
  });
  const dup = steps.map((s) => s.name).find((n, i, all) => all.indexOf(n) !== i);
  if (dup) throw new Error(`${at}: two steps are named "${dup}": names must differ`);
  for (const s of steps) if (s.mode === "edit" && s.revise) throw new Error(`[[${at}]] ${s.name}: revise applies to comment steps only (an edit step changes the code itself)`);
  return steps;
}

export interface PreviewConfig {
  domain: string;                         // "" = local URLs only
  proxy: "auto" | "binary" | "docker" | "off";
  tls: "auto" | "internal" | "off";
  dns: "" | "cloudflare";                 // set = one wildcard certificate via DNS-01, instead of one per host
  email: string;
  httpPort: number;
  httpsPort: number;
  publicPort: number | null;              // port in public URLs when you forward e.g. 443 → 8443
  admin: string;                          // Caddy admin API, host:port (local only)
  pageUser: string;                       // with pagePasswordHash: the status page at https://pr-daemon.<domain>, behind a login
  pagePasswordHash: string;               // bcrypt, from `caddy hash-password`; never the password itself
}

export interface Config {
  port: number;
  pollMs: number;
  label: string;
  allowedUsers: string[];   // empty = only the gh-authenticated user
  concurrency: number;      // agent jobs at once
  preventSleep: boolean;
  notify: boolean;          // desktop notification when the agent needs you (Daemon.attention)
  notifyOn: NoticeKind[];   // which kinds of notice to send at all
  budget: {
    windowMs: number;
    tokens: number | null;      // per window; null = unlimited
    perIssue: number | null;    // per issue, all runs; null = unlimited
    countCacheReads: boolean;
  };
  agent: {
    model: string;
    maxTurns: number;
    maxAttempts: number;
    autoRevise: boolean;
    stallMs: number;
    /** Claude Code marketplaces to add (owner/repo, URL or path), so `plugins` can be found. */
    marketplaces: string[];
    /** Claude Code plugins every agent gets (`name@marketplace`), installed by pr-daemon. */
    plugins: string[];
  };
  stacks: {
    healthEveryMs: number;
    autoRestart: boolean;
    /** How a new branch's stack mode is chosen (see StackChoice). */
    mode: StackChoice;
    /** The triage agent's model; "" = agent.model. */
    triageModel: string;
  };
  /** The project's own CI on a PR pr-daemon pushed. */
  checks: {
    watch: boolean;
    everyMs: number;
    fix: boolean;
    maxRounds: number;
  };
  /** Keeping each PR mergeable with its base branch. */
  merge: {
    watch: boolean;
    fix: boolean;
    behind: boolean;
    catchUp: boolean;
    maxRounds: number;
    maxFiles: number;
    humanPaths: string[];
  };
  /** The agents that review a PR after it is built or adopted, in order. */
  review: { steps: ReviewStep[] };
  preview: PreviewConfig;
  repos: RepoConfig[];
}

/** The kinds of "your move" notice (Daemon.attention), in the order the Config page lists them. */
export const NOTICE_KINDS = [
  { kind: "ready", label: "PR ready", detail: "a build is done: reviewed, and revised once if the review asked" },
  { kind: "revised", label: "Revised", detail: "a revise you asked for with /pr-daemon was pushed" },
  { kind: "replied", label: "Replied", detail: "an agent answered a /pr-daemon comment on an issue" },
  { kind: "ci", label: "CI fix", detail: "a fix for failing checks was pushed, or the agent made no change" },
  { kind: "merge", label: "Merge", detail: "a merge with the base needs you, or needs a look before merging" },
  { kind: "failed", label: "Failed", detail: "a job failed or gave up" },
  { kind: "paused", label: "Paused", detail: "a job is waiting for you to press Resume (not budget-window pauses)" },
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number]["kind"];
const KIND_NAMES: string[] = NOTICE_KINDS.map((k) => k.kind);

/**
 * Set one top-level `key = value` in the config TEXT, leaving every other line
 * (and that line's comment) alone, so the page's checkboxes can save without
 * flattening the file. A missing key goes after `after` if that is a top-level
 * key, otherwise before the first [table]. `value` is TOML, written as given.
 */
export function setTopLevel(text: string, key: string, value: string, after = "", comment = ""): string {
  const lines = text.split("\n");
  const tables = lines.findIndex((l) => /^\s*\[/.test(l));
  const end = tables < 0 ? lines.length : tables;
  const at = (k: string) => lines.slice(0, end).findIndex((l) => new RegExp(`^\\s*${k}\\s*=`).test(l));
  const i = at(key);
  if (i >= 0) {
    // A hand-written list can span lines: replace through its closing bracket.
    let j = i;
    const depth = (l: string) => (l.replace(/#.*$/, "").match(/\[/g) ?? []).length - (l.replace(/#.*$/, "").match(/\]/g) ?? []).length;
    for (let d = depth(lines[i]); d > 0 && j + 1 < end; ) d += depth(lines[++j]);
    const m = /^(\s*[\w-]+\s*=\s*)(.*?)(\s+#.*)?$/.exec(lines[i])!;
    lines.splice(i, j - i + 1, `${m[1]}${value}${j === i ? m[3] ?? "" : ""}`);
  } else {
    const a = after ? at(after) : -1;
    const line = `${key} = ${value}${comment ? `  # ${comment}` : ""}`;
    if (a >= 0) lines.splice(a + 1, 0, line);
    else if (tables >= 0) lines.splice(tables, 0, line, "");
    else lines.push(line);
  }
  return lines.join("\n");
}

export const DEFAULT_TOML = `# pr-daemon configuration.
# Edit here or in the web page (http://localhost:7377 → Config). Saved as-is.
# Changes apply live either way — pr-daemon watches this file. A file that
# doesn't parse is reported and ignored; it keeps running the last good one.
# Two settings still need a restart: "port" and "prevent_sleep".
#
# Everything pr-daemon keeps is under ~/.pr-daemon (or $PR_DAEMON_HOME), and
# it's all ordinary files you can open and inspect:
#
#   repos/<org>__<repo>/               the cached clone of each repo (fetched once, reused)
#   worktrees/<org>__<repo>/<branch>/  the checkout an agent works in, one per
#                                      branch; up, down and check run from here
#   out/<org>__<repo>/<branch>/        prompts, agent logs (*.jsonl), PR text, screenshots
#   refs/<org>__<repo>/<branch>/       read-only clones of other repos an agent was
#                                      asked to look at, kept out of the worktree
#   pr-daemon.db                       jobs, token ledger, stacks, events (SQLite)
#   pr-daemon.log                      the service log
#   caddy/                             generated Caddy config and certificates
#
# "just where" prints that with the branches checked out right now.

port = 7377              # status page: http://localhost:<port> (localhost only)
poll = "60s"             # how often to check GitHub
label = "agent"          # add this label to an issue to start a build
allowed_users = []       # who may direct the agent: add the label, write/edit labelled issues, and write
                         # /pr-daemon and PR comments the agent reads. [] = only you (the gh user).
                         # Setting it replaces that default, so list yourself too. github-actions[bot] is
                         # allowed per repo instead: actions = true under [[repos]]
concurrency = 1          # agent runs at the same time
prevent_sleep = true     # macOS: keep the machine awake while pr-daemon runs
notify = true            # desktop notification when the agent needs you: a PR ready, a fix pushed, a failure (terminal-notifier on macOS; notify-send on Linux)
notify_on = ["ready", "revised", "replied", "ci", "merge", "failed", "paused"]  # which notices to send (desktop, browser and Needs you);
                         # ready, revised, replied, ci, merge, failed, paused. The Config page has a checkbox for each

[budget]
window = "5h"            # rolling window, e.g. one Claude subscription window
# tokens = "40M"         # max tokens per window; leave unset for no limit
# per_issue = "10M"      # max tokens for one issue across all its runs
count_cache_reads = true # cache reads are ~90% of tokens; false counts only new tokens

[agent]
# model = ""             # Claude model; unset = claude's default
max_turns = 200          # per agent run
max_attempts = 3         # build → check → fix rounds before giving up
auto_revise = true       # let the builder answer the reviewer once, automatically (blockers + obvious follow-ups)
stall = "30m"            # no agent output for this long = stalled (kill, retry once)
# Claude Code plugins every agent gets (their skills, agents and commands).
# pr-daemon installs what's missing with claude's own commands, at startup and
# when you change these lines: in a container that's how they survive a rebuild.
# It only adds; a plugin taken off the list stays installed.
# marketplaces = ["anthropics/claude-plugins-official"]   # owner/repo, URL or path
# plugins = ["claude-security@claude-plugins-official"]  # name@marketplace; then a step can use
#                                                         # skills = ["claude-security:threat-model"]

[stacks]
health_every = "5m"      # check each preview URL
auto_restart = true      # restart a preview stack that stopped answering
                         # A stack is never stopped on a timer: it goes away when its PR or issue
                         # closes, when the label comes off, or when you press Tear down.
# Does a branch get a whole dev stack, or only your CI? Decided ONCE per issue
# or PR and kept as a label on it, which you can swap at any time:
#   agent:stack     the full stack and its preview URL (what pr-daemon always did)
#   agent:ci-only   no stack: agents test what runs without one (ci_check), and
#                   your repo's CI on the PR is the real test
# Swapping the label on an open PR starts or stops its stack on the next poll.
mode = "auto"            # how a new branch is decided when it has neither label:
                         #   "auto"    a short triage agent reads the issue (or PR) and the repo
                         #   "stack"   always the full stack, no triage
                         #   "ci-only" never a stack, no triage
                         # A repo can override it: stack_mode under its [[repos]] block.
# triage_model = ""      # the triage agent's model; unset = agent.model. A small model is enough

[checks]
# Your repo's own CI (GitHub Actions, or anything that reports a check or a
# commit status). pr-daemon pushes as you, so your normal CI runs on every
# push; this watches the result and puts an agent on it when it goes red.
watch = true             # read each open PR's checks and show them on the status page
every = "2m"             # how often to ask GitHub (only while a PR's preview stack exists)
fix = true               # when a check fails, run an agent to fix it (one round per failing commit)
max_rounds = 2           # automatic fix rounds per PR, then it stops and says so on the PR

[merge]
# Keeping each PR mergeable with its base branch (usually main). GitHub says
# when a PR has conflicts; pr-daemon then merges the base into the branch, an
# agent resolves the conflicts, your check runs, and the merge is pushed. It
# never rebases or force-pushes. It hands the PR to you instead (a comment, the
# status page, a desktop notification) when the conflicts are risky, when the
# check still fails, or when the agent isn't sure; a resolution it did push but
# wants you to look at is marked "needs your review".
watch = true             # read each open PR's mergeability and show it on the status page
fix = true               # on conflicts, merge the base in and have an agent resolve them
behind = false           # also merge when the base merely moved on (no conflicts, no agent, no tokens):
                         # for repos whose branch protection requires branches to be up to date
catch_up = true          # when a PR is idle (nothing running, nothing waiting on you) and merges cleanly, but
                         # the base has moved on: merge the base in, run the check, push. It doesn't wait for
                         # CI, and red CI on a PR that's behind gets the base merged in before a fix agent runs
max_rounds = 2           # agent conflict-resolution rounds per PR, then it stops and says so on the PR
max_files = 15           # more conflicted files than this is too big to hand to an agent: you're asked instead
human_paths = []         # conflicts in these paths always go to you, e.g. ["db/migrations/**", "*.lock"]
                         # (globs: * within a folder, ** across folders, a trailing / means everything under it)

[review]
# The agents that review a PR once it is built (or adopted), in order. Each
# [[review.steps]] block is one agent: a fresh Claude session that sees only
# the PR. With no blocks, there is one step: the review below.
#
#   mode = "comment"   it posts a review. When the review asks for changes, or
#                      lists "### Just do" items, the builder makes them and
#                      pushes (one round, needs agent.auto_revise), then the
#                      next step starts
#   mode = "edit"      it changes the code and commits. check runs: pass =
#                      pushed; fail = one fix round, then dropped (not pushed)
#
#   name       one word, shown on the PR
#   prompt     "review" or "simplify" (built in), a file in prompts/ next to
#              this one ("security.md"), or the prompt's text. Your own
#              prompt says only WHAT to look at; pr-daemon adds the rest
#   skills     loaded with the Skill tool before it starts. From a plugin in
#              [agent] plugins, the repo's .claude/skills/, skills/ next to
#              this file (container) or ~/.claude/skills/, or claude's own
#   revise     comment only; false = post the review, the builder does nothing
#   model      unset = agent.model
#   max_turns  unset = agent.max_turns
#
# Later steps are told what earlier ones found and what the builder did. At
# the end, every step's "### Needs a decision" items are in one comment, and
# you get one notification. /pr-daemon steps on a PR runs them again. A repo
# can have its own list: [[repos.steps]] under its [[repos]] block.
#
# EXAMPLE: simplify, then review, then a security review. To use it, add the
# two [agent] lines (pr-daemon installs the plugins), and replace the one
# [[review.steps]] block below with these three:
#
#   [agent]
#   marketplaces = ["cursor/plugins"]
#   plugins = ["pstack@cursor-plugins", "claude-security@claude-plugins-official"]
#
#   [[review.steps]]
#   name = "simplify"
#   prompt = "simplify"                 # built in: fewer comments, less complexity
#   mode = "edit"
#   skills = ["pstack:no-comments"]
#
#   [[review.steps]]
#   name = "review"
#   prompt = "review"                   # built in: the normal review
#   mode = "comment"
#
#   [[review.steps]]
#   name = "security"
#   prompt = "Look only for security problems: input that reaches a shell, SQL or HTML, secrets, auth checks."
#   mode = "comment"
#   skills = ["claude-security:threat-model"]
#   # model = "claude-opus-5-5"

[[review.steps]]
name = "review"
prompt = "review"
mode = "comment"

[preview]
# Public preview URLs: https://<branch>.<domain>, e.g. https://42-dark-mode.preview.example.com
# You point *.<domain> at this machine (DNS + port forwards for 80 and 443);
# pr-daemon runs Caddy and routes each branch's host to its local stack.
# domain = "preview.example.com"   # unset = local URLs only, no proxy
proxy = "auto"           # auto (caddy binary if installed, else Docker) | binary | docker | off
tls = "auto"             # auto = Let's Encrypt per branch host (needs 80+443 reachable) | internal = Caddy's own CA (testing) | off = plain http
# dns = "cloudflare"               # with tls = "auto": ONE wildcard certificate for *.<domain>, proved through your
#                                  # DNS provider's API: instant HTTPS for new previews, no per-host rate limits,
#                                  # branch names stay out of public certificate logs. Needs an API token
#                                  # (Zone > DNS > Edit) in $CLOUDFLARE_API_TOKEN or ~/.pr-daemon/cloudflare-token,
#                                  # and Caddy with the module: caddy add-package github.com/caddy-dns/cloudflare
# email = "you@example.com"        # for Let's Encrypt expiry notices
http_port = 80
https_port = 443
# public_port = 443                # the port people use, if you forward e.g. 443 → 8443
admin = "127.0.0.1:2019" # Caddy's admin API (stays local)
# The status page at https://pr-daemon.<domain>, behind a login. Both lines, or neither (then the
# page stays on localhost only). Anyone with the login can edit this file, and its commands run on
# this machine: use a long, unique password. The hash comes from caddy hash-password.
# page_user = "you"
# page_password_hash = "$2a$14$..."

# ============================================================================
# REPOSITORIES to watch. This is the only part you have to fill in.
#
# Each repo is one [[repos]] block. The DOUBLE brackets mean "another item in
# the list", so to watch more repos, repeat the whole block. Uncomment the two
# lines below (delete the "# ") to start with one:

# [[repos]]
# name = "your-org/your-repo"

# Three repos, with nothing but the defaults, look like this:
#
#   [[repos]]
#   name = "your-org/api"
#
#   [[repos]]
#   name = "your-org/website"
#
#   [[repos]]
#   name = "someone-else/their-repo"
#
# Order doesn't matter, and blank lines between blocks are fine.
#
# Everything except "name" is optional: leave a line out to get the default
# shown below. A block runs until the next [[repos]], so a repo's own settings
# go directly under its "name" — never after the next block's brackets:
#
#   [[repos]]
#   name = "your-org/api"
#   check = "just test"             # belongs to your-org/api
#
#   [[repos]]
#   name = "your-org/website"
#   check = ""                      # belongs to your-org/website
#
# The settings, with their defaults.
#
# up, down and check are ANY shell command: each is run with bash -lc from the
# root of the branch's worktree. "npm run preview", "docker compose up -d
# --wait && echo http://localhost:3000", "make up", "./scripts/up.sh" — all
# fine. The defaults name just recipes only by convention.
#
# What a project's commands have to do (hand this to an agent):
#   pr-daemon setup      or      http://localhost:7377/setup
#
#   base = ""                       # branch to build from; unset = the repo's default branch
#   up = "just pr-daemon-up"        # start the stack in the background; print its URL last
#   down = "just pr-daemon-down"    # stop it and delete its data (a restart sets PR_DAEMON_KEEP_DATA=1: keep it)
#   check = "just pr-daemon-check"  # must pass before a PR opens; "" = trust the agent
#   ci_check = ""                   # on a CI-only branch (agent:ci-only), the check instead of
#                                   # \`check\`: one that needs no stack (unit tests, a type check).
#                                   # "" = none: the PR opens and your CI is the test
#   stack_mode = "auto"             # this repo's stacks.mode: "auto", "stack" or "ci-only"
#   proxy_host = "public"           # Host header the app gets via the preview URL: "public" (the
#                                   # branch's public host) or "upstream" (its local host, for
#                                   # dev servers that reject unknown hosts)
#   workflows = false               # true: agents may edit .github/workflows/, and pr-daemon pushes
#                                   # it and flags it "needs your review". Needs a GitHub login
#                                   # that may push workflows (~/.pr-daemon/gh-tokens/<owner>, see the README's
#                                   # Safety section). false: such an edit is held back for you
#   actions = false                 # true: github-actions[bot] may direct the agent here, as an allowed
#                                   # user does (e.g. a workflow that opens a labelled issue when a deploy
#                                   # fails). Private repos only: ignored, with a warning, in a public one
`;

type Raw = Record<string, unknown>;

function str(v: unknown, d: string): string { return typeof v === "string" ? v : d; }
function num(v: unknown, d: number, name: string): number {
  if (v === undefined) return d;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${name} must be a non-negative number`);
  return v;
}
function bool(v: unknown, d: boolean, name: string): boolean {
  if (v === undefined) return d;
  if (typeof v !== "boolean") throw new Error(`${name} must be true or false`);
  return v;
}
function strList(v: unknown, name: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) throw new Error(`${name} must be a list of strings, e.g. ["db/migrations/**"]`);
  return v as string[];
}
function oneOf<T extends string>(v: unknown, options: readonly T[], d: T, name: string): T {
  if (v === undefined) return d;
  if (typeof v !== "string" || !options.includes(v as T)) throw new Error(`${name} must be one of: ${options.map((o) => o || '""').join(", ")}`);
  return v as T;
}
function dur(v: unknown, d: string, name: string): number {
  try { return parseDuration((v as string | number | undefined) ?? d); }
  catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
}
function amount(v: unknown, name: string): number | null {
  try { return parseAmount(v as string | number | undefined); }
  catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
}

/** Shown in errors: the shape of the repos list, for people who don't write TOML. */
const REPOS_EXAMPLE = `  [[repos]]
  name = "your-org/api"

  [[repos]]
  name = "your-org/website"`;

/** The review chain a repo runs: its own, or the global one. */
export const stepsFor = (cfg: Config, repo: RepoConfig): ReviewStep[] => repo.steps ?? cfg.review.steps;

/**
 * Parse + validate TOML text. Throws a readable error on any problem.
 * `checkFiles` also checks that every step's prompt file exists (off in tests
 * that only parse text).
 */
export function parseConfig(text: string, checkFiles = true): Config {
  let raw: Raw;
  try { raw = parse(text) as Raw; }
  catch (e) { throw new Error(`TOML syntax: ${(e as Error).message}`); }
  const b = (raw.budget ?? {}) as Raw, a = (raw.agent ?? {}) as Raw, st = (raw.stacks ?? {}) as Raw, pv = (raw.preview ?? {}) as Raw;
  const ck = (raw.checks ?? {}) as Raw, mg = (raw.merge ?? {}) as Raw, rv = (raw.review ?? {}) as Raw;
  const repos = (raw.repos ?? []) as Raw[];
  if (!Array.isArray(repos)) throw new Error(`repos needs DOUBLE brackets, one block per repository:\n\n${REPOS_EXAMPLE}`);
  const users = raw.allowed_users ?? [];
  if (!Array.isArray(users) || users.some((u) => typeof u !== "string")) throw new Error("allowed_users must be a list of GitHub usernames");
  if ((users as string[]).some((u) => u.toLowerCase() === ACTIONS_BOT)) {
    throw new Error(`allowed_users can't list ${ACTIONS_BOT}: every workflow in every repo acts as it. Set actions = true under each private repo's [[repos]] block that may use it instead`);
  }

  const cfg: Config = {
    port: num(raw.port, 7377, "port"),
    pollMs: dur(raw.poll, "60s", "poll"),
    label: str(raw.label, "agent"),
    allowedUsers: users as string[],
    concurrency: Math.max(1, num(raw.concurrency, 1, "concurrency")),
    preventSleep: bool(raw.prevent_sleep, true, "prevent_sleep"),
    notify: bool(raw.notify, true, "notify"),
    notifyOn: (() => {
      if (raw.notify_on === undefined) return KIND_NAMES as NoticeKind[];
      const on = strList(raw.notify_on, "notify_on");
      const bad = on.filter((k) => !KIND_NAMES.includes(k));
      if (bad.length) throw new Error(`notify_on: unknown ${bad.map((k) => `"${k}"`).join(", ")}; use any of ${KIND_NAMES.join(", ")}`);
      return on as NoticeKind[];
    })(),
    budget: {
      windowMs: dur(b.window, "5h", "budget.window"),
      tokens: amount(b.tokens, "budget.tokens"),
      perIssue: amount(b.per_issue, "budget.per_issue"),
      countCacheReads: bool(b.count_cache_reads, true, "budget.count_cache_reads"),
    },
    agent: {
      model: str(a.model, ""),
      maxTurns: num(a.max_turns, 200, "agent.max_turns"),
      maxAttempts: Math.max(1, num(a.max_attempts, 3, "agent.max_attempts")),
      autoRevise: bool(a.auto_revise, true, "agent.auto_revise"),
      stallMs: dur(a.stall, "30m", "agent.stall"),
      marketplaces: strList(a.marketplaces, "agent.marketplaces"),
      plugins: (() => {
        const ps = strList(a.plugins, "agent.plugins");
        const bad = ps.find((x) => !/^[\w.-]+(@[\w.-]+)?$/.test(x));
        if (bad) throw new Error(`agent.plugins: "${bad}" isn't a plugin name: write "name@marketplace", e.g. "code-review@claude-plugins-official"`);
        return ps;
      })(),
    },
    stacks: {
      healthEveryMs: dur(st.health_every, "5m", "stacks.health_every"),
      autoRestart: bool(st.auto_restart, true, "stacks.auto_restart"),
      mode: oneOf<StackChoice>(st.mode, ["auto", "stack", "ci-only"], "auto", "stacks.mode"),
      triageModel: str(st.triage_model, ""),
    },
    checks: {
      watch: bool(ck.watch, true, "checks.watch"),
      everyMs: dur(ck.every, "2m", "checks.every"),
      fix: bool(ck.fix, true, "checks.fix"),
      maxRounds: Math.max(0, num(ck.max_rounds, 2, "checks.max_rounds")),
    },
    merge: {
      watch: bool(mg.watch, true, "merge.watch"),
      fix: bool(mg.fix, true, "merge.fix"),
      behind: bool(mg.behind, false, "merge.behind"),
      catchUp: bool(mg.catch_up, true, "merge.catch_up"),
      maxRounds: Math.max(0, num(mg.max_rounds, 2, "merge.max_rounds")),
      maxFiles: Math.max(1, num(mg.max_files, 15, "merge.max_files")),
      humanPaths: strList(mg.human_paths, "merge.human_paths"),
    },
    review: { steps: rv.steps === undefined ? DEFAULT_STEPS : parseSteps(rv.steps, "review.steps", checkFiles) },
    preview: {
      domain: str(pv.domain, "").trim().replace(/^\*?\./, "").toLowerCase(),
      proxy: oneOf(pv.proxy, ["auto", "binary", "docker", "off"], "auto", "preview.proxy"),
      tls: oneOf(pv.tls, ["auto", "internal", "off"], "auto", "preview.tls"),
      dns: oneOf(pv.dns, ["", "cloudflare"], "", "preview.dns"),
      email: str(pv.email, ""),
      httpPort: num(pv.http_port, 80, "preview.http_port"),
      httpsPort: num(pv.https_port, 443, "preview.https_port"),
      publicPort: pv.public_port === undefined ? null : num(pv.public_port, 443, "preview.public_port"),
      admin: str(pv.admin, "127.0.0.1:2019"),
      pageUser: str(pv.page_user, "").trim(),
      pagePasswordHash: str(pv.page_password_hash, "").trim(),
    },
    repos: repos.map((r, i) => {
      const at = `[[repos]] block #${i + 1}`;
      if (typeof r !== "object" || r === null || Array.isArray(r)) throw new Error(`${at} must be a block of settings, not a bare value:\n\n${REPOS_EXAMPLE}`);
      const name = str(r.name, "");
      if (!name) throw new Error(`${at} has no name: add name = "owner/repo" under it`);
      if (name === "your-org/your-repo") throw new Error(`${at}: replace the example name "your-org/your-repo" with your own repository`);
      if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`${at}: name "${name}" must be "owner/repo", the two parts of its GitHub address`);
      return {
        name,
        base: str(r.base, ""),
        up: str(r.up, "just pr-daemon-up"),
        down: str(r.down, "just pr-daemon-down"),
        check: str(r.check, "just pr-daemon-check"),
        proxyHost: oneOf(r.proxy_host, ["public", "upstream"], "public", `${at}: proxy_host`),
        workflows: bool(r.workflows, false, `${at}: workflows`),
        actions: bool(r.actions, false, `${at}: actions`),
        ...(r.steps === undefined ? {} : { steps: parseSteps(r.steps, "repos.steps", checkFiles) }),
        ...(r.stack_mode === undefined ? {} : { stackMode: oneOf<StackChoice>(r.stack_mode, ["auto", "stack", "ci-only"], "auto", `${at}: stack_mode`) }),
        ciCheck: str(r.ci_check, ""),
      };
    }),
  };
  if (cfg.preview.domain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(cfg.preview.domain)) {
    throw new Error(`preview.domain "${cfg.preview.domain}" isn't a domain name (e.g. "preview.example.com")`);
  }
  if (cfg.preview.dns && cfg.preview.tls !== "auto") throw new Error(`preview.dns only applies to tls = "auto" (Let's Encrypt); remove it or set tls = "auto"`);
  if (!!cfg.preview.pageUser !== !!cfg.preview.pagePasswordHash) throw new Error("preview.page_user and preview.page_password_hash go together: set both to put the status page online, or neither");
  if (cfg.preview.pagePasswordHash && !/^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/.test(cfg.preview.pagePasswordHash)) {
    throw new Error("preview.page_password_hash must be a bcrypt hash, not the password: run `caddy hash-password` and paste what it prints");
  }
  if (cfg.preview.pageUser && cfg.preview.tls === "off") throw new Error('preview.page_user needs TLS: with tls = "off" the password would cross the network in the clear');
  if (!/^[\w.[\]:-]+:\d+$/.test(cfg.preview.admin)) throw new Error('preview.admin must be host:port, e.g. "127.0.0.1:2019"');
  if (cfg.pollMs < 10_000) throw new Error("poll must be at least 10s (GitHub rate limits)");
  const dup = cfg.repos.map((r) => r.name).find((n, i, all) => all.indexOf(n) !== i);
  if (dup) throw new Error(`${dup} has two [[repos]] blocks: keep one, with all of its settings under it`);
  return cfg;
}

export function readConfigText(): string {
  if (!existsSync(CONFIG_PATH)) {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, DEFAULT_TOML);
  }
  return readFileSync(CONFIG_PATH, "utf8");
}

export function loadConfig(): Config {
  return parseConfig(readConfigText());
}

/** Validate, then atomically replace the file. Returns the parsed config. */
export function saveConfigText(text: string): Config {
  const cfg = parseConfig(text);
  const tmp = `${CONFIG_PATH}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, CONFIG_PATH);
  return cfg;
}
