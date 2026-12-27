// Small shared helpers: human-readable amounts/durations, child processes, logging.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where pr-daemon keeps everything (config.ts re-exports it). */
export const HOME = process.env.PR_DAEMON_HOME ?? join(homedir(), ".pr-daemon");

// ---------- the roots ----------
// One directory on a laptop; four mounts in a container, because they want
// different treatment. Each defaults to HOME, so a host install is unchanged.
//
//   config       config.toml. Small, hand-written, worth backing up. Writable:
//                the status page saves it (atomically, by renaming inside this
//                directory — so it must be the mount, never a mounted file).
//   credentials  the logins: claude-token, gh-token, gh-tokens/<owner>,
//                cloudflare-token, secrets/<org>__<repo>.env. Backed up, and
//                nothing here is ever written by pr-daemon, so the container
//                mounts it read-only.
//   work         repos/, worktrees/, out/, refs/, assets/, caddy/, the
//                database and the log. Large, rebuildable, NOT backed up.
//                The database belongs here and not with the config: its rows
//                point at worktrees on this disk, so the two have to be lost
//                together or neither.
//   data         <org>__<repo>/: files the owner leaves for a repo's preview
//                stack (a seed, a fixture, an export), found by its `up` as
//                $PR_DAEMON_DATA. Backed up, and read-only in a container,
//                at the SAME path as on the host so a stack's compose file
//                can bind-mount from it. Defaults to HOME/data.
export const CONFIG_HOME = process.env.PR_DAEMON_CONFIG_HOME ?? HOME;
export const CREDENTIALS_HOME = process.env.PR_DAEMON_CREDENTIALS_HOME ?? HOME;
export const WORK_HOME = process.env.PR_DAEMON_WORK_HOME ?? HOME;
export const DATA_HOME = process.env.PR_DAEMON_DATA_HOME ?? join(HOME, "data");

// ---------- in a container ----------
// Preview stacks are started through the Docker socket, so their containers
// are pr-daemon's siblings on the host and their ports are published on the
// host, not in pr-daemon's network namespace: inside the container,
// "localhost" is no longer where the stacks are. This is the address that is
// (Docker's host-gateway, as `host.docker.internal`), empty on a host install.
export const LOCAL_HOST = process.env.PR_DAEMON_LOCAL_HOST?.trim() ?? "";

/** Whether this process is running inside a container (for `doctor` and the status page). */
export function inContainer(): boolean {
  return !!LOCAL_HOST || existsSync("/.dockerenv");
}

let gatewayIp = { at: 0, ip: "" };

/**
 * LOCAL_HOST as an address, for `curl --resolve` (which takes no names).
 * Docker's host-gateway doesn't move, so it's looked up once a minute and
 * never fatal: "" means "don't rewrite anything".
 */
export async function localHostIp(): Promise<string> {
  if (!LOCAL_HOST) return "";
  if (Date.now() - gatewayIp.at < 60_000) return gatewayIp.ip;
  // An address in the variable itself needs no lookup (and `dns` wouldn't do one).
  let ip = /^[\d.]+$/.test(LOCAL_HOST) ? LOCAL_HOST : "";
  if (!ip) {
    try { ip = (await lookup(LOCAL_HOST, { family: 4 })).address; }
    catch { ip = ""; }
  }
  gatewayIp = { at: Date.now(), ip };
  return ip;
}

/**
 * `curl` arguments that send a request for this URL to the host instead of
 * into the container, keeping the Host header and TLS name the server expects
 * — which plain rewriting to host.docker.internal would lose. Empty outside a
 * container.
 */
export async function viaHostCurl(url: string): Promise<string[]> {
  const ip = await localHostIp();
  if (!ip) return [];
  try {
    const u = new URL(url);
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return ["--resolve", `${u.hostname}:${port}:${ip}`];
  } catch { return []; }
}

/**
 * A local URL as seen from inside the container: "localhost" there is the
 * container itself, so it becomes the host's address. Anything else is left
 * alone — a name like `local.auth.local.nhost.run` is handled by the
 * /etc/hosts block instead, which keeps the Host header the app expects.
 * Pure: unit-tested.
 */
export function viaHost(url: string, host = LOCAL_HOST): string {
  if (!host || !url) return url;
  try {
    const u = new URL(url);
    if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) return url;
    u.hostname = host;
    return u.toString().replace(/\/$/, url.endsWith("/") ? "/" : "");
  } catch { return url; }
}

