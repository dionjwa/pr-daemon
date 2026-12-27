// pr-daemon command line.
import { resolve4, resolve6, resolveCname } from "node:dns/promises";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH, DATA_HOME, SKILLS_HOME, WORK_HOME, loadConfig, stepsFor } from "./config.ts";
import { CLAUDE_TOKEN_ENV, CLAUDE_TOKEN_FILE, claudeAuth, claudeEnv } from "./agent.ts";
import { Daemon, EXIT_DEADLINE_MS } from "./daemon.ts";
import * as gh from "./gh.ts";
import * as git from "./git.ts";
import { caddyHasDns, CADDY_LOG, CHECK_BODY, CHECK_LABEL, CHECK_PATH, DNS_MODULE, DNS_TOKEN_ENV, DNS_TOKEN_FILE, dnsToken, publicUrl } from "./proxy.ts";
import { openDb, Store, type JobKind } from "./db.ts";
import { setupDoc } from "./setup.ts";
import { stackState } from "./stack.ts";
import { asOwner, asViewer, CONFIG_HOME, CREDENTIALS_HOME, GH_TOKENS_DIR, ghAuth, HOME, inContainer, loginName, LOCAL_HOST, run, VIEWER } from "./util.ts";
import { serve } from "./web.ts";
import { findPlugin, hasMarketplace, installed, pluginHelp } from "./plugins.ts";

const HELP = `pr-daemon — label an issue, get a pull request.

  pr-daemon serve                         run the process: poll GitHub, run agents, serve the status page
  pr-daemon status                        what's running, queued and paused
  pr-daemon stop                          shut it down (and stop the service, if one is installed)
  pr-daemon doctor                        check tools, logins and config
  pr-daemon setup                         print what a project must do to take part (also at /setup)
  pr-daemon ref <owner/repo> [branch]     clone another of your repos read-only, to look at (run it inside a worktree)
  pr-daemon run <kind> <owner/repo> <n> [feedback]
                                         run one job now, in this terminal (kind: build|adopt|review|revise|ci|merge|teardown|restart)
  pr-daemon install-service               start pr-daemon at login (macOS launchd / Linux systemd --user)
  pr-daemon uninstall-service

Config: ${CONFIG_PATH}   (also editable on the status page)`;

const SRC = dirname(fileURLToPath(import.meta.url));
const LABEL = "pr-daemon";

