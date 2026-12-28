// The single long-running process: polls GitHub, queues jobs, runs them under
// the token budget, watches stacks, and serves the status page.
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants as fsc, existsSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { gate, issueUsed, windowState } from "./budget.ts";
import { parseConfig, saveConfigText, setTopLevel, CONFIG_PATH, NOTICE_KINDS, readConfigText, type Config } from "./config.ts";
import { AGENT_KINDS, dbInUseByContainer, IN_USE, IN_USE_BEAT_MS, openDb, Store, type Job, type JobKind, type Notice, type Stack } from "./db.ts";
import * as gh from "./gh.ts";
import * as git from "./git.ts";
import { syncHosts } from "./hosts.ts";
import { catchUpBlocker } from "./merge.ts";
import { pluginHelp, syncPlugins } from "./plugins.ts";
import { agentLog, CancelError, discussBranch, FailError, issueForPr, PauseError, JOBS, startChain, type Ctx } from "./pipeline.ts";
import { Proxy, pageUrl, publicUrl, serviceUrl, stackRoutes, STOP_WAIT_MS } from "./proxy.ts";
import { paths, setupDoc } from "./setup.ts";
import * as stack from "./stack.ts";
import { agentPids } from "./agent.ts";
import { chatTarget, jobMessages, joinMessages, type ChatMeta, type PageMessage } from "./chat.ts";
import { parseTranscript, type Entry } from "./transcript.ts";
import { asOwner, withSteps, CONFIG_HOME, CREDENTIALS_HOME, DATA_HOME, formatAmount, formatDuration, ghAuth, inContainer, loginName, notifier, notify, unnotify, WORK_HOME } from "./util.ts";

const MAX_HOUSEKEEPING = 2;      // teardown/restart jobs at once (no agent, no tokens)
/** The kinds the `agent` label itself starts, and that removing it cancels: one per issue (build) or PR (adopt). */
const TRIGGERED: JobKind[] = ["build", "adopt"];
const COMMAND = "/pr-daemon";    // the PR comment prefix that asks for a revision
/** Shutdown waits this long for running agents to exit (agent.ts SIGKILLs after 10s). */
const AGENT_STOP_MS = 12_000;
/** How often config.toml is re-read when its watch doesn't fire (a bind mount in a container). */
const CONFIG_RECHECK_MS = 5000;
/** Shutdown waits this long for Caddy to exit, then quits regardless. launchd's ExitTimeOut must be longer. */
export const EXIT_DEADLINE_MS = STOP_WAIT_MS + 10_000;

export class Daemon {
  store: Store;
  cfg: Config;
  proxy: Proxy;
  running = new Map<number, Ctx>();
  activity = new Map<number, string[]>();
  /** Each running job's current step: what it is doing, since when, and its command's last output line. */
  steps = new Map<number, { label: string; since: number; last: string }>();
  lastPollAt = 0;
  lastPollError = "";
  nextPollAt = 0;
  /** Each repo's open issues and PRs carrying the label, as of its last poll: the work with no stack yet. */
  labeled = new Map<string, gh.Issue[]>();
  /** Repos that set `actions = true` but are public, so the setting is ignored (warned once). */
  actionsPublic = new Set<string>();
  /** The GitHub login gh is authenticated as: everything pr-daemon does on GitHub is done as this user. */
  ghUser = "";
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private configWatcher: FSWatcher | null = null;
  private configTimer: NodeJS.Timeout | null = null;
  /** The exact text of the config we are running, so our own writes aren't re-read as edits. */
  private configOnDisk = "";
  /** The last parse error announced, so one broken save doesn't repeat in the event log. */
  private configError = "";
  /** The shutdown in progress, if any. */
  private stopping: Promise<void> | null = null;
  private quitting = false;
  /** Each running job's promise, so shutdown can wait for its agent to exit. */
  private inflight = new Map<number, Promise<void>>();

  constructor() {
    // Keep the text, not just the parsed config: the file watcher compares
    // against it to tell a real edit from the write we just made ourselves.
    this.configOnDisk = readConfigText();
    this.cfg = parseConfig(this.configOnDisk);
    // A read-only database (see openDb) would let this start and then die on
    // its first write. Say why instead, and how to do it.
    if (dbInUseByContainer()) {
      throw new Error(`pr-daemon is already running in a container on this work disk (${IN_USE} was touched in the last few minutes). Two daemons on one database lose each other's writes. Use the container (just container-up / just container-shell), or stop it first: just container-down`);
    }
    this.store = new Store(openDb());
    this.proxy = new Proxy(this.store, () => this.cfg);
    gh.onCommented((repo, n, url) => this.store.set(`last-comment:${repo}#${n}`, url));
  }

  get paused(): boolean { return this.store.get("paused") === "1"; }
  setPaused(p: boolean): void { this.store.set("paused", p ? "1" : "0"); this.store.event(p ? "paused: no new jobs will start" : "resumed"); }