// ---------- human amounts: "40M", "1.5m", "500k", "2B", "40,000,000" ----------
const AMOUNT_SUFFIX: Record<string, number> = { "": 1, k: 1e3, m: 1e6, b: 1e9 };

export function parseAmount(input: string | number | undefined | null): number | null {
  if (input === undefined || input === null || input === "") return null;
  if (typeof input === "number") return input;
  const s = input.trim().toLowerCase().replace(/[,_\s]/g, "").replace(/tokens?$/, "");
  const m = /^(\d+(?:\.\d+)?)(k|m|b)?$/.exec(s);
  if (!m) throw new Error(`not an amount: "${input}" (try "40M", "500k", "1.5m")`);
  return Math.round(parseFloat(m[1]) * AMOUNT_SUFFIX[m[2] ?? ""]);
}

export function formatAmount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${+(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${+(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return String(n);
}

// ---------- durations: "5h", "30m", "90s", "1h30m", "7d" ----------
const DURATION_UNIT: Record<string, number> = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 };

export function parseDuration(input: string | number): number {
  if (typeof input === "number") return input * 1000; // bare numbers are seconds
  const s = input.trim().toLowerCase().replace(/\s/g, "");
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0, consumed = 0, m: RegExpExecArray | null;
  while ((m = re.exec(s))) { total += parseFloat(m[1]) * DURATION_UNIT[m[2]]; consumed += m[0].length; }
  if (!s || consumed !== s.length) throw new Error(`not a duration: "${input}" (try "5h", "30m", "1h30m")`);
  return total;
}

export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// ---------- child processes ----------
// The agent and the stack must behave as if a developer were at a terminal:
// drop CI=… (projects switch into "CI mode") and the markers of an enclosing
// Claude Code session (pr-daemon may be started from one; the agent must not
// think it's nested inside it). The DNS token is only for Caddy: agents and
// project commands never need it.
const DROP_ENV = new Set(["CI", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLOUDFLARE_API_TOKEN"]);

export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!DROP_ENV.has(k)) env[k] = v;
  const gh = ghAuth();
  if (gh.source === "file") env.GH_TOKEN = gh.token;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

// ---------- GitHub login ----------
// `gh`, and git through `gh auth git-credential`, use $GH_TOKEN when it's set.
// pr-daemon gives every child it starts a token from a file it owns, so
// pr-daemon, its agents and the project's commands all act through it rather
// than the owner's own gh login. A fine-grained token belongs to ONE account
// or organization, so there is one file per owner, `gh-tokens/<owner>`, and
// `gh-token` for any owner without one. Which owner is in play comes from
// asOwner(): each repo's poll and each job runs inside it, and everything they
// start (gh, git, agents, stacks) inherits it. Read on every use, like claude-token.
export const GH_TOKEN_FILE = join(CREDENTIALS_HOME, "gh-token");
export const GH_TOKENS_DIR = join(CREDENTIALS_HOME, "gh-tokens");
const owner = new AsyncLocalStorage<string>();

/** Run `fn` with `repo`'s owner's GitHub token for every child process it starts. */
export function asOwner<T>(repo: string, fn: () => T): T {
  return owner.run(repo.split("/")[0], fn);
}

/**
 * What a job is doing now, for the status page: `step()` names the step
 * (running `up`, pulling, the agent…), and sh() reports each output line of
 * the project's command. Set by the daemon around each job (`withSteps`);
 * outside one (the CLI, tests) both do nothing.
 */
export interface StepSink { step(label: string): void; output(line: string): void }
const steps = new AsyncLocalStorage<StepSink>();
export function withSteps<T>(sink: StepSink, fn: () => T): T { return steps.run(sink, fn); }
export function step(label: string): void { steps.getStore()?.step(label); }

/**
 * The question "which GitHub user is pr-daemon?" — not a repo's owner. Only
 * that question may borrow any owner's token (see ghTokenFile); a gh call for
 * a repo that runs outside asOwner() must not quietly get another owner's
 * fine-grained token and fail as a confusing 404.
 */
export const VIEWER = "*viewer*";

/** Run `fn` as the viewer question (gh.viewer(), doctor's "logged in as"). */
export function asViewer<T>(fn: () => T): T {
  return owner.run(VIEWER, fn);
}

/** The token file for an owner: `gh-tokens/<owner>` (any case, as GitHub names are), else `gh-token`. */
export function ghTokenFile(who = owner.getStore(), home = CREDENTIALS_HOME): string {
  let files: string[] = [];
  try { files = readdirSync(join(home, "gh-tokens")).sort(); } catch { /* no directory */ }
  if (who) {
    const hit = files.find((f) => f.toLowerCase() === who.toLowerCase());
    if (hit) return join(home, "gh-tokens", hit);
  }
  const fallback = join(home, "gh-token");
  // The viewer question (asViewer: gh.viewer(), which is who pr-daemon acts
  // as) would otherwise have no login at all in a container: there is no `gh auth login`
  // in there (the credentials mount is read-only and nothing can open a
  // browser), and without it the daemon starts up not knowing its own user,
  // which also leaves git without an identity to commit with. Any of the
  // tokens answers that question, because they are all the same GitHub user.
  if (who === VIEWER && !existsSync(fallback) && files.length && !ghOwnLogin()) return join(home, "gh-tokens", files[0]);
  return fallback;
}

/** Does gh have a login of its own (`gh auth login`)? In a container, never. */
function ghOwnLogin(): boolean {
  const dir = process.env.GH_CONFIG_DIR?.trim() || join(homedir(), ".config", "gh");
  return existsSync(join(dir, "hosts.yml"));
}

/**
 * Where pr-daemon's GitHub login comes from, for an owner (default: the one
 * asOwner() set): the service's environment, a token file, or gh's own login.
 * `fine` = a fine-grained token, whose permissions GitHub doesn't report back.
 */
export function ghAuth(who = owner.getStore()): { source: "env" | "file" | "gh"; file: string; token: string; fine: boolean; loose: boolean } {
  const env = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN)?.trim();
  if (env) return { source: "env", file: "", token: env, fine: env.startsWith("github_pat_"), loose: false };
  const file = ghTokenFile(who);
  try {
    const token = readFileSync(file, "utf8").replace(/^\s*(?:export\s+)?GH_TOKEN\s*=\s*/, "").replace(/["'\s]/g, "");
    if (token) return { source: "file", file, token, fine: token.startsWith("github_pat_"), loose: (statSync(file).mode & 0o077) !== 0 };
  } catch { /* no file: gh's own login */ }
  return { source: "gh", file: "", token: "", fine: false, loose: false };
}

/** One line for the status page and doctor: which login ghAuth() found. */
export function loginName(a: ReturnType<typeof ghAuth>): string {
  if (a.source === "env") return "$GH_TOKEN";
  if (a.source === "gh") return "gh's own login";
  return a.file.replace(homedir(), "~") + (a.fine ? "" : " (not a fine-grained token)");
}

export interface RunResult { code: number; stdout: string; stderr: string }

export interface RunOptions {
  cwd?: string;
  input?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  timeoutMs?: number;
  /** Own process group: background children (a preview stack) survive pr-daemon restarting. */
  detached?: boolean;
  /** Each line of output (stdout and stderr) as it arrives. */
  onLine?: (line: string) => void;
}

/** How long output may keep arriving after the process exits (or is killed) before we stop waiting for it. */
const STREAM_GRACE_MS = 2000;

/**
 * Run a command to completion, capturing output. Never throws on non-zero exit.
 *
 * Resolves on `close` (exit plus all output read), but never waits on the
 * streams alone: a background child that inherited our pipes (a project's `up`
 * starting its dev server) keeps them open forever, and `close` never comes.
 * So once the process has exited, or the timeout has killed it, we wait
 * STREAM_GRACE_MS for the rest of the output and then stop listening.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd, env: opts.env ?? cleanEnv(), shell: opts.shell ?? false, detached: opts.detached ?? false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", done = false, timedOut = false, exitCode: number | null = null;
    let grace: NodeJS.Timeout | undefined;
    const partial = { out: "", err: "" };
    const lines = (k: "out" | "err", d: Buffer) => {
      if (!opts.onLine) return;
      const parts = (partial[k] + d).split(/\r?\n|\r/);
      partial[k] = parts.pop() ?? "";
      for (const l of parts) if (l.trim()) opts.onLine(l);
    };
    child.stdout.on("data", (d) => { stdout += d; lines("out", d); });
    child.stderr.on("data", (d) => { stderr += d; lines("err", d); });
    const finish = (code: number | null, note = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(grace);
      child.stdout.destroy(); child.stderr.destroy();
      resolve({ code: code ?? 1, stdout, stderr: stderr + note });
    };
    const waitForStreams = (code: number | null, note: string) => {
      clearTimeout(grace);
      grace = setTimeout(() => finish(code, note), STREAM_GRACE_MS);
    };
    const timeoutNote = `\n[pr-daemon] timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)}s`;
    const timer = opts.timeoutMs ? setTimeout(() => {
      // The whole group when it has one: the command's own children are what
      // hold the pipes open, and killing only the shell would leave them.
      timedOut = true;
      try { if (opts.detached && child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { /* already gone */ }
      waitForStreams(null, timeoutNote);
    }, opts.timeoutMs) : undefined;
    child.on("error", (e) => { stderr += String(e); if (child.pid === undefined) finish(null); });
    child.on("exit", (code) => {
      exitCode = code;
      if (!timedOut) waitForStreams(code, "\n[pr-daemon] the command exited but a background process kept its output open; stopped reading it");
    });
    child.on("close", (code) => finish(code ?? exitCode, timedOut ? timeoutNote : ""));
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}