async function main(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "serve": {
      const d = new Daemon();
      // A stray GitHub/network error must never take the whole process down.
      process.on("unhandledRejection", (e) => d.store.event(`unexpected error: ${(e as Error)?.message ?? e}`, null, "error"));
      // Ctrl-C, launchctl/systemctl stop: take Caddy down with us, but never
      // hang (launchd SIGKILLs a process that ignores SIGTERM for too long).
      let quitting = false;
      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        process.on(sig, () => {
          if (quitting) process.exit(1);
          quitting = true;
          const done = (): never => process.exit(0);
          setTimeout(done, EXIT_DEADLINE_MS).unref();
          d.shutdown().then(done, done);
        });
      }
      serve(d);
      d.start();
      return new Promise(() => {}); // run forever
    }
    case "status": return status();
    case "stop": return stop();
    case "doctor": return doctor();
    case "setup": console.log(setupDoc(loadConfig(), "/pr-daemon")); return;
    case "run": {
      const [kind, repo, n, ...rest] = args;
      if (!["build", "adopt", "review", "revise", "discuss", "ci", "merge", "teardown", "restart", "pull"].includes(kind) || !repo || !Number(n)) throw new Error("usage: pr-daemon run <kind> <owner/repo> <number> [feedback]");
      const d = new Daemon();
      const id = d.store.enqueue({ repo, kind: kind as JobKind, number: Number(n), trigger_key: `manual:${repo}#${n}:${kind}:${Date.now()}`,
        payload: rest.length ? { feedback: rest.join(" ") } : {} });
      await d.runNow(id!);
      const j = d.store.job(id!)!;
      console.log(`${j.kind} ${j.repo}#${j.number}: ${j.state}${j.reason ? ` (${j.reason})` : ""}${j.pr ? ` → PR #${j.pr}` : ""}`);
      process.exit(j.state === "done" ? 0 : 1);
    }
    // An agent's way to read a repository it isn't working on: the clone lands
    // outside its worktree, so it can't disturb the branch it is building.
    case "ref": {
      const [name, branch] = args;
      if (!name || !/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error('usage: pr-daemon ref <owner/repo> [branch]   (from inside the worktree you are working in)');
      const top = await git.topLevel(process.cwd()).catch(() => "");
      const refs = top && git.refsFor(top);
      if (!refs) throw new Error(`run this from inside a pr-daemon worktree (one of ${join(WORK_HOME, "worktrees")}/*/*), not ${top || process.cwd()}`);
      console.log(await git.addReference(refs, name, branch ?? ""));
      return;
    }
    case "install-service": return installService();
    case "uninstall-service": return uninstallService();
    case undefined: case "help": case "-h": case "--help": console.log(HELP); return;
    default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

async function status(): Promise<void> {
  const cfg = loadConfig();
  let s: any;
  try { s = await (await fetch(`http://localhost:${cfg.port}/api/status`)).json(); }
  catch { console.log(`pr-daemon isn't running (start it: pr-daemon serve, or pr-daemon install-service)`); return; }
  console.log(`${s.paused ? "PAUSED" : "running"} · budget ${s.budget.usedText} / ${s.budget.limitText} in last ${s.budget.window} · http://localhost:${cfg.port}`);
  if (s.github) console.log(`  acting on GitHub as @${s.github.actingAs || "?"} · only ${s.github.allowedUsers.map((u: string) => `@${u}`).join(", ") || "?"} can trigger work`);
  for (const j of s.jobs.filter((x: any) => ["running", "queued", "paused"].includes(x.state)))
    console.log(`  ${j.state.padEnd(8)} ${j.kind.padEnd(8)} ${j.repo}#${j.number}  ${j.tokensText}  ${j.reason}`);
  for (const st of s.stacks) {
    if (st.state === "none") { console.log(`  work    ${`${st.repo}#${st.issue}`.padEnd(40)} no stack  ${st.title}`); continue; }
    console.log(`  stack   ${st.branch.padEnd(40)} ${String(st.state).padEnd(9)} ${st.public_url || st.url}${st.checks_state ? `  checks: ${st.checks_state}` : ""}`);
    if (st.error) console.log(`          → ${st.error}`);
  }
}

/**
 * Shut the process down, however it was started. A service is stopped first:
 * launchd's KeepAlive would otherwise restart it the moment it exits. Then
 * whatever still answers on the status port is asked to quit.
 */
async function stop(): Promise<void> {
  const cfg = loadConfig();
  const url = `http://localhost:${cfg.port}`;
  if (process.platform === "darwin" && existsSync(plistPath)) {
    await run("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`]);
    console.log("Stopped the service. It starts again at login, or now with: pr-daemon install-service");
  } else if (process.platform !== "darwin" && existsSync(unitPath)) {
    await run("systemctl", ["--user", "stop", LABEL]);
    console.log(`Stopped the service. Start it again with: systemctl --user start ${LABEL}`);
  }

  const who = await listener(cfg.port);
  if (!who && !(await alive(cfg.port))) return console.log(`Nothing is listening on ${url}: it isn't running.`);

  // Ask politely first: a clean exit stops Caddy and re-queues running jobs.
  await fetch(`${url}/api/shutdown`, { method: "POST", headers: { "x-pr-daemon": "1" }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  if (await gone(cfg.port)) return console.log(stopped());

  // Still there. An older build (or anything wedged) won't answer that
  // request, so fall back to the process holding the port — but only if its
  // command line is our entrypoint. Being in a pr-daemon directory isn't
  // enough: an editor or a shell sitting there would match that.
  if (!who) return console.log(`${url} is still answering but nothing holds the port. Stop it where you started it.`);
  if (!/(cli\.ts|bin\/pr-da?emon)\s+serve\b/.test(who.command)) {
    return console.log(`Something else is on ${url} — pid ${who.pid}, left alone:\n  ${who.command}`);
  }
  try { process.kill(who.pid, "SIGTERM"); } catch { /* already gone */ }
  console.log(await gone(cfg.port)
    ? `${stopped()}\n(It didn't answer the shutdown request, so pid ${who.pid} was asked to quit instead.)`
    : `pid ${who.pid} is still holding ${url}. Stop it where it was started, or: kill -9 ${who.pid}`);
}

const stopped = () => "Stopped. Preview stacks keep running; Caddy stopped with it. Start again: pr-daemon serve (or just start).";

/** Wait for the port to go quiet: as long as a clean shutdown (which waits for Caddy) can take. */
async function gone(port: number): Promise<boolean> {
  for (let i = 0; i < EXIT_DEADLINE_MS / 250; i++) {
    if (!(await alive(port))) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return !(await alive(port));
}

const alive = async (port: number): Promise<boolean> => {
  try { await fetch(`http://localhost:${port}/api/status`, { signal: AbortSignal.timeout(1500) }); return true; }
  catch { return false; }
};

/** The process listening on a port, with its command line, so we can see whose it is. */
async function listener(port: number): Promise<{ pid: number; command: string } | null> {
  const r = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeoutMs: 5000 });
  const pid = Number(r.stdout.split("\n")[0]?.trim());
  if (!pid) return null;
  const ps = await run("ps", ["-o", "command=", "-p", String(pid)], { timeoutMs: 5000 });
  return { pid, command: ps.stdout.trim() };
}

async function doctor(): Promise<void> {
  let bad = 0;
  const ok = (good: boolean, what: string, fix = "") => { console.log(`${good ? "✓" : "✗"} ${what}${good || !fix ? "" : `\n    → ${fix}`}`); if (!good) bad++; };
  for (const t of ["git", "gh", "just", "docker", "claude", "curl"]) ok((await run("which", [t])).code === 0, `${t} installed`);
  // gh < 2.73 asks for the sunset Projects (classic) fields on `gh pr edit` and fails (cli/cli#10942).
  const ghv = /gh version (\d+)\.(\d+)/.exec((await run("gh", ["--version"])).stdout);
  ok(!!ghv && (+ghv[1] > 2 || (+ghv[1] === 2 && +ghv[2] >= 73)), `gh ≥ 2.73 (have ${ghv ? `${ghv[1]}.${ghv[2]}` : "none"})`, "brew upgrade gh");
  // What pr-daemon itself would use, not `gh auth status`: in a container gh has no
  // login of its own and every call goes through a token file (ghAuth / asOwner).
  const who = await asViewer(() => run("gh", ["api", "user", "--jq", ".login"]));
  const login = who.code === 0 ? who.stdout.trim() : "";
  ok(!!login, `gh is logged in${login ? ` as @${login}, through ${loginName(ghAuth(VIEWER))}: pr-daemon pushes, opens PRs and comments as this user` : ""}`,
    inContainer()
      ? `no GitHub login this container can use, so pr-daemon doesn't know who it acts as and git has no identity to commit with.
      There is no \`gh auth login\` in here: the credentials mount is read-only and nothing can open a browser. Write the token
      on the HOST instead, into the directory docker/.env gives as PR_DAEMON_CREDENTIALS_DIR:

        printf %s '<the token>' > "$PR_DAEMON_CREDENTIALS_DIR/gh-tokens/<owner>"   # one per repo owner
        chmod 600 "$PR_DAEMON_CREDENTIALS_DIR/gh-tokens/<owner>"

      (or gh-token in that directory, for owners with no file of their own). Then: just container-restart
      The scopes each one needs are in docs/credentials.md.`
      : "gh auth login");
  // The same login the agents get. Claude's own (the Keychain on macOS) can differ
  // between this shell and the service: an SSH session can't read the Keychain.
  const ca = claudeAuth();
  const from = { env: `$${CLAUDE_TOKEN_ENV}`, file: CLAUDE_TOKEN_FILE, claude: "Claude's own login (the Keychain on macOS)" }[ca.source];
  const c = await run("claude", ["-p", "Reply with exactly: ok", "--max-turns", "1"], { timeoutMs: 90_000, env: claudeEnv() });
  ok(c.code === 0 && /ok/i.test(c.stdout), `claude works headless, logged in through ${from}`, `${c.stdout.trim() || c.stderr.trim()}
    → for a login the service can always use: claude setup-token, then put the token in ${CLAUDE_TOKEN_FILE} (chmod 600)`);
  if (ca.loose) ok(false, `${CLAUDE_TOKEN_FILE} is private`, `chmod 600 ${CLAUDE_TOKEN_FILE}`);
  // Desktop notices: osascript works without it, but shows as "Script Editor", can't open the PR, and is often dropped under launchd.
  if (inContainer()) console.log(`· in a container: desktop notices can't leave it, so "Needs you" on the status page (and its browser notifications) is where they appear`);
  else if (process.platform === "darwin") ok((await run("which", ["terminal-notifier"])).code === 0, "terminal-notifier installed (desktop notices you can click)", "brew install terminal-notifier, then allow it in System Settings → Notifications");
  else if (process.platform === "linux" && !inContainer()) ok((await run("which", ["notify-send"])).code === 0, "notify-send installed (desktop notices)", "install libnotify (notify-send)");
  const docker = await run("docker", ["info"], { timeoutMs: 20_000 });
  ok(docker.code === 0, "docker is running", "start Docker Desktop");
  if (docker.code === 0) await dockerNetworks(ok);
  if (inContainer()) await containerChecks(ok, docker.code === 0);
  try {
    const cfg = loadConfig();
    ok(true, `config is valid (${CONFIG_PATH})`);
    // Two places name the page's port in a container, and they have to agree:
    // compose publishes PR_DAEMON_PORT, the page listens on config.toml's.
    const published = Number(process.env.PR_DAEMON_PORT ?? 0);
    if (inContainer() && published) {
      ok(published === cfg.port, `the published port is the one the page listens on (${cfg.port})`,
        `docker/.env publishes ${published}, ${CONFIG_PATH} says port = ${cfg.port}, so nothing answers on either.
      Make them the same, then: just container-up`);
    }
    ok(cfg.repos.length > 0, cfg.repos.length ? `${cfg.repos.length} repo(s) configured: ${cfg.repos.map((r) => r.name).join(", ")}` : "no repositories configured yet",
      `add one block per repo to ${CONFIG_PATH} (the double brackets make it a list):\n\n      [[repos]]\n      name = "your-org/your-repo"\n`);
    await reportPlugins(cfg, ok);
    reportSkills(cfg, ok);
    if (!cfg.allowedUsers.length) console.log(`· allowed_users is empty, so only the gh user may direct agents. To keep it that way if the login ever changes:
    → in ${CONFIG_PATH}: allowed_users = ["${login || "your-github-login"}"]`);
    // Each repo through its owner's login, as the daemon does it: a fine-grained
    // token belongs to one account or org, so there's one per owner in gh-tokens/.
    const loose = new Set<string>();
    for (const r of cfg.repos) await asOwner(r.name, async () => {
      const ga = ghAuth();
      if (ga.loose) loose.add(ga.file);
      const v = await run("gh", ["api", `repos/${r.name}`, "--jq", ".permissions.push"]);
      const owner = r.name.split("/")[0];
      ok(v.stdout.trim() === "true", `you can push to ${r.name}, through ${loginName(ga)}`,
        ga.source === "file" ? `${v.stderr.trim() || v.stdout.trim()}: give that token access to ${r.name} (Contents read/write), or check that it's for ${owner}` : "");
      if (!r.workflows) return;
      ok(await gh.hasWorkflowScope(), `${r.name}: agents may edit workflows (workflows = true), and that login may push them${ga.fine ? " (a fine-grained token's permissions can't be read: give it Workflows read/write)" : ""}`,
        `a fine-grained token for ${owner} in ${join(GH_TOKENS_DIR, owner)} with Workflows read/write (README: Letting agents edit workflows), or gh auth refresh -h github.com -s workflow`);
      if (ga.source === "gh") console.log(`    → that permission is your own gh login's, for every repo you can reach. A fine-grained token for ${owner}'s repos in ${join(GH_TOKENS_DIR, owner)} keeps agents to those (README: Safety)`);
    });
    for (const f of loose) ok(false, `${f} is private`, `chmod 600 ${f}`);
    const p = cfg.preview;
    if (p.domain && p.proxy !== "off") {
      const hasCaddy = (await run("which", ["caddy"])).code === 0;
      const usable = p.proxy === "binary" ? hasCaddy : p.proxy === "docker" ? docker.code === 0 : hasCaddy || docker.code === 0;
      ok(usable, `preview proxy for *.${p.domain} (${p.proxy}${p.proxy === "auto" ? `: ${hasCaddy ? "caddy binary" : "docker"}` : ""})`,
        inContainer()
          ? `in a container the proxy has to be Docker — it binds the host's ports ${p.httpPort} and ${p.httpsPort}, which this container doesn't have.\n      In ${CONFIG_PATH}, under [preview]: proxy = "docker"`
          : "brew install caddy, or start Docker");
      if (p.dns) await wildcardChecks(ok, p.domain, p.dns, p.proxy === "docker" || (p.proxy === "auto" && !hasCaddy));
      // curl and Chrome resolve *.localhost themselves, so a .localhost preview
      // domain is unreachable from inside the container whatever /etc/hosts says.
      if (inContainer() && /(^|\.)localhost$/.test(p.domain)) {
        ok(false, `the preview domain is one agents in here can resolve`,
          `curl and Chrome map every *.localhost name to loopback themselves (RFC 6761) and ignore /etc/hosts, so an agent
      in this container opening https://<branch>.${p.domain} reaches the container, not Caddy. Your own browser is fine;
      the agents, Playwright and the screenshots are not. Use any other name — a made-up one is enough, pr-daemon writes
      the /etc/hosts entries inside the container itself:

        in ${CONFIG_PATH}, under [preview]: domain = "previews.test"

      To open previews in your own browser too, add one line per host to the machine's /etc/hosts:

        sudo sh -c 'echo "127.0.0.1 pr-daemon.previews.test" >> /etc/hosts'

      (or keep a real domain, which needs nothing extra.) Leaving it as it is costs you the agents' screenshots.`);
      }
      const example = `${cfg.repos[0] ? "42-example" : "x"}.${p.domain}`;
      // Node's resolver, not `dig`: the container has no dig, and the question is the same.
      // resolve4 follows any CNAME chain at the resolver, so only a missing address is a
      // failure. The chain is then the diagnostic, because a CNAME to a dead name ("home."
      // rather than "home.example.com.") resolves to nothing and says nothing about why.
      const { ip, chain } = await resolves(example);
      ok(!!ip || /\.localhost$/.test(p.domain), `DNS: ${example} resolves${ip ? ` (${ip})` : chain.length ? ` (no: ${[example, ...chain].join(" → ")} has no address)` : ""}`,
        `point *.${p.domain} at this machine (a wildcard A record, or a CNAME to its full name), and forward ports ${p.httpPort} and ${p.httpsPort} to it`);
      // The proxy's own page: DNS, port forward, Caddy and TLS together, no preview stack involved.
      const url = `${publicUrl(cfg, CHECK_LABEL)}${CHECK_PATH}`;
      const hello = await run("curl", ["-sS", "-m", "15", ...(p.tls === "internal" ? ["-k"] : []), url]);
      ok(hello.stdout === CHECK_BODY, `preview proxy answers at ${url}`,
        hello.stderr.trim() || hello.stdout.trim() || `no answer: is pr-daemon serving? check DNS, the port forwards and ${CADDY_LOG} (certificates)`);
      if (p.pageUser) {
        // The status page must ask for the login; a 200 here would mean it's open to anyone.
        const page = await run("curl", ["-sS", "-m", "15", "-o", "/dev/null", "-w", "%{http_code}", ...(p.tls === "internal" ? ["-k"] : []), `${publicUrl(cfg, CHECK_LABEL)}/`]);
        ok(page.stdout === "401", `status page at ${publicUrl(cfg, CHECK_LABEL)}/ asks for a login (user ${p.pageUser})`,
          `it answered ${page.stdout || page.stderr.trim()}; expected 401`);
      }
    } else {
      console.log(`· no preview domain: previews use local URLs (set [preview] domain to get https://<branch>.<domain>)`);
    }
  } catch (e) { ok(false, "config is valid", (e as Error).message); }
  // The preview stacks as the daemon last probed them. "degraded" is the case
  // that used to pass unnoticed: the stack is running, and the address a
  // person opens answers something that isn't the app.
  try {
    const stacks = new Store(openDb()).stacks();
    if (stacks.length) console.log(`· ${stacks.length} preview stack(s), as pr-daemon last probed them:`);
    for (const s of stacks) {
      const state = stackState(s);
      ok(["up", "unknown", "stopped", "ci-only"].includes(state), `  ${s.branch}: ${state === "unknown" ? "not probed yet" : state === "stopped" ? "stopped (Tear down; Restart brings it back)" : state === "ci-only" ? "CI only, no stack (swap the PR's label for :stack to start one)" : state}`, errorTail(s.error));
    }
  } catch { /* no database yet: nothing has run */ }
  process.exit(bad ? 1 : 0);
}

/**
 * The address `name` resolves to, and — when nothing does — the CNAME chain it
 * ends in, which is what tells the owner where to look.
 */
async function resolves(name: string): Promise<{ ip: string; chain: string[] }> {
  const first = async (f: (n: string) => Promise<string[]>, n: string): Promise<string> =>
    await f(n).then((a) => a[0] ?? "", () => "");
  // An IPv6-only name (AAAA, or a CNAME to one) resolves too.
  const ip = await first(resolve4, name) || await first(resolve6, name);
  if (ip) return { ip, chain: [] };
  const chain: string[] = [];
  for (let n = name; chain.length < 4;) {
    const next = await first(resolveCname, n);
    if (!next) break;
    chain.push(next);
    n = next;
  }
  return { ip: "", chain };
}

/** The plugins config.toml lists for the agents, as claude sees them now. */
/**
 * A stack's stored error can be a whole failed `up`'s output (12 KB of an nhost
 * start), which printed in full reads as if doctor were starting the stack. It
 * never runs a stack command: this is the end of what the last attempt said.
 */
function errorTail(error: string): string {
  const lines = error.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  if (lines.length <= 4) return error;
  return `${lines.slice(-3).join("\n    ")}\n    (the last lines of the last attempt; the whole output is on the status page's row for this stack)`;
}

async function reportPlugins(cfg: ReturnType<typeof loadConfig>, ok: (good: boolean, what: string, fix?: string) => void): Promise<void> {
  const { marketplaces, plugins } = cfg.agent;
  if (!marketplaces.length && !plugins.length) return;
  const have = await installed();
  const fix = (what: string) => `${pluginHelp([{ what, error: "" }], inContainer())}
      (pr-daemon also tries this itself at startup and when the list changes; the status page's events say why it failed)`;
  for (const m of marketplaces) ok(hasMarketplace(have.marketplaces, m), `marketplace ${m} added for the agents`, fix(`marketplace ${m}`));
  for (const p of plugins) {
    const got = findPlugin(have.plugins, p);
    ok(!!got?.enabled, `plugin ${p} ${got ? (got.enabled ? "installed" : "installed but disabled") : "installed"} for the agents`, fix(got ? `enable ${got.id}` : `plugin ${p}`));
  }
}

/**
 * The skills the review steps ask for, and whether this machine has them. A
 * skill that isn't here may still be in a target repo's .claude/skills/ or
 * built into claude, so a missing one is a note, not a failure: the job's
 * events say for sure when an agent didn't load it.
 */
function reportSkills(cfg: ReturnType<typeof loadConfig>, ok: (good: boolean, what: string, fix?: string) => void): void {
  const want = [...new Set([cfg.review.steps, ...cfg.repos.map((r) => stepsFor(cfg, r))].flat().flatMap((s) => s.skills))];
  const home = inContainer() ? SKILLS_HOME : join(HOME, ".claude", "skills");
  if (inContainer()) ok(existsSync(home), `skills directory on the config mount (${home}, linked as ~/.claude/skills)`, `restart the container: its entrypoint creates and links it (just container-restart)`);
  if (!want.length) return;
  const bare = (k: string) => k.slice(k.indexOf(":") + 1);
  const here = want.filter((k) => existsSync(join(home, bare(k), "SKILL.md")));
  const other = want.filter((k) => !here.includes(k));
  if (here.length) ok(true, `review step skills in ${home}: ${here.join(", ")}`);
  if (other.length) console.log(`· review step skills not in ${home}: ${other.join(", ")}. Fine if the target repo has them in .claude/skills/, or claude has them built in (/code-review, /simplify, /security-review). Otherwise:
    → copy each one to ${home}/<name>/SKILL.md`);
}

/**
 * The container's own setup, which has failure modes a host install can't have.
 * The one that matters most is the work disk's path: a preview stack's
 * `docker compose` runs against the host's Docker and bind-mounts its worktree
 * by host path, so if the work mount isn't at the same path on both sides the
 * stack comes up with empty mounts and nothing says why. That is checked for
 * real, by having the host's Docker show us the directory from a sibling
 * container.
 */
async function containerChecks(ok: (good: boolean, what: string, fix?: string) => void, docker: boolean): Promise<void> {
  console.log(`· running in a container (the host is reached as ${LOCAL_HOST || "nothing: set PR_DAEMON_LOCAL_HOST=host.docker.internal"})`);
  console.log(`    config      ${CONFIG_HOME}`);
  console.log(`    credentials ${CREDENTIALS_HOME}`);
  console.log(`    data        ${DATA_HOME}`);
  console.log(`    work        ${WORK_HOME}`);
  console.log(`    skills      ${SKILLS_HOME} (as ~/.claude/skills)`);
  for (const [what, dir] of [["config", CONFIG_HOME], ["work", WORK_HOME]] as const) {
    const probe = join(dir, `.pr-daemon-write-test-${process.pid}`);
    let wrote = false;
    try { writeFileSync(probe, "x"); wrote = true; rmSync(probe); } catch { /* reported below */ }
    ok(wrote, `the ${what} mount is writable (${dir})`, "mount it read-write in docker/compose.yaml");
  }
  // The credentials mount is meant to be read-only: nothing that runs in this
  // container should be able to add or alter a login.
  const credProbe = join(CREDENTIALS_HOME, `.pr-daemon-write-test-${process.pid}`);
  let credWritable = false;
  try { writeFileSync(credProbe, "x"); credWritable = true; rmSync(credProbe); } catch { /* as intended */ }
  if (credWritable) console.log(`· the credentials mount is writable. Adding ":ro" to it in docker/compose.yaml means nothing in here can alter a login.`);
  else ok(true, `the credentials mount is read-only (${CREDENTIALS_HOME})`);

  // The data mount: read-only like the credentials, and at the host's own path
  // like the work disk, so a stack's compose file can bind-mount from it.
  if (!existsSync(DATA_HOME)) {
    console.log(`· no data mount at ${DATA_HOME}. Only needed if a repo's preview stack reads files you leave for it ($PR_DAEMON_DATA):
    → set PR_DAEMON_DATA in docker/.env to a host directory, then: just container-restart`);
  } else {
    const dataProbe = join(DATA_HOME, `.pr-daemon-write-test-${process.pid}`);
    let dataWritable = false;
    try { writeFileSync(dataProbe, "x"); dataWritable = true; rmSync(dataProbe); } catch { /* as intended */ }
    if (dataWritable) console.log(`· the data mount is writable. Add ":ro" to it in docker/compose.yaml, so no agent or stack can change the files you leave there.`);
    else ok(true, `the data mount is read-only (${DATA_HOME})`);
    const dataHost = process.env.PR_DAEMON_DATA_HOST ?? "";
    if (dataHost) ok(dataHost === DATA_HOME, `the data mount is at the same path on the host (${dataHost})`,
      `it is ${dataHost} outside and ${DATA_HOME} in here. Mount it as "${dataHost}:${dataHost}:ro" so a stack's compose file can bind-mount from it.`);
    const repos = readdirSync(DATA_HOME, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
    console.log(`· repos with data: ${repos.length ? repos.join(", ") : "none yet (make <org>__<repo>/ in it)"}`);
  }

  const host = process.env.PR_DAEMON_WORK_HOST ?? "";
  if (host) {
    ok(host === WORK_HOME, `the work disk is at the same path on the host (${host})`,
      `it is ${host} outside and ${WORK_HOME} in here. Mount it as "${host}:${host}" so a preview stack's bind mounts point at the right place.`);
  }
  if (!docker) return;
  // Ask the host's Docker to read, through that same path, a file we just wrote.
  const marker = `${Date.now()}-${process.pid}`;
  const file = ".pr-daemon-work-marker";
  try {
    writeFileSync(join(WORK_HOME, file), marker);
    const self = (await run("docker", ["inspect", "-f", "{{.Config.Image}}", hostname()], { timeoutMs: 20_000 })).stdout.trim();
    if (!self) { console.log("· couldn't find this container's own image, so the work path wasn't verified through the host's Docker"); return; }
    const r = await run("docker", ["run", "--rm", "-v", `${WORK_HOME}:/probe:ro`, "--entrypoint", "cat", self, `/probe/${file}`], { timeoutMs: 60_000 });
    ok(r.stdout.trim() === marker, `the host's Docker sees the work disk at ${WORK_HOME}, so a preview stack can bind-mount its worktree`,
      `a sibling container mounting ${WORK_HOME} got ${r.stdout.trim() ? "different content" : (r.stderr.trim().slice(-200) || "nothing")}.
      Preview stacks would come up with empty mounts. Mount the work disk at the same path inside and outside (docker/compose.yaml).`);
  } catch (e) {
    console.log(`· couldn't verify the work path through the host's Docker: ${(e as Error).message}`);
  }
}

/** preview.dns: the token works and sees the zone, and Caddy can use it. */
async function wildcardChecks(ok: (good: boolean, what: string, fix?: string) => void, domain: string, provider: string, docker: boolean): Promise<void> {
  const token = dnsToken();
  ok(!!token, `${provider} API token for the wildcard certificate`,
    `create one at dash.cloudflare.com/profile/api-tokens with Zone > DNS > Edit on just this zone, then put it in ${DNS_TOKEN_FILE} (chmod 600) or $${DNS_TOKEN_ENV}`);
  if (!token) return;
  // The header goes through stdin so the token never appears in a process list.
  const api = async (path: string) => {
    const r = await run("curl", ["-sS", "-m", "15", "-H", "@-", `https://api.cloudflare.com/client/v4${path}`], { input: `Authorization: Bearer ${token}\n` });
    try { return JSON.parse(r.stdout); } catch { return { success: false, errors: [{ message: r.stderr.trim() || r.stdout.trim() }] }; }
  };
  // A user-owned token verifies at /user/tokens/verify; an account-owned one
  // (`cfat_…`) is "Invalid API Token" there and verifies under its account.
  let v = await api("/user/tokens/verify");
  if (!v.success) {
    const accounts = await api("/accounts");
    for (const a of accounts.success ? accounts.result ?? [] : []) {
      const av = await api(`/accounts/${a.id}/tokens/verify`);
      if (av.success) { v = av; break; }
    }
  }
  ok(v.success && v.result?.status === "active", `${provider} accepts the token`, v.errors?.[0]?.message ?? "the token was rejected");
  if (!v.success) return;
  // The zone is the domain or one of its parents (home.example.com → example.com).
  const labels = domain.split(".");
  let zone = "";
  for (let i = 0; i < labels.length - 1 && !zone; i++) {
    const z = await api(`/zones?name=${labels.slice(i).join(".")}`);
    if (z.success && z.result?.length) zone = z.result[0].name;
  }
  ok(!!zone, `the token can see the DNS zone for ${domain}${zone ? ` (${zone})` : ""}`, "give the token Zone > DNS > Edit on that zone");
  if (!docker) {
    ok(await caddyHasDns(provider), `caddy has the ${provider} DNS module`, `caddy add-package ${DNS_MODULE}   (redo after upgrading caddy)`);
  } else {
    console.log(`· Docker mode builds a Caddy image with the ${provider} DNS module on first start`);
  }
}

/**
 * Docker's default address pool fits roughly 31 bridge networks, and each
 * preview stack takes one or two. Leftovers from branches that are long gone
 * fill it up, and then every `up` fails with "all predefined address pools
 * have been fully subnetted". pr-daemon removes the networks it created when
 * it tears a stack down; this counts what's there, and never deletes anything.
 */
async function dockerNetworks(ok: (good: boolean, what: string, fix?: string) => void): Promise<void> {
  const ids = (await run("docker", ["network", "ls", "-q", "--filter", "driver=bridge"], { timeoutMs: 20_000 }))
    .stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!ids.length) return;
  const info = await run("docker", ["network", "inspect", ...ids, "--format", "{{.Name}} {{len .Containers}}"], { timeoutMs: 30_000 });
  const lines = info.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  const idle = lines.filter((l) => l.endsWith(" 0"));
  const crowded = ids.length >= 24;    // the pool runs out at about 31
  ok(!crowded, `docker bridge networks: ${ids.length}, ${idle.length} with nothing attached`,
    `the address pool is nearly full; the next preview may fail to start.\n      Empty ones to consider removing (docker network rm <name>):\n      ${
      idle.slice(0, 12).map((l) => l.replace(/ 0$/, "")).join("\n      ")}`);
}

// ---------- service ----------
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const unitPath = join(homedir(), ".config", "systemd", "user", `${LABEL}.service`);
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

async function installService(): Promise<void> {
  if (inContainer()) {
    throw new Error(`this is the container: there is no launchd or systemd in here to install into.
  Restarting at boot is the compose restart policy, which docker/compose.yaml already sets:
      just container-up        # start it, and again whenever Docker starts
      just container-down      # stop it
  To have Docker itself start at login, enable that in Docker Desktop (or: systemctl enable docker).`);
  }
  mkdirSync(WORK_HOME, { recursive: true });
  const args = [process.execPath, "--no-warnings=ExperimentalWarning", join(SRC, "cli.ts"), "serve"];
  const logFile = join(WORK_HOME, "pr-daemon.log");
  // Carry the roots into the service when they aren't the one default directory —
  // a host install that uses the container's three directories (going back to
  // launchd for a while, say) has to find them again, and a service that quietly
  // started on an empty state instead would look like it had lost everything.
  const roots = Object.entries({
    PR_DAEMON_CONFIG_HOME: CONFIG_HOME, PR_DAEMON_CREDENTIALS_HOME: CREDENTIALS_HOME, PR_DAEMON_WORK_HOME: WORK_HOME,
    PR_DAEMON_DATA_HOME: DATA_HOME,
  }).filter(([k, v]) => v !== (k === "PR_DAEMON_DATA_HOME" ? join(HOME, "data") : HOME));
  // PR_DAEMON_HOME itself too: the roots default to it, so with it set and the
  // roots not, the filter above keeps nothing and the service would start on
  // ~/.pr-daemon instead.
  if (process.env.PR_DAEMON_HOME) roots.unshift(["PR_DAEMON_HOME", HOME]);
  if (process.platform === "darwin") {
    // AbandonProcessGroup: preview stacks started by pr-daemon survive it restarting.
    writeFileSync(plistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xml(process.env.PATH ?? "")}</string>
    <key>HOME</key><string>${xml(homedir())}</string>${roots.map(([k, v]) => `
    <key>${k}</key><string>${xml(v)}</string>`).join("")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ExitTimeOut</key><integer>${EXIT_DEADLINE_MS / 1000 + 5}</integer>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`);
    const uid = process.getuid!();
    await run("launchctl", ["bootout", `gui/${uid}/${LABEL}`]);
    const r = await run("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
    if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr}`);
    console.log(`Installed and started. Logs: ${logFile}\nStatus page: http://localhost:${loadConfig().port}`);
  } else {
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, `[Unit]\nDescription=pr-daemon\n\n[Service]\nExecStart=${args.join(" ")}\nEnvironment=PATH=${process.env.PATH}\n${roots.map(([k, v]) => `Environment=${k}=${v}\n`).join("")}Restart=always\nKillMode=process\nStandardOutput=append:${logFile}\nStandardError=append:${logFile}\n\n[Install]\nWantedBy=default.target\n`);
    await run("systemctl", ["--user", "daemon-reload"]);
    const r = await run("systemctl", ["--user", "enable", "--now", LABEL]);
    if (r.code !== 0) throw new Error(`systemctl failed: ${r.stderr}`);
    console.log(`Installed and started. Logs: ${logFile}`);
  }
}

async function uninstallService(): Promise<void> {
  if (process.platform === "darwin") {
    await run("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`]);
    if (existsSync(plistPath)) (await import("node:fs")).rmSync(plistPath);
  } else {
    await run("systemctl", ["--user", "disable", "--now", LABEL]);
    if (existsSync(unitPath)) (await import("node:fs")).rmSync(unitPath);
  }
  console.log("Stopped and removed. Caddy stopped with it, so the public preview URLs are down.\nPreview stacks keep running on their local ports; tear them down from the status page before uninstalling if you want them gone.");
}

main(process.argv.slice(2)).catch((e) => { console.error(`pr-daemon: ${(e as Error).message}`); process.exit(1); });