  /**
   * The next move is the person's: record it (every status page with
   * notifications on shows it) and, with `notify`, put it on this desktop.
   */
  attention(n: Omit<Notice, "id" | "at">): void {
    this.store.event(`${n.title}: ${n.body}`.slice(0, 500), n.job_id, n.level === "bad" ? "error" : n.level === "warn" ? "warn" : "info");
    // Switched off in notify_on: the event log above is all it gets.
    if (n.kind !== "test" && !this.cfg.notifyOn.includes(n.kind)) return;
    // A link to an issue/PR goes straight to pr-daemon's newest comment there, as the Issues and PRs links do.
    const m = n.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)$/);
    const last = m && this.store.get(`last-comment:${m[1]}#${m[2]}`);
    if (last) n = { ...n, url: last };
    this.store.notice(n);
    if (this.cfg.notify) notify(n.title, n.body, n.url);
  }

  /** A checkbox on the Config page: one line of config.toml rewritten, comments and all else kept. */
  setNotify(o: { kind?: string; on: boolean }): string {
    const text = this.configText();
    const next = o.kind === undefined
      ? setTopLevel(text, "notify", String(o.on))
      : setTopLevel(text, "notify_on", `[${NOTICE_KINDS.map((k) => k.kind)
        .filter((k) => (k === o.kind ? o.on : parseConfig(text).notifyOn.includes(k))).map((k) => `"${k}"`).join(", ")}]`, "notify", "which notices to send: ready, revised, replied, ci, merge, failed, paused");
    this.saveConfig(next);
    return next;
  }

  /** From the Setup tab's test button: both paths at once, so a silent one is easy to spot. */
  testNotice(): void {
    const n = { title: "🔔 pr-daemon test", body: "If you can read this, notifications reach you.", url: this.statusUrl() };
    this.store.notice({ repo: "", number: 0, job_id: null, kind: "test", level: "ok", ...n });
    notify(n.title, n.body, n.url);
  }

  /** The status page (at one job), on its public address when it is online, else on this machine's. */
  statusUrl(jobId?: number): string { return `${pageUrl(this.cfg) || `http://localhost:${this.cfg.port}`}/${jobId ? `#job-${jobId}` : ""}`; }
  /** statusUrl() for a PR/issue comment: a local address says where it works. */
  statusLink(jobId?: number): string { return this.statusUrl(jobId) + (pageUrl(this.cfg) ? "" : " (on the pr-daemon machine)"); }

  start(): void {
    this.stopOrphans();
    const n = this.store.recoverRunning();
    if (n) this.store.event(`${n} job(s) were running when pr-daemon stopped; re-queued to resume`);
    this.store.event(`pr-daemon started (config ${CONFIG_PATH}, ${this.cfg.repos.length} repo(s))`);
    // So nothing on the host opens this database read-write while we hold it (see openDb).
    if (inContainer()) {
      const beat = () => { try { writeFileSync(IN_USE, `${hostname()}\n`); } catch { /* read-only work disk: the guard is the only loss */ } };
      beat();
      setInterval(() => { if (!this.quitting) beat(); }, IN_USE_BEAT_MS).unref?.();
    }
    if (process.platform === "darwin" && this.cfg.preventSleep) {
      spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", detached: true }).unref();
    }
    gh.viewer().then((u) => this.noteViewer(u), () => {});
    this.schedulePoll(1000);
    setInterval(() => this.tick(), 2000).unref?.();
    this.proxy.start();
    this.watchConfig();
    this.syncPlugins();
  }

  private pluginSync: Promise<void> = Promise.resolve();
  /**
   * Install the plugins config.toml lists ([agent] marketplaces / plugins)
   * that claude doesn't have yet. In the background, one run at a time: a
   * clone can take a while, and an agent that starts meanwhile just runs
   * without that plugin. A failure is a warning with the commands to do it by
   * hand, not a stop.
   */
  private syncPlugins(): void {
    const want = { marketplaces: this.cfg.agent.marketplaces, plugins: this.cfg.agent.plugins };
    if (!want.marketplaces.length && !want.plugins.length) return;
    this.pluginSync = this.pluginSync.then(async () => {
      const r = await syncPlugins(want);
      const { addMarketplaces, install, enable } = r.plan;
      if (!addMarketplaces.length && !install.length && !enable.length) {
        this.store.event(`plugins: all ${want.plugins.length} present${want.marketplaces.length ? ` (and ${want.marketplaces.length} marketplace${want.marketplaces.length === 1 ? "" : "s"})` : ""}`);
      }
      if (r.done.length) this.store.event(`installed for the agents: ${r.done.join(", ")}`);
      if (r.failed.length) {
        this.store.event(`couldn't install for the agents: ${r.failed.map((f) => `${f.what} (${f.error.split("\n").pop()})`).join("; ")}. ` +
          `To do it by hand:\n${pluginHelp(r.failed, inContainer())}\nthen check with: claude plugin list`, null, "warn");
      }
    }).catch((e) => this.store.event(`plugin install failed: ${(e as Error).message}`, null, "warn"));
  }

  /**
   * A hard-killed pr-daemon (SIGKILL, a crash) couldn't stop its agents, and
   * they keep working with nobody reading their output. Stop them before their
   * jobs resume the same sessions, so two agents never share a worktree. What
   * they were in the middle of is lost; the resumed session redoes it.
   */
  private stopOrphans(): void {
    const sessions = this.store.jobs(500).filter((j) => j.state === "running" && j.session_id).map((j) => j.session_id);
    if (!sessions.length) return;
    let ps = "";
    try { ps = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64e6 }); }
    catch (e) { this.store.event(`couldn't list processes to find leftover agents: ${(e as Error).message}`, null, "warn"); return; }
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const orphans = agentPids(ps, sessions).filter((o) => o.pid !== process.pid);
    for (const o of orphans) {
      this.store.event(`stopping a leftover agent (pid ${o.pid}, session ${o.session}) from before pr-daemon restarted`, null, "warn");
      try { process.kill(o.pid, "SIGTERM"); } catch {}
    }
    // Blocking is fine here: nothing else has started yet.
    const nap = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 40 && orphans.some((o) => alive(o.pid)); i++) Atomics.wait(nap, 0, 0, 250);
    for (const o of orphans.filter((o) => alive(o.pid))) { try { process.kill(o.pid, "SIGKILL"); } catch {} }
  }

  /**
   * Asked to quit from the status page or `pr-daemon stop`. Reply first, then
   * exit the way a signal would: Caddy stops with us, running jobs are
   * re-queued and resume their Claude session on the next start.
   */
  requestShutdown(): void {
    this.store.event("shutdown requested", null, "warn");
    setTimeout(() => {
      const done = (): never => process.exit(0);
      setTimeout(done, EXIT_DEADLINE_MS).unref();
      this.shutdown().then(done, done);
    }, 100);
  }

  /**
   * Stop polling and take the preview proxy down with us, waiting until Caddy
   * has exited. Running jobs are re-queued on the next start. Safe to call
   * twice (a signal arriving during a page-requested shutdown): both wait on
   * the same stop.
   */
  shutdown(): Promise<void> {
    this.stopping ??= this.doShutdown();
    return this.stopping;
  }

  private async doShutdown(): Promise<void> {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.configTimer) clearTimeout(this.configTimer);
    this.configWatcher?.close();
    this.configWatcher = null;
    this.store.event("pr-daemon is shutting down");
    rmSync(IN_USE, { force: true });    // the host may open the database again
    // Stop the agents too. The service lets children outlive pr-daemon (so
    // preview stacks survive a restart), and an agent left running would work
    // on alongside the resumed copy of its own session. Jobs stay `running`,
    // so the next start re-queues them and they resume their sessions.
    this.quitting = true;
    for (const ctx of this.running.values()) { ctx.halted = true; ctx.current?.kill("pr-daemon is shutting down"); }
    const agents = Promise.race([Promise.allSettled(this.inflight.values()), new Promise((r) => setTimeout(r, AGENT_STOP_MS).unref())]);
    await Promise.all([agents, this.proxy.shutdown()]);
  }

  // ------------------------------------------------------------ config
  saveConfig(text: string): Config {
    const cfg = saveConfigText(text);
    // Remember what we wrote, so the watcher sees this as "already running".
    this.configOnDisk = text;
    this.configError = "";
    return this.apply(cfg, "config saved");
  }
  configText(): string { return readConfigText(); }

  /** Swap in a new config and do the things that don't pick it up by themselves. */
  private apply(cfg: Config, why: string): Config {
    // A new preview domain renames every preview host, so the container's view
    // of them moves with it rather than waiting for the next poll.
    void syncHosts(cfg, this.store.stacks());
    const before = this.cfg;
    this.cfg = cfg;
    this.store.event(why);
    // Most readers call cfg() or this.cfg per use, so they just follow. These
    // two are fixed at startup and cannot be changed under a running process.
    if (before.port !== cfg.port) {
      this.store.event(`port ${before.port} -> ${cfg.port} takes effect when pr-daemon restarts`, null, "warn");
    }
    if (before.preventSleep !== cfg.preventSleep) {
      this.store.event(`prevent_sleep ${before.preventSleep} -> ${cfg.preventSleep} takes effect when pr-daemon restarts`, null, "warn");
    }
    if (before.pollMs !== cfg.pollMs) this.schedulePoll(1000);
    if (JSON.stringify([before.agent.marketplaces, before.agent.plugins]) !== JSON.stringify([cfg.agent.marketplaces, cfg.agent.plugins])) this.syncPlugins();
    return this.cfg;
  }

  /**
   * Watch config.toml so an edit made OUTSIDE the status page applies live too.
   *
   * Config changes are meant to apply live, but that was only true of the
   * Config page (which calls saveConfig). A hand edit of the file — or an edit
   * by an agent — sat there unread until the process restarted, and restarting
   * re-queues whatever was running. The symptom was silent: `doctor` reads the
   * file and said the preview proxy was configured while the running daemon
   * still had the old value and no proxy.
   *
   * Watch the DIRECTORY, not the file. saveConfigText writes `<config>.tmp` and
   * renames it over config.toml, and a watch on a path follows the inode it was
   * opened on — a file watch would survive exactly one save and then go deaf.
   */
  private watchConfig(): void {
    const name = basename(CONFIG_PATH);
    try {
      this.configWatcher = watch(dirname(CONFIG_PATH), (_type, filename) => {
        // The .tmp file lands in this directory too; only the real one counts.
        if (filename && filename !== name) return;
        // One save produces several events (a rename is a write then a rename,
        // and editors add their own), so settle first: reading immediately can
        // catch a half-written file, which then fails to parse for no reason.
        if (this.configTimer) clearTimeout(this.configTimer);
        this.configTimer = setTimeout(() => this.reloadConfig(), 250);
        this.configTimer.unref?.();
      });
      this.configWatcher.unref?.();
    } catch (e) {
      this.store.event(`cannot watch ${CONFIG_PATH} (${(e as Error).message}); edits need a restart`, null, "warn");
    }
    // And a re-read on a timer, because the watch can be deaf through no fault
    // of its own: a bind mount delivers no inotify events for an edit made
    // outside the container (Docker Desktop's file sharing drops them), so
    // config.toml opened in the owner's own editor would never be noticed.
    // reloadConfig() compares the text with what it last applied, so this
    // costs one read of a small file and makes the watch an optimisation
    // rather than the only mechanism.
    setInterval(() => this.reloadConfig(), CONFIG_RECHECK_MS).unref?.();
  }

  /** Re-read config.toml after an edit. A file that no longer parses is ignored, not applied. */
  private reloadConfig(): void {
    let text: string;
    try { text = readConfigText(); } catch { return; } // caught mid-rename; another event follows
    if (text === this.configOnDisk) return;            // our own save, or a touch that changed nothing
    let cfg: Config;
    try {
      cfg = parseConfig(text);
    } catch (e) {
      // Keep running the config we have. Announce each distinct error once:
      // an editor that saves on every keystroke would otherwise flood the log
      // while the file is briefly incomplete.
      const msg = (e as Error).message;
      if (msg !== this.configError) {
        this.configError = msg;
        this.store.event(`config.toml is invalid, still running the previous config: ${msg}`, null, "error");
      }
      return;
    }
    this.configOnDisk = text;
    this.configError = "";
    this.apply(cfg, `config reloaded: ${CONFIG_PATH} changed on disk`);
  }

  /** The contract a project has to meet, with this machine's paths filled in: GET /setup. */
  setupDoc(): string { return setupDoc(this.cfg, COMMAND); }

  // ------------------------------------------------------------ polling
  schedulePoll(inMs = this.cfg.pollMs): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.nextPollAt = Date.now() + inMs;
    this.pollTimer = setTimeout(() => this.poll(), inMs);
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const errors: string[] = [];
    try {
      // The container's view of the preview names, reconciled with the stacks
      // table once a poll (bringUp does it the moment a stack starts).
      await syncHosts(this.cfg, this.store.stacks());
      for (const repo of this.cfg.repos) {
        try { await asOwner(repo.name, () => this.pollRepo(repo.name)); }
        catch (e) { errors.push(`${repo.name}: ${(e as Error).message}`); }
      }
    } finally {
      this.lastPollAt = Date.now();
      if (errors.join() !== this.lastPollError && errors.length) this.store.event(`poll error: ${errors.join("; ")}`, null, "error");
      this.lastPollError = errors.join("; ");
      this.polling = false;
      this.schedulePoll();
    }
  }

  private async allowed(repo: string): Promise<string[]> {
    if (!this.ghUser) await this.noteViewer(await gh.viewer());
    const rc = this.cfg.repos.find((r) => r.name === repo);
    // `actions = true` in a public repo is a mistake to point out once, not to act on.
    if (rc?.actions && !(await gh.isPrivate(repo))) {
      if (!this.actionsPublic.has(repo)) this.store.event(`${repo} sets actions = true, but it isn't private, so ${gh.ACTIONS_BOT} can't direct pr-daemon there`, null, "warn");
      this.actionsPublic.add(repo);
    } else this.actionsPublic.delete(repo);
    return gh.allowedUsers(this.cfg.allowedUsers, rc);
  }

  private identity = false;

  /**
   * Who pr-daemon acts as, as soon as GitHub will say: start() asks, and the
   * first poll asks again if that failed, because everything downstream needs
   * it — the trust check, and a commit, which git refuses without an identity
   * (a container starts with no ~/.gitconfig at all).
   */
  private async noteViewer(u: string): Promise<void> {
    if (!u) return;
    if (this.ghUser !== u) this.store.event(`acting on GitHub as @${u}`);
    this.ghUser = u;
    if (this.identity) return;
    this.identity = true;
    const set = await git.ensureIdentity(u);
    if (set) this.store.event(`git had no identity here; commits now use ${set}`);
  }

  /** Who may trigger work: allowed_users, or else only the gh user (empty until that's known). */
  private allowedNow(): string[] {
    return this.cfg.allowedUsers.length ? this.cfg.allowedUsers : this.ghUser ? [this.ghUser] : [];
  }

  private async pollRepo(repo: string): Promise<void> {
    const { store, cfg } = this;
    const allowed = await this.allowed(repo);

    // 1. The label on an issue → build it. The label on a PR → adopt it
    //    (start its stack, then review it). Keyed by the label event, so
    //    removing and re-adding the label starts a fresh one.
    const items = await gh.labeled(repo, cfg.label);
    const labeled = new Set(items.map((i) => i.number));
    this.labeled.set(repo, items);
    for (const item of items) {
      const n = item.number;
      const isPr = gh.isPullRequest(item);
      const kind: JobKind = isPr ? "adopt" : "build";
      if (store.activeFor(repo, kind, n)) continue;
      const ev = await gh.lastLabeled(repo, n, cfg.label);
      if (!ev) continue;
      const key = `label:${repo}#${n}:${ev.id}`;
      if (store.hasTrigger(key)) continue;
      if (!gh.isListed(allowed, ev.actor)) {
        store.enqueue({ repo, kind, number: n, trigger_key: key, state: "ignored", reason: `label added by @${ev.actor}, who isn't allowed` });
        store.event(`ignored ${repo}#${n}: label added by @${ev.actor} (not in allowed_users)`, null, "warn");
        continue;
      }
      // Who added the label isn't enough: the text is what the agent is given
      // — an issue's is its instructions, a PR's is what it reviews — so
      // whoever wrote it (or edited it since) must be trusted too.
      const strangers = gh.untrustedWriters(await gh.provenance(repo, n), await gh.trustedAuthors(cfg.allowedUsers, cfg.repos.find((r) => r.name === repo)));
      if (strangers.length) {
        const why = gh.untrustedText(strangers);
        if (store.enqueue({ repo, kind, number: n, trigger_key: key, state: "ignored", reason: why })) {
          store.event(`ignored ${repo}#${n}: ${why}`, null, "warn");
          await gh.comment(repo, n, `🚫 **pr-daemon** won't ${isPr ? "work on" : "build"} this: ${why}. ${isPr ? gh.UNTRUSTED_PR_HELP : gh.UNTRUSTED_HELP}`);
        }
        continue;
      }
      // A PR's branch is recorded now, not when the job starts: the scheduler's
      // per-branch lock is keyed on it, and a `/pr-daemon` comment on the same
      // PR must not get its own agent in the same worktree.
      const branch = isPr ? (await gh.pr(repo, n)).head.ref : "";
      const id = store.enqueue({ repo, kind, number: n, trigger_key: key, branch, pr: isPr ? n : null });
      if (id) store.event(`queued ${kind} for ${repo}#${n} "${item.title}" (label by @${ev.actor})`, id);
    }

    // 2. Comments. On a PR pr-daemon works on (a stack row, or the label),
    //    any comment from an allowed user is feedback → revise it. Elsewhere
    //    only "/pr-daemon …" (or 😈/👿/:imp:/:smiling_imp:/:demon: …) counts:
    //    on another PR → revise it; on an issue → discuss it (an agent replies
    //    on the issue), or revise the PR pr-daemon already opened for it.
    //    pr-daemon's own comments carry gh.OURS, so they never count.
    const sinceKey = `comments-since:${repo}`;
    const since = store.get(sinceKey) ?? new Date(Date.now() - 10 * 60e3).toISOString(); // first run: don't replay history
    const startedAt = Date.now();
    const ours = new Set(store.stacks().filter((x) => x.repo === repo && x.pr).map((x) => x.pr as number));
    for (const c of await gh.commentsSince(repo, since)) {
      const n = Number(c.issue_url.split("/").pop());
      const onPr = c.html_url.includes("/pull/");
      const command = gh.parseCommand(c.body) !== null;
      // A plain comment from someone not allowed is just conversation: no row.
      if (!command && !gh.isListed(allowed, c.user.login)) continue;
      const feedback = gh.commentFeedback(c.body, onPr && (ours.has(n) || labeled.has(n)));
      if (feedback === null) continue;
      const key = `comment:${repo}:${c.id}`;
      if (store.hasTrigger(key)) continue;
      // The issue's own PR, while it's open: the comment is feedback on that work.
      const built = onPr ? undefined : store.stackForIssue(repo, n);
      const pr = onPr ? n : built?.pr ?? null;
      const kind: JobKind = pr ? "revise" : "discuss";
      if (!gh.isListed(allowed, c.user.login)) {
        store.enqueue({ repo, kind, number: pr ?? n, trigger_key: key, state: "ignored", reason: `${COMMAND} from @${c.user.login}, who isn't allowed` });
        continue;
      }
      if (pr && feedback.toLowerCase() === "steps") {
        // Run the review chain again from its first step, on the code as it is now.
        const branch = (await gh.pr(repo, pr)).head.ref;
        const id = startChain(store, repo, pr, branch, c.id, key);
        if (id) store.event(`queued the review steps for ${repo} PR #${pr} (${COMMAND} steps by @${c.user.login})`, id);
      } else if (pr) {
        const branch = (await gh.pr(repo, pr)).head.ref;
        const id = store.enqueue({ repo, kind: "revise", number: pr, branch, trigger_key: key, payload: { feedback, commentId: c.id } });
        if (id) store.event(`queued revise for ${repo} PR #${pr} (${command ? COMMAND : "comment"} by @${c.user.login}${onPr ? "" : ` on issue #${n}`})`, id);
      } else {
        const id = store.enqueue({ repo, kind: "discuss", number: n, branch: discussBranch(n), trigger_key: key, payload: { feedback, commentId: c.id } });
        if (id) store.event(`queued discuss for ${repo}#${n} (${COMMAND} by @${c.user.login})`, id);
      }
    }
    store.set(sinceKey, new Date(startedAt - 60e3).toISOString()); // overlap; ids dedupe

    // 3. The label came off: stop any work on that issue. The stack (if there
    //    is one) is cleaned up below once nothing is running on it.
    for (const j of store.jobs(200)) {
      if (j.repo !== repo || !TRIGGERED.includes(j.kind) || !["queued", "running", "paused"].includes(j.state) || labeled.has(j.number)) continue;
      if ((await this.unlabeled(repo, j.number)) === "removed") this.cancel(j.id, `the ${cfg.label} label was removed`);
    }

    // 4. Stacks: clean up when the PR or issue closes, or the label comes off;
    //    keep them healthy otherwise, and watch their PR's checks.
    for (const s of store.stacks().filter((x) => x.repo === repo)) {
      // One PR read per stack per poll, shared by cleanup and the checks watch.
      const pr = s.pr ? await gh.pr(repo, s.pr).catch(() => null) : null;
      const why = await this.cleanupReason(repo, s, labeled, pr);
      if (this.busy(repo, s.branch, s.issue)) {
        // Revisions and reviews on an abandoned branch: stop them, tear down next poll.
        if (why.labelRemoved) for (const j of this.activeFor(repo, s.branch, s.issue)) this.cancel(j.id, why.text);
        continue;
      }
      if (why.text) {
        const id = store.enqueue({ repo, kind: "teardown", number: s.issue, branch: s.branch, trigger_key: `teardown:${repo}:${s.branch}:${s.created_at}`,
          payload: { deleteBranch: true, closePr: why.labelRemoved, why: why.text } });
        if (id) store.event(`queued teardown of ${s.branch} (${why.text})`, id);
        continue;
      }
      // Torn down by hand: parked until Restart (or a /pr-daemon comment brings
      // it up). Nothing automatic acts on it, since that would bring it back.
      if (s.stopped_at) continue;
      if (this.pollMode(repo, s, pr)) continue;
      await this.pollPull(repo, s, pr);
      await this.pollMerge(repo, s, pr);
      await this.pollChecks(repo, s, pr);
      await this.pollHealth(repo, s);
    }

    // 5. Notices about an issue or PR that closed with no stack left to tear
    //    down (a build that failed before it had one, a stack torn down by
    //    hand): clear them. Teardown clears the ones that have a stack.
    const covered = new Set(store.stacks().filter((x) => x.repo === repo).flatMap((x) => [x.issue, x.pr ?? 0]));
    const loose = new Set(store.notices().filter((x) => x.repo === repo && x.number > 0 && !covered.has(x.number) && !labeled.has(x.number)).map((x) => x.number));
    for (const n of loose) {
      if ((await gh.issue(repo, n).catch(() => null))?.state !== "closed") continue;
      const gone = store.clearNotices(repo, [n]);
      if (gone.length) { unnotify(gone); store.event(`cleared ${gone.length} notice(s) about ${repo}#${n}: it closed`); }
    }
  }

  /**
   * The mode label on the PR (`agent:stack` / `agent:ci-only`) is the
   * person's lever: when it no longer matches the row, start or stop the
   * stack. Only on an open PR, never while work is on the branch (the loop
   * skips busy branches), and no label at all changes nothing, so a PR from
   * before mode labels keeps the stack it has. Queues one job; true if it did.
   */
  private pollMode(repo: string, s: Stack, pr: gh.PR | null): boolean {
    if (!pr || pr.state !== "open") return false;
    const want = gh.modeFromLabels(pr.labels ?? [], this.cfg.label);
    if (!want || want === (s.mode === "ci" ? "ci" : "stack")) return false;
    // busy() doesn't count teardowns, so a switch already queued is found here.
    const mine = this.store.jobs(200).filter((j) => j.repo === repo && j.branch === s.branch && j.trigger_key.startsWith("mode:"));
    if (mine.some((j) => ["queued", "running"].includes(j.state))) return true;
    // One that failed (the trust check, say) isn't retried every poll: only once the PR's head moves.
    const last = mine.sort((a, b) => b.id - a.id)[0];
    if (last?.state === "failed" && last.trigger_key.includes(`:${want}:`) && last.trigger_key.endsWith(`:${pr.head.sha}`)) return false;
    const id = this.store.enqueue(want === "ci"
      ? { repo, kind: "teardown", number: s.issue, branch: s.branch, pr: s.pr, trigger_key: `mode:${repo}:${s.branch}:ci:${Date.now()}:${pr.head.sha}`, payload: { toCi: true } }
      : { repo, kind: "restart", number: s.issue, branch: s.branch, pr: s.pr, trigger_key: `mode:${repo}:${s.branch}:stack:${Date.now()}:${pr.head.sha}`, payload: { toStack: true } });
    if (id) this.store.event(`PR #${s.pr} is labelled ${want === "ci" ? "CI only" : "for a stack"}: queued ${want === "ci" ? "stopping its stack" : "starting its stack"}`, id);
    return !!id;
  }

  /**
   * A push to the PR that this worktree doesn't have (made on another
   * machine, say): queue a `pull`, so the running stack reloads it. One per
   * GitHub head sha, so a pull that can't fast-forward isn't retried.
   */
  private async pollPull(repo: string, s: Stack, pr: gh.PR | null): Promise<void> {
    if (!pr || pr.state !== "open" || !existsSync(s.worktree)) return;
    const local = await git.head(s.worktree).catch(() => "");
    if (!local || local === pr.head.sha) return;
    const id = this.store.enqueue({ repo, kind: "pull", number: s.issue, branch: s.branch, pr: s.pr,
      trigger_key: `pull:${repo}:${s.branch}:${pr.head.sha}` });
    if (id) this.store.event(`${s.branch} is at ${pr.head.sha.slice(0, 7)} on GitHub, ${local.slice(0, 7)} here; queued pull`, id);
  }

  /**
   * Is this stack still serving? Two probes, because they answer different
   * questions (see stack.previewHealth): the stack's own address says whether
   * the app is running, the public preview URL says whether a person can use
   * it. Only the first is something a restart can fix.
   */
  private async pollHealth(repo: string, s: Stack): Promise<void> {
    const { store, cfg } = this;
    if (!s.url || Date.now() - (s.checked_at ?? 0) <= cfg.stacks.healthEveryMs) return;
    const pub = publicUrl(cfg, s.branch);
    const local = await stack.probe(s.url);
    const publicCode = pub ? await stack.probe(pub) : null;
    const h = stack.previewHealth(local, publicCode);
    const error = stack.healthMessage(h, { url: s.url, pub, repo, local, publicCode });
    const was = stack.stackState(s);
    store.upsertStack({ repo, branch: s.branch, issue: s.issue, worktree: s.worktree,
      healthy: h.state === "down" ? 0 : 1, public_ok: publicCode === null ? -1 : h.state === "up" ? 1 : 0,
      local_code: local, public_code: publicCode, error, checked_at: Date.now() });
    if (h.state !== was) {
      if (h.state !== "up") store.event(`stack ${s.branch} is ${h.state}: ${error}`, null, "warn");
      else if (was !== "unknown") store.event(`stack ${s.branch} is serving again`, null, "info");
    }
    // A restart can only help when the stack itself is down. A preview URL
    // that doesn't reach a running stack is the proxy's or the app's Host
    // handling, and restarting would just lose the app. Nor while work is on
    // the branch: its stack may be mid-`up`, and a restart queued behind that
    // work would run `down` on a stack that has since come back.
    if (h.state === "down" && cfg.stacks.autoRestart && !store.pendingOn(repo, s.branch, 0)) {
      const id = store.enqueue({ repo, kind: "restart", number: s.issue, branch: s.branch, trigger_key: `restart:${repo}:${s.branch}:${Math.floor(Date.now() / cfg.stacks.healthEveryMs)}` });
      if (id) store.event(`stack ${s.branch} isn't answering; queued restart`, id, "warn");
    }
  }

  /**
   * The repo's own checks on a PR pr-daemon pushed. pr-daemon pushes as the
   * owner, so normal CI runs; this reads the verdict, shows it on the page,
   * and when it's red puts an agent on it — once per head commit (the trigger
   * key is the sha) and at most `checks.max_rounds` times per PR, so a fix
   * that doesn't fix it can't loop.
   */
  private async pollChecks(repo: string, s: Stack, pr: gh.PR | null): Promise<void> {
    const { store, cfg } = this;
    if (!cfg.checks.watch || !pr || pr.state !== "open") return;
    if (Date.now() - (s.checks_at ?? 0) <= cfg.checks.everyMs) return;
    const c = await gh.checks(repo, pr.head.sha);
    store.upsertStack({ repo, branch: s.branch, issue: s.issue, worktree: s.worktree,
      checks_state: c.state, checks_detail: c.summary, checks_sha: pr.head.sha, checks_at: Date.now() });
    if (c.state !== "failure") return;
    // Something else just queued on the branch (a merge for conflicts): let it
    // land first; its push gets its own CI run.
    if (this.busy(repo, s.branch, s.issue)) return;
    // Behind the base: merge it in before an agent goes looking. The failure
    // may be the base's own, already fixed there, and either way the fix has
    // to be tested on the merged code. Once that's been tried for this head
    // and base tip (catchUp() returns false), a red head gets its agent.
    if (cfg.merge.watch && cfg.merge.catchUp && await this.catchUp(repo, s, pr, gh.mergeability(pr), true)) return;

    // One decision per failing commit: a re-run of the same commit, or another
    // poll, must not queue a second agent.
    const key = `ci:${repo}#${pr.number}:${pr.head.sha}`;
    if (store.hasTrigger(key)) return;
    const names = c.failing.map((f) => f.name).join(", ");
    const ignore = (reason: string): boolean => !!store.enqueue({ repo, kind: "ci", number: pr.number, branch: s.branch, trigger_key: key, state: "ignored", reason });

    // Watching without fixing: record the decision (so it isn't taken twice)
    // and leave it on the page. max_rounds = 0 means the same thing.
    if (!cfg.checks.fix || cfg.checks.maxRounds === 0) {
      const why = cfg.checks.fix ? "checks.max_rounds is 0" : "checks.fix is off";
      if (ignore(`checks failing (${names}); ${why}`)) store.event(`${repo} PR #${pr.number}: ${names} failing on GitHub (${why})`, null, "warn");
      return;
    }
    const rounds = store.countJobs(repo, "ci", pr.number);
    if (rounds >= cfg.checks.maxRounds) {
      if (!ignore(`checks failing (${names}); ${rounds} fix round(s) already used`)) return;
      store.event(`${repo} PR #${pr.number}: ${names} still failing after ${rounds} fix round(s); leaving it to you`, null, "warn");
      // Say it once per PR. Every later commit that fails is somebody else's
      // now, and a comment on each would just be nagging.
      const said = `ci-gave-up:${repo}#${pr.number}`;
      if (store.get(said)) return;
      store.set(said, String(Date.now()));
      await gh.setStatus(repo, s.issue, cfg.label, "failed").catch(() => {});
      await gh.comment(repo, pr.number, `🧪 **pr-daemon**: the checks are still failing (${c.summary}) after ${rounds} fix round(s), so it stopped trying.\n\n` +
        `Ask for another attempt with a PR comment starting \`${COMMAND}\`, or raise \`checks.max_rounds\` in the config.`).catch(() => {});
      return;
    }
    const id = store.enqueue({ repo, kind: "ci", number: pr.number, branch: s.branch, trigger_key: key, pr: pr.number,
      payload: { sha: pr.head.sha, failing: names } });
    if (id) store.event(`${repo} PR #${pr.number}: ${names} failing on GitHub; queued a fix (round ${rounds + 1} of ${cfg.checks.maxRounds})`, id, "warn");
  }

  /**
   * Does the PR still merge into its base? GitHub answers on the PR read the
   * poll already made, so this costs nothing. Conflicts (or, with
   * `merge.behind`, a base that moved on) queue a merge job: once per head
   * commit, so an attempt that hands over to a human isn't repeated until
   * someone pushes. The round cap is on agent runs, enforced again in the job.
   */
  private async pollMerge(repo: string, s: Stack, pr: gh.PR | null): Promise<void> {
    const { store, cfg } = this;
    if (!cfg.merge.watch || !pr || pr.state !== "open") return;
    const state = gh.mergeability(pr);
    if (state !== s.mergeable) {
      store.upsertStack({ repo, branch: s.branch, issue: s.issue, worktree: s.worktree, mergeable: state });
      if (state === "conflicts") store.event(`${repo} PR #${pr.number} has conflicts with ${pr.base.ref}`, null, "warn");
    }
    const wanted = state === "conflicts" || (state === "behind" && cfg.merge.behind);
    if (!wanted) { if (cfg.merge.catchUp) await this.catchUp(repo, s, pr, state); return; }
    const key = `merge:${repo}#${pr.number}:${pr.head.sha}`;
    if (store.hasTrigger(key)) return;
    const ignore = (reason: string): boolean => !!store.enqueue({ repo, kind: "merge", number: pr.number, branch: s.branch, trigger_key: key, state: "ignored", reason });
    if (state === "conflicts" && (!cfg.merge.fix || cfg.merge.maxRounds === 0)) {
      const why = cfg.merge.fix ? "merge.max_rounds is 0" : "merge.fix is off";
      if (ignore(`conflicts with ${pr.base.ref}; ${why}`)) {
        store.upsertStack({ repo, branch: s.branch, issue: s.issue, worktree: s.worktree, merge_note: `conflicts with ${pr.base.ref}; not resolving them (${why})`, merge_level: "bad", merge_at: Date.now() });
        store.event(`${repo} PR #${pr.number}: conflicts with ${pr.base.ref}, left to you (${why})`, null, "warn");
      }
      return;
    }
    const rounds = store.countAgentRuns(repo, "merge", pr.number);
    if (state === "conflicts" && rounds >= cfg.merge.maxRounds) {
      if (!ignore(`conflicts with ${pr.base.ref}; ${rounds} resolution round(s) already used`)) return;
      store.upsertStack({ repo, branch: s.branch, issue: s.issue, worktree: s.worktree, merge_note: `conflicts with ${pr.base.ref}; ${rounds} agent round(s) used, so it's yours now`, merge_level: "bad", merge_at: Date.now() });
      store.event(`${repo} PR #${pr.number}: conflicts with ${pr.base.ref} again after ${rounds} resolution round(s); leaving it to you`, null, "warn");
      const said = `merge-gave-up:${repo}#${pr.number}`;
      if (store.get(said)) return;
      store.set(said, String(Date.now()));
      await gh.setStatus(repo, s.issue, cfg.label, "failed").catch(() => {});
      await gh.comment(repo, pr.number, `🔀 **pr-daemon**: this PR conflicts with \`${pr.base.ref}\` again, after ${rounds} automatic resolution round(s), so it stopped trying. **This one is yours.**

` +
        `Merge \`${pr.base.ref}\` in yourself, comment \`${COMMAND} <how to resolve it>\`, or raise \`merge.max_rounds\` in the config.`).catch(() => {});
      this.attention({ repo, number: pr.number, job_id: null, kind: "merge", level: "bad", title: `🔀 Merge needs you: ${repo} #${pr.number}`,
        body: `conflicts with ${pr.base.ref} again after ${rounds} round(s)`, url: pr.html_url });
      return;
    }
    const id = store.enqueue({ repo, kind: "merge", number: pr.number, branch: s.branch, trigger_key: key, pr: pr.number, payload: { sha: pr.head.sha } });
    if (id) store.event(state === "conflicts"
      ? `${repo} PR #${pr.number}: conflicts with ${pr.base.ref}; queued a merge (agent round ${rounds + 1} of ${cfg.merge.maxRounds} if it needs one)`
      : `${repo} PR #${pr.number} is behind ${pr.base.ref}; queued a merge`, id, state === "conflicts" ? "warn" : "info");
  }

  /**
   * The base moved on under a PR that's otherwise finished: nothing queued,
   * running or paused on it (the caller checked), it merges cleanly, and
   * nothing waits on a person. CI doesn't hold it: a running result is for a
   * head the merge replaces, so waiting just runs CI twice, and a red one may
   * be the base's own failure, fixed there since (pollChecks() calls this
   * first, with `now`, before putting an agent on a failure). Merge the base
   * in with the same merge job conflicts get (merge, check, push, or hand
   * over), so the PR stays ready to merge. The trigger is the head and the
   * base tip together: one attempt per pair, and a base that moves again gets
   * another. A failure or a "needs your review" holds it until the PR head
   * moves (a person pushed). GitHub's `behind` state only shows up under
   * branch protection, so this asks compare, at most every `checks.every`
   * unless `now`. Returns whether it queued a merge.
   */
  private async catchUp(repo: string, s: Stack, pr: gh.PR, mergeable: string, now = false): Promise<boolean> {
    const { store, cfg } = this;
    const last = store.lastJobOn(repo, s.branch);
    const hold = last && ["failed", "cancelled"].includes(last.state) ? `job${last.id}` : s.merge_level === "warn" ? `review${s.merge_at}` : "";
    let held = false;
    if (hold) {
      const k = `catch-up-hold:${repo}#${pr.number}:${hold}`;
      const at = store.get(k);
      if (!at) store.set(k, pr.head.sha);
      held = !at || at === pr.head.sha;
    }
    if (catchUpBlocker({ mergeable, lastJob: last, needsReview: s.merge_level === "warn", held })) return false;
    const asked = `catch-up-at:${repo}#${pr.number}`;
    if (!now && Date.now() - Number(store.get(asked) ?? 0) <= cfg.checks.everyMs) return false;
    store.set(asked, String(Date.now()));
    const b = await gh.behind(repo, pr.base.ref, pr.head.sha).catch(() => null);
    if (!b || b.by === 0) return false;
    const key = `catch-up:${repo}#${pr.number}:${pr.head.sha}:${b.baseSha}`;
    if (store.hasTrigger(key)) return false;
    const id = store.enqueue({ repo, kind: "merge", number: pr.number, branch: s.branch, trigger_key: key, pr: pr.number, payload: { sha: pr.head.sha, catchUp: true } });
    if (id) store.event(`${repo} PR #${pr.number} is ${b.by} commit(s) behind ${pr.base.ref}; queued a merge`, id, "info");
    return !!id;
  }

  /**
   * Is an issue missing from the labeled list because it closed, or because
   * the label came off? Asked of the issue itself before acting, so a list
   * that lags behind can't tear anything down.
   */
  private async unlabeled(repo: string, n: number): Promise<"closed" | "removed" | null> {
    const issue = await gh.issue(repo, n);
    if (issue.state === "closed") return "closed";
    return issue.labels.some((l) => l.name === this.cfg.label) ? null : "removed";
  }

  /** Why a stack should go, if it should: its PR (or, before there's a PR, its issue) closed, or the label was removed. */
  private async cleanupReason(repo: string, s: Stack, labeled: Set<number>, pr: gh.PR | null): Promise<{ text: string; labelRemoved: boolean }> {
    const issue = labeled.has(s.issue) ? null : await this.unlabeled(repo, s.issue);
    if (issue === "removed") return { text: `the ${this.cfg.label} label was removed from #${s.issue}`, labelRemoved: true };
    if (s.pr) {
      if (pr?.state === "closed") return { text: `PR #${s.pr} ${pr.merged_at ? "merged" : "closed"}`, labelRemoved: false };
    } else if (issue === "closed") {
      return { text: `issue #${s.issue} closed`, labelRemoved: false };
    }
    return { text: "", labelRemoved: false };
  }

  /** Is any job running or waiting for this branch/issue? (Don't tear down under a build.) */
  private busy(repo: string, branch: string, issue: number): boolean {
    return this.activeFor(repo, branch, issue).length > 0;
  }
  private activeFor(repo: string, branch: string, issue: number): Job[] {
    return this.store.jobs(200).filter((j) => j.repo === repo && ["queued", "running", "paused"].includes(j.state)
      && j.kind !== "teardown" && (j.branch === branch || (TRIGGERED.includes(j.kind) && j.number === issue)));
  }

  /**
   * The issue a job is about: the label's own jobs carry it (a build its
   * issue, an adopt its PR); the rest carry the PR, so ask what its branch
   * belongs to.
   */
  private issueOf(job: Job): number {
    return TRIGGERED.includes(job.kind) ? job.number : issueForPr(this.store, job.repo, job.branch, job.number);
  }

  // ------------------------------------------------------------ scheduling
  private lockKey(j: Job): string {
    return `${j.repo}:${j.branch || this.store.stackForIssue(j.repo, j.number)?.branch || `#${j.number}`}`;
  }

  tick(): void {
    this.flushChat();
    if (this.paused || this.quitting) return;
    const runningJobs = [...this.running.values()].map((c) => c.job);
    let agents = runningJobs.filter((j) => AGENT_KINDS.includes(j.kind)).length;
    let chores = runningJobs.length - agents;
    const locks = new Set(runningJobs.map((j) => this.lockKey(j)));

    for (const job of this.store.runnable()) {
      if (this.running.has(job.id)) continue;
      const repo = this.cfg.repos.find((r) => r.name === job.repo);
      if (!repo) { this.store.update(job.id, { state: "failed", reason: "repo is not in the config", finished_at: Date.now() }); continue; }
      const isAgent = AGENT_KINDS.includes(job.kind);
      if (isAgent ? agents >= this.cfg.concurrency : chores >= MAX_HOUSEKEEPING) {
        this.waiting(job, isAgent ? `waiting: ${agents} of ${this.cfg.concurrency} agent slot(s) in use` : "waiting: other chores are running");
        continue;
      }
      const lock = this.lockKey(job);
      if (locks.has(lock)) {
        // One job per branch at a time: a restart can't run under its build.
        const holder = runningJobs.find((j) => this.lockKey(j) === lock);
        this.waiting(job, `waiting: ${holder ? `${holder.kind} #${holder.id}` : "another job"} is running on this branch`);
        continue;
      }
      if (isAgent) {
        const g = gate(this.store, this.cfg, job.repo, this.issueOf(job));
        if (!g.ok) {
          if (job.reason !== g.reason) this.store.update(job.id, { reason: g.reason });
          if (g.needsHuman && job.state !== "paused") this.store.update(job.id, { state: "paused", resume_after: null });
          continue;
        }
      }
      locks.add(lock);
      if (isAgent) agents++; else chores++;
      this.launch(job, repo);
    }
  }

  /** Why a queued job isn't starting, shown on the page. Written only when it changes. */
  private waiting(job: Job, reason: string): void {
    if (job.state === "queued" && job.reason !== reason) this.store.update(job.id, { reason });
  }

  /** Run one job now, in this process, and wait for it (the `run` CLI command). */
  runNow(id: number): Promise<void> {
    const job = this.store.job(id)!;
    const repo = this.cfg.repos.find((r) => r.name === job.repo);
    if (!repo) throw new Error(`${job.repo} is not in ${CONFIG_PATH}`);
    return this.launch(job, repo);
  }

  private launch(job: Job, repo: Config["repos"][number]): Promise<void> {
    this.store.update(job.id, { state: "running", reason: "", started_at: Date.now(), resume_after: null });
    const lines: string[] = [];
    this.activity.set(job.id, lines);
    const ctx: Ctx = {
      store: this.store, cfg: () => this.cfg, repo, job: this.store.job(job.id)!, current: null, cancelled: false,
      statusUrl: this.statusLink(job.id),
      activity: (l) => { lines.push(`${new Date().toISOString().slice(11, 19)} ${l}`); if (lines.length > 200) lines.shift(); },
    };
    const log = ctx.activity;
    const sink = {
      step: (label: string) => { this.steps.set(job.id, { label, since: Date.now(), last: "" }); log(`▸ ${label}`); },
      output: (line: string) => {
        const st = this.steps.get(job.id);
        const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
        if (st) st.last = clean.slice(0, 300);
        log(clean.slice(0, 500));
      },
    };
    this.running.set(job.id, ctx);
    this.store.event(`started ${job.kind} ${job.repo}#${job.number}`, job.id);

    // The repo owner's GitHub token for everything the job (and its error handling) starts.
    const done = asOwner(job.repo, () => withSteps(sink, () => JOBS[job.kind](ctx))
      .then(async () => {
        this.store.update(job.id, { state: "done", finished_at: Date.now() });
        // A review/revise that was paused set the issue to agent:paused; put it back.
        if (["review", "revise", "ci", "merge"].includes(job.kind)) await gh.setStatus(job.repo, this.issueOf(job), this.cfg.label, "in-review").catch(() => {});
        this.store.event(`finished ${job.kind} ${job.repo}#${job.number}`, job.id);
        // One notice per chain: build → review → revise ends once, at the last of them.
        const branch = this.store.job(job.id)!.branch;
        if (ctx.notice && !(branch && this.store.pendingOn(job.repo, branch, job.id)))
          this.attention({ repo: job.repo, number: job.number, job_id: job.id, ...ctx.notice });
      })
      .catch(async (e: Error) => {
        if (this.quitting) {     // stopped for shutdown: leave it `running`, to resume on the next start
          this.store.event(`stopped for shutdown; resumes when pr-daemon starts again`, job.id, "warn");
          return;
        }
        if (e instanceof PauseError) {
          this.store.update(job.id, { state: "paused", reason: e.message, resume_after: e.retryAt });
          const when = e.retryAt ? `It resumes on its own in about ${formatDuration(e.retryAt - Date.now())}.` : `Press Resume on the status page when you're ready: ${this.statusLink(job.id)}`;
          this.store.event(`paused: ${e.message}`, job.id, "warn");
          // A discussion has no status label of its own: the issue may not be labelled at all.
          if (job.kind !== "discuss") await gh.setStatus(job.repo, this.issueOf(job), this.cfg.label, "paused").catch(() => {});
          // A pause that lifts itself (the budget window) isn't the person's to act on.
          if (!e.retryAt) this.attention({ repo: job.repo, number: job.number, job_id: job.id, kind: "paused", level: "warn",
            title: `⏸ Paused: ${job.repo} #${job.number} ${job.kind}`, body: `${e.message}. Press Resume on the status page.`, url: this.statusUrl(job.id) });
          await gh.comment(job.repo, job.number, `⏸️ **pr-daemon** paused: ${e.message}. ${when}`);
        } else if (e instanceof CancelError || ctx.cancelled) {
          this.store.update(job.id, { state: "cancelled", finished_at: Date.now() });
          this.store.event("cancelled", job.id, "warn");
        } else if (e instanceof FailError) {
          this.store.update(job.id, { state: "failed", reason: e.message, finished_at: Date.now() });
          this.store.event(`gave up: ${e.message}`, job.id, "error");
          this.attention({ repo: job.repo, number: job.number, job_id: job.id, ...(ctx.notice ?? { kind: "failed", level: "bad",
            title: `❌ Gave up: ${job.repo} #${job.number} ${job.kind}`, body: e.message.slice(0, 200), url: this.statusUrl(job.id) }) });
        } else {
          this.store.update(job.id, { state: "failed", reason: e.message.slice(0, 2000), finished_at: Date.now() });
          this.store.event(`error: ${e.message.slice(0, 500)}`, job.id, "error");
          if (AGENT_KINDS.includes(job.kind)) {
            this.attention({ repo: job.repo, number: job.number, job_id: job.id, kind: "failed", level: "bad",
              title: `❌ Failed: ${job.repo} #${job.number} ${job.kind}`, body: e.message.slice(0, 200), url: this.statusUrl(job.id) });
            if (TRIGGERED.includes(job.kind)) await gh.setStatus(job.repo, job.number, this.cfg.label, "failed").catch(() => {});
            await gh.comment(job.repo, job.number, `❌ **pr-daemon** hit an error: \`${e.message.slice(0, 300)}\`\n\nDetails: ${this.statusLink(job.id)}. Retry from there, or ${job.kind === "discuss" ? `comment \`${COMMAND} …\` again` : `remove and re-add the \`${this.cfg.label}\` label`}.`);
          }
        }
      })
      .finally(() => { this.running.delete(job.id); this.inflight.delete(job.id); this.steps.delete(job.id); this.tick(); }));
    this.inflight.set(job.id, done);
    return done;
  }

  // ------------------------------------------------------------ actions from the page
  cancel(id: number, why = "cancelled by you"): void {
    const ctx = this.running.get(id);
    if (ctx) {
      if (ctx.cancelled) return;
      this.store.update(id, { reason: why });
      this.store.event(`${why}; stopping the agent`, id, "warn");
      ctx.cancelled = true; ctx.current?.kill("cancelled");
      return;
    }
    const j = this.store.job(id);
    if (j && ["queued", "paused"].includes(j.state)) {
      this.store.update(id, { state: "cancelled", reason: why, finished_at: Date.now() });
      this.store.event(`cancelled ${j.kind} ${j.repo}#${j.number} before it started`, id, "warn");
    }
  }
  /** Continue where it left off (same Claude session). */
  resume(id: number): void {
    const j = this.store.job(id);
    if (j && this.isWithdrawn(j)) { this.store.event("its message was taken back to edit: send it again instead", id, "warn"); return; }
    if (j && ["paused", "failed", "cancelled"].includes(j.state)) {
      this.store.update(id, { state: "queued", reason: "resumed by you", resume_after: null, finished_at: null });
      this.tick();
    }
  }
  /** Start over (fresh Claude session). */
  retry(id: number): void {
    const j = this.store.job(id);
    if (j && this.isWithdrawn(j)) { this.store.event("its message was taken back to edit: send it again instead", id, "warn"); return; }
    if (j && ["paused", "failed", "cancelled", "done"].includes(j.state)) {
      this.store.update(id, { state: "queued", reason: "retried by you", session_id: "", resume_after: null, finished_at: null });
      this.tick();
    }
  }
  teardownStack(repo: string, branch: string): void { this.stackAction("teardown", repo, branch); }
  restartStack(repo: string, branch: string): void { this.stackAction("restart", repo, branch); }
  /** Pull the PR's head from GitHub now, instead of waiting for the poll to notice it. */
  pullStack(repo: string, branch: string): void { this.stackAction("pull", repo, branch); }

  /**
   * Queue one stack chore. Pressing the button again while the first is still
   * queued (behind a build, say) used to pile up identical jobs, which read
   * like something had gone wrong.
   */
  private stackAction(kind: "teardown" | "restart" | "pull", repo: string, branch: string): void {
    const s = this.store.stack(repo, branch);
    if (s && kind !== "restart" && s.stopped_at) return;
    // No row (torn down before rows were kept): Start, from the PR a job on this branch recorded.
    const pr = s ? null : this.store.jobs(1000).find((j) => j.repo === repo && j.branch === branch && j.pr)?.pr ?? null;
    if (!s && (kind !== "restart" || !pr)) return;
    const pending = this.store.jobs(200).find((j) => j.repo === repo && j.branch === branch && j.kind === kind
      && ["queued", "running"].includes(j.state));
    if (pending) {
      this.store.event(`${kind} of ${branch} is already ${pending.state}`, pending.id, "warn");
      return;
    }
    this.store.enqueue({ repo, kind, number: s?.issue ?? issueForPr(this.store, repo, branch, pr!), branch, pr,
      trigger_key: `${kind}:${repo}:${branch}:manual:${Date.now()}` });
    this.tick();
  }

  /**
   * The agent's transcript for one job, from entry `from` on (the page polls
   * for what's new). Logs live in the branch's out/ directory, so they go
   * when the stack is torn down.
   */
  transcript(id: number, from = 0): { file: string | null; total: number; entries: Entry[] } {
    const j = this.store.job(id);
    const file = j ? agentLog(j) : null;
    if (!file || !existsSync(file)) return { file, total: 0, entries: [] };
    const all = parseTranscript(readFileSync(file, "utf8"));
    return { file, total: all.length, entries: all.slice(from > all.length ? 0 : from) };
  }

  // ------------------------------------------------------------ chat from the page
  // The owner talks to the agent from the status page (chat.ts): no comment
  // to write, no poll to wait for. A message becomes the job a `/pr-daemon`
  // comment would make, in the same Claude session. Messages wait in kv
  // `chat-pending:<repo>#<n>` until they have somewhere to go (a build with
  // no PR yet), and join a page job that is still queued, so a burst of
  // messages is one turn.

  private repoNamed(name: string): string {
    if (!this.cfg.repos.some((r) => r.name === name)) throw new Error(`${name} is not in the config`);
    return name;
  }
  private chatMeta(repo: string, n: number): ChatMeta | null {
    try { return JSON.parse(this.store.get(`chat:${repo}#${n}`) ?? "null"); } catch { return null; }
  }
  private saveChatMeta(repo: string, n: number, m: ChatMeta): void { this.store.set(`chat:${repo}#${n}`, JSON.stringify(m)); }
  private stackOf(repo: string, n: number): Stack | undefined {
    return this.store.stackForIssue(repo, n) ?? this.store.stacks().find((s) => s.repo === repo && s.pr === n);
  }

  /** A new issue in your words; then a discussion with the agent, or a build at once. */
  async newIssue(o: { repo: string; title: string; body: string; build: boolean }): Promise<{ n: number }> {
    const repo = this.repoNamed(o.repo);
    const title = o.title.trim();
    if (!title) throw new Error("the issue needs a title");
    const issue = await asOwner(repo, () => gh.createIssue(repo, title, o.body.trim()));
    this.saveChatMeta(repo, issue.number, { title, isPr: false, at: Date.now() });
    this.store.event(`created ${repo}#${issue.number} "${title}" from the status page`);
    if (o.build) await this.buildIssue(repo, issue.number);
    else await this.sendMessage(repo, issue.number, "");
    return { n: issue.number };
  }

  /**
   * One message to the agent on issue or PR `n`. An empty one asks for the
   * agent's view of the issue (what a new idea starts with).
   */
  async sendMessage(repoName: string, n: number, text: string): Promise<void> {
    const repo = this.repoNamed(repoName);
    let meta = this.chatMeta(repo, n);
    if (!meta || (meta.isPr && !meta.branch)) {
      const i = await asOwner(repo, () => gh.issue(repo, n));
      if (i.state !== "open") throw new Error(`#${n} is closed`);
      meta = { title: i.title, isPr: gh.isPullRequest(i), at: Date.now() };
      if (meta.isPr) meta.branch = (await asOwner(repo, () => gh.pr(repo, n))).head.ref;
    }
    this.saveChatMeta(repo, n, { ...meta, at: Date.now() });
    const key = `chat-pending:${repo}#${n}`;
    const pending: PageMessage[] = JSON.parse(this.store.get(key) ?? "[]");
    this.store.set(key, JSON.stringify([...pending, { text: text.trim(), at: Date.now() }]));
    this.tick();
  }

  /** Label the issue and queue its build now, keyed by that label event, so the poll doesn't queue it again. */
  async buildIssue(repoName: string, n: number): Promise<void> {
    const repo = this.repoNamed(repoName);
    if (this.store.activeFor(repo, "build", n)) return;
    await asOwner(repo, async () => {
      await gh.ensureLabels(repo, this.cfg.label);
      await gh.addLabel(repo, n, this.cfg.label);
      const ev = await gh.lastLabeled(repo, n, this.cfg.label);
      // The build checks who wrote the issue when it starts, as it does for a label from GitHub.
      const id = ev && this.store.enqueue({ repo, kind: "build", number: n, trigger_key: `label:${repo}#${n}:${ev.id}` });
      if (id) this.store.event(`queued build for ${repo}#${n} (Build it on the status page)`, id);
    });
    this.tick();
  }

  /**
   * Take your words back to edit them. With `jobId`: stop that run (queued,
   * running or paused) and mark its messages withdrawn, so no prompt carries
   * them and it can't be resumed. A page run works in a fork of the
   * conversation's session (chat.ts), so the session the next message
   * resumes never saw them. Without: the messages still waiting for a PR.
   * Returns the text, for the page to put back in the message box.
   */
  withdraw(repo: string, n: number, jobId?: number): { text: string } {
    if (!jobId) {
      const key = `chat-pending:${repo}#${n}`;
      let msgs: PageMessage[] = [];
      try { msgs = JSON.parse(this.store.get(key) ?? "[]"); } catch { /* none */ }
      this.store.del(key);
      return { text: joinMessages(msgs) };
    }
    const j = this.store.job(jobId);
    if (!j || j.repo !== repo) throw new Error(`no job ${jobId} in ${repo}`);
    const msgs = jobMessages(j.payload);
    if (!msgs.length) throw new Error("that run didn't start from a message on this page");
    if (!["queued", "running", "paused"].includes(j.state)) throw new Error(`that run is ${j.state}: its result stands, so write a new message instead`);
    this.store.update(jobId, { payload: JSON.stringify({ ...JSON.parse(j.payload), withdrawn: true }) });
    this.cancel(jobId, "stopped by you to edit your message");
    return { text: joinMessages(msgs) };
  }
  private isWithdrawn(j: Job): boolean {
    try { return !!JSON.parse(j.payload || "{}").withdrawn; } catch { return false; }
  }

  /** Page messages that can go somewhere now become jobs (or join a queued one). */
  private flushChat(): void {
    for (const [k, v] of Object.entries(this.store.kvPrefixed("chat-pending:"))) {
      const m = /^(.+)#(\d+)$/.exec(k);
      if (!m) { this.store.del(`chat-pending:${k}`); continue; }
      const [repo, n] = [m[1], Number(m[2])];
      let msgs: PageMessage[] = [];
      try { msgs = JSON.parse(v); } catch { /* dropped below */ }
      const meta = this.chatMeta(repo, n);
      const s = this.stackOf(repo, n);
      const t = chatTarget({ n, isPr: !!meta?.isPr, prBranch: meta?.branch, stack: s, building: !!this.store.activeFor(repo, "build", n) });
      if (t.kind === "hold") continue;
      this.store.del(`chat-pending:${k}`);
      if (!msgs.length) continue;
      const queued = this.store.jobsFor(repo, [t.number], []).find((j) => j.kind === t.kind && j.number === t.number
        && j.state === "queued" && !j.session_id && jobMessages(j.payload).length);
      if (queued) {
        const all = [...jobMessages(queued.payload), ...msgs];
        this.store.update(queued.id, { payload: JSON.stringify({ ...JSON.parse(queued.payload), messages: all, feedback: joinMessages(all) }) });
        continue;
      }
      const id = this.store.enqueue({ repo, kind: t.kind, number: t.number, branch: t.branch, pr: t.kind === "revise" ? t.number : null,
        trigger_key: `page:${repo}#${n}:${msgs[0].at}`, payload: { fromPage: true, messages: msgs, feedback: joinMessages(msgs) } });
      if (id) this.store.event(`queued ${t.kind} for ${repo}#${t.number} (message on the status page)`, id);
    }
  }

  /**
   * One conversation for the page: every job on the issue, its discussion
   * and its PR, oldest first, with what was asked in each. `n` is the issue
   * (or the PR, for one pr-daemon didn't build).
   */
  thread(repo: string, n: number): unknown {
    const meta = this.chatMeta(repo, n);
    const s = this.stackOf(repo, n);
    const pr = s?.pr ?? (meta?.isPr ? n : null);
    const item = [...(this.labeled.get(repo) ?? [])].find((i) => i.number === n || i.number === pr);
    const building = !!this.store.activeFor(repo, "build", n);
    const pending: PageMessage[] = (() => { try { return JSON.parse(this.store.get(`chat-pending:${repo}#${n}`) ?? "[]"); } catch { return []; } })();
    const t = chatTarget({ n, isPr: !!meta?.isPr, prBranch: meta?.branch, stack: s, building });
    const jobs = this.store.jobsFor(repo, [n, pr ?? 0], [s?.branch ?? "", discussBranch(n), meta?.branch ?? ""]);
    const built = jobs.some((j) => j.kind === "build" || j.kind === "adopt");
    return {
      repo, n, pr, title: meta?.title || item?.title || "", isPr: !!meta?.isPr,
      branch: s?.branch ?? meta?.branch ?? "", preview: s && !s.stopped_at ? publicUrl(this.cfg, s.branch) || s.url : "",
      canBuild: !pr && !built && !meta?.isPr, label: this.cfg.label,
      target: t.kind === "hold" ? { kind: "hold", why: t.why } : { kind: t.kind, number: t.number },
      pending,
      jobs: jobs.map((j) => {
        let p: { feedback?: string; commentId?: number; withdrawn?: boolean; messages?: PageMessage[] } = {};
        try { p = JSON.parse(j.payload || "{}"); } catch { /* none */ }
        return { id: j.id, kind: j.kind, number: j.number, state: j.state, reason: j.reason, tokensText: formatAmount(j.tokens),
          created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at, resume_after: j.resume_after,
          messages: p.withdrawn ? p.messages ?? [] : jobMessages(j.payload), withdrawn: !!p.withdrawn, comment: p.commentId ? p.feedback ?? "" : "",
          step: j.state === "running" ? this.steps.get(j.id) ?? null : null };
      }),
    };
  }

  /** Every conversation the page can open: the work rows and the ones started or continued on the page, newest first. */
  threads(): unknown[] {
    const seen = new Map<string, { repo: string; n: number; pr: number | null; title: string; at: number }>();
    for (const [k, v] of Object.entries(this.store.kvPrefixed("chat:"))) {
      const m = /^(.+)#(\d+)$/.exec(k);
      if (!m) continue;
      let meta: ChatMeta | null = null;
      try { meta = JSON.parse(v); } catch { continue; }
      if (!meta || !this.cfg.repos.some((r) => r.name === m[1])) continue;
      const n = Number(m[2]);
      seen.set(k, { repo: m[1], n, pr: this.stackOf(m[1], n)?.pr ?? (meta.isPr ? n : null), title: meta.title, at: meta.at });
    }
    for (const r of this.work() as { repo: string; issue: number; pr: number | null; title: string; created_at?: number }[]) {
      const k = `${r.repo}#${r.issue}`;
      if (!seen.has(k)) seen.set(k, { repo: r.repo, n: r.issue, pr: r.pr, title: r.title, at: r.created_at ?? 0 });
    }
    const jobs = this.store.jobs(1000);
    return [...seen.values()].map((t) => {
      const last = jobs.filter((j) => j.repo === t.repo && [t.n, t.pr].includes(j.number)).sort((a, b) => b.id - a.id)[0];
      return { ...t, at: Math.max(t.at, last?.created_at ?? 0), last: last ? { kind: last.kind, state: last.state } : null };
    }).sort((a, b) => b.at - a.at);
  }

  // ------------------------------------------------------------ status for the page
  /**
   * Every issue and PR pr-daemon is working on: each stack row (running, or
   * stopped by Tear down), then each labelled issue or PR with no stack yet
   * (a build still queued, or one that failed before `up`). One list, so
   * tearing a stack down to free the machine never loses track of the work.
   */
  /** worktree → [read at, sha]: the page asks every few seconds, git needn't. */
  private revs = new Map<string, [number, string]>();

  /** The commit a stack's worktree is on, for the row. Empty when it can't be read. */
  private rev(wt: string): string {
    const hit = this.revs.get(wt);
    if (hit && Date.now() - hit[0] < 5000) return hit[1];
    let sha = "";
    try { sha = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* worktree gone */ }
    this.revs.set(wt, [Date.now(), sha]);
    return sha;
  }

  private work(): unknown[] {
    const repos = new Set(this.cfg.repos.map((r) => r.name));
    const items = [...this.labeled].filter(([repo]) => repos.has(repo)).flatMap(([repo, xs]) => xs.map((i) => ({ repo, ...i })));
    const title = (repo: string, ...ns: (number | null)[]) => items.find((i) => i.repo === repo && ns.includes(i.number))?.title ?? "";
    const jobs = this.store.jobs(1000);
    const lastJob = (match: (j: Job) => boolean) => {
      const j = jobs.find(match);
      return j ? { id: j.id, kind: j.kind, state: j.state } : null;
    };
    // A Tear down or Restart still to finish: the row shows it in place of its buttons.
    const chore = (repo: string, branch: string) => branch ? lastJob((j) => j.repo === repo && j.branch === branch
      && ["teardown", "restart", "pull"].includes(j.kind) && ["queued", "running"].includes(j.state)) : null;
    const stacks = this.store.stacks();
    const clashes = stack.portClashes(stacks);
    const clash = (s: Stack) => {
      const c = clashes.get(`${s.repo}|${s.branch}`);
      return c ? { with: c, message: stack.clashMessage(s.branch, c) } : null;
    };
    const rows: unknown[] = stacks.map((s) => ({ ...s, public_url: publicUrl(this.cfg, s.branch), clash: clash(s),
      rev: existsSync(s.worktree) ? this.rev(s.worktree) : "",
      // One word for the dot: the page shouldn't have to re-derive it from two status codes.
      state: stack.stackState(s), title: title(s.repo, s.issue, s.pr),
      job: lastJob((j) => j.repo === s.repo && (j.branch === s.branch || [s.issue, s.pr].includes(j.number))),
      chore: chore(s.repo, s.branch),
      services: Object.entries(stackRoutes(s)).map(([name, upstream]) => ({ name, upstream, url: serviceUrl(this.cfg, s.branch, name) })) }));
    for (const i of items) {
      if (stacks.some((s) => s.repo === i.repo && (s.issue === i.number || s.pr === i.number))) continue;
      const isPr = gh.isPullRequest(i);
      // A stack torn down before Tear down kept rows: its build (or adopt)
      // still knows the branch and the PR, and Start brings it back from those.
      const past = jobs.find((j) => j.repo === i.repo && j.number === i.number && ["build", "adopt"].includes(j.kind) && j.branch);
      const branch = past?.branch ?? "", pr = isPr ? i.number : past?.pr ?? null;
      rows.push({ repo: i.repo, branch, issue: i.number, pr, title: i.title, state: "none", chore: chore(i.repo, branch),
        job: lastJob((j) => j.repo === i.repo && ((!!branch && j.branch === branch) || [i.number, pr].includes(j.number))) });
    }
    return rows;
  }

  status(): unknown {
    const w = windowState(this.store, this.cfg);
    return {
      now: Date.now(),
      paused: this.paused,
      configPath: CONFIG_PATH,
      paths: paths(),
      // Which mounts are which, so the page can say what to back up.
      container: inContainer() ? { config: CONFIG_HOME, credentials: CREDENTIALS_HOME, data: DATA_HOME, work: WORK_HOME } : null,
      data: dataFolder(this.cfg.repos.map((r) => r.name)),
      repos: this.cfg.repos.map((r) => r.name),
      label: this.cfg.label,
      github: { actingAs: this.ghUser, allowedUsers: this.allowedNow(), allowedFromConfig: this.cfg.allowedUsers.length > 0,
        logins: Object.fromEntries(this.cfg.repos.map((r) => [r.name, loginName(ghAuth(r.name.split("/")[0]))])), workflows: this.cfg.repos.filter((r) => r.workflows).map((r) => r.name),
        actions: this.cfg.repos.filter((r) => r.actions).map((r) => ({ repo: r.name, public: this.actionsPublic.has(r.name) })) },
      poll: { lastAt: this.lastPollAt, nextAt: this.nextPollAt, error: this.lastPollError, every: formatDuration(this.cfg.pollMs) },
      budget: {
        used: w.used, limit: w.limit, usedText: formatAmount(w.used), limitText: w.limit === null ? "unlimited" : formatAmount(w.limit),
        window: formatDuration(w.windowMs), freesAt: w.freesAt, breakdown: w.breakdown,
        perIssue: this.cfg.budget.perIssue === null ? null : formatAmount(this.cfg.budget.perIssue),
        countCacheReads: this.cfg.budget.countCacheReads,
      },
      concurrency: this.cfg.concurrency,
      jobs: this.store.jobs(80).map((j) => ({
        ...j, payload: undefined,
        tokensText: formatAmount(j.tokens),
        issueTokensText: j.kind === "build" ? formatAmount(issueUsed(this.store, this.cfg, j.repo, j.number)) : undefined,
        activity: this.activity.get(j.id)?.slice(-40) ?? [],
        step: j.state === "running" ? this.steps.get(j.id) ?? null : null,
        out: j.branch ? git.outDir(j.repo, j.branch) : "",
        worktree: j.branch ? join(git.worktreeRoot(j.repo), j.branch) : "",
      })),
      stacks: this.work(),
      // "owner/repo#n" → pr-daemon's newest comment there: the page's issue/PR links go to it.
      lastComments: this.store.kvPrefixed("last-comment:"),
      checks: { watch: this.cfg.checks.watch, fix: this.cfg.checks.fix, maxRounds: this.cfg.checks.maxRounds, every: formatDuration(this.cfg.checks.everyMs) },
      merge: { watch: this.cfg.merge.watch, fix: this.cfg.merge.fix, behind: this.cfg.merge.behind, catchUp: this.cfg.merge.catchUp, maxRounds: this.cfg.merge.maxRounds },
      health: { every: formatDuration(this.cfg.stacks.healthEveryMs), autoRestart: this.cfg.stacks.autoRestart },
      proxy: this.proxy.status,
      notices: this.store.notices(),
      notify: { desktop: this.cfg.notify, notifier: notifier(), platform: process.platform,
        kinds: NOTICE_KINDS.map((k) => ({ ...k, on: this.cfg.notifyOn.includes(k.kind) })) },
      events: this.store.events(120),
    };
  }
}

/**
 * The data folder, for the Setup tab: where it is in here, where it is on the
 * host (the same path in a container, by design), whether it is there and
 * read-only, and each configured repo's own directory in it.
 */
function dataFolder(repos: string[]) {
  const here = DATA_HOME;
  const host = inContainer() ? process.env.PR_DAEMON_DATA_HOST ?? "" : here;
  let readOnly = false;
  if (existsSync(here)) { try { accessSync(here, fsc.W_OK); } catch { readOnly = true; } }
  return {
    here, host, mounted: existsSync(here), readOnly,
    repos: repos.map((name) => {
      const dir = `${here}/${name.replace("/", "__")}`;
      return { name, dir, exists: existsSync(dir) };
    }),
  };
}