/** Run a shell command line (a project's up/down/check) in a directory. */
export function sh(line: string, cwd: string, o: { timeoutMs?: number; detached?: boolean; env?: Record<string, string> } = {}): Promise<RunResult> {
  const sink = steps.getStore();
  return run("bash", ["-lc", line], { cwd, timeoutMs: o.timeoutMs, detached: o.detached, env: cleanEnv(o.env), onLine: sink && ((l) => sink.output(l)) });
}

/** Like run() but throws with stderr on failure and returns trimmed stdout. */
export async function must(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")}… failed: ${(r.stderr || r.stdout).trim().slice(-800)}`);
  return r.stdout.trim();
}

export function tail(s: string, lines: number): string {
  return s.split("\n").slice(-lines).join("\n").trim();
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .split("-").slice(0, 5).join("-").slice(0, 40).replace(/-+$/, "");
}

/**
 * A desktop notification, best effort: terminal-notifier (clicking opens the
 * URL) or osascript on macOS, notify-send on Linux. Never throws.
 */
export function notify(title: string, body: string, url = ""): void {
  const fire = (cmd: string, args: string[], fallback?: () => void) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => fallback?.());
    child.unref();
  };
  if (process.platform === "darwin") {
    // osascript reads the text from argv, so nothing needs escaping.
    const osascript = () => fire("osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, url ? `${body}\n${url}` : body]);
    // One group per link (a PR, or a job on the status page): a newer notice about it replaces the older.
    fire("terminal-notifier", ["-title", title, "-message", body, "-group", notifyGroup(title, url), ...(url ? ["-open", url] : [])], osascript);
  } else if (process.platform === "linux") {
    fire("notify-send", ["--app-name=pr-daemon", title, url ? `${body}\n${url}` : body]);
  }
}

// Without a comment/review anchor: a link to one comment is still that PR's group (a status page #job-N stays its own).
const notifyGroup = (title: string, url: string) => `pr-daemon:${url.replace(/#(issuecomment|pullrequestreview)-\d+$/, "") || title}`;

/**
 * Take notifications off the desktop, best effort: terminal-notifier only
 * (osascript and notify-send can't remove what they showed). Never throws.
 */
export function unnotify(notices: { title: string; url: string }[]): void {
  if (process.platform !== "darwin") return;
  for (const g of new Set(notices.map((n) => notifyGroup(n.title, n.url)))) {
    const child = spawn("terminal-notifier", ["-remove", g], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  }
}

let notifierCache = { at: 0, name: "" };
/**
 * What notify() will use on this machine: terminal-notifier, osascript (macOS
 * without it: shown as "Script Editor", no click-to-open, often dropped when
 * run as a service), notify-send, or "" for nothing. Re-checked every 30s, so
 * installing one shows up without a restart.
 */
export function notifier(): string {
  if (Date.now() - notifierCache.at < 30_000) return notifierCache.name;
  const has = (cmd: string) => { try { execFileSync("which", [cmd], { stdio: "ignore" }); return true; } catch { return false; } };
  const name = process.platform === "darwin" ? (has("terminal-notifier") ? "terminal-notifier" : "osascript")
    : process.platform === "linux" && has("notify-send") ? "notify-send" : "";
  notifierCache = { at: Date.now(), name };
  return name;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function log(msg: string): void {
  process.stderr.write(`[pr-daemon ${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}
