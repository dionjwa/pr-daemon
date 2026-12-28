import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asOwner, ghTokenFile, VIEWER, parseAmount, parseDuration, formatAmount, run, sh, sleep, step, viaHost, withSteps } from "./util.ts";
import { DEFAULT_STEPS, DEFAULT_TOML, HOME, NOTICE_KINDS, parseConfig, dataFor, secretsFor, setTopLevel, stepPromptKind, stepsFor } from "./config.ts";
import { buildDiscussion, issueForPr, missingSkills, refsNote, render, restart, reviewWantsRevise, section, skillsNote, workflowsNote, type Ctx } from "./pipeline.ts";
import { AGENT_KINDS, openDb, PRIORITY, Store } from "./db.ts";
import { gate, windowState } from "./budget.ts";
import { commentFeedback, graphqlLogin, isListed, isPullRequest, parseCommand, withMark, untrustedCommits, untrustedWriters } from "./gh.ts";
import { MAX_RESULT, parseTranscript, skillsUsed } from "./transcript.ts";
import { agentPids } from "./agent.ts";
import * as stack from "./stack.ts";
import { refsFor } from "./git.ts";
import { hostsBlock, LOOPBACK_NAMES, stackNames } from "./hosts.ts";
import { findPlugin, hasMarketplace, pluginHelp, pluginPlan } from "./plugins.ts";

test("human amounts", () => {
  assert.equal(parseAmount("40M"), 40_000_000);
  assert.equal(parseAmount("1.5m"), 1_500_000);
  assert.equal(parseAmount("500k"), 500_000);
  assert.equal(parseAmount("40,000,000"), 40_000_000);
  assert.equal(parseAmount("2B tokens"), 2_000_000_000);
  assert.equal(parseAmount(""), null);
  assert.throws(() => parseAmount("lots"));
  assert.equal(formatAmount(2_734_000), "2.73M");
});

test("durations", () => {
  assert.equal(parseDuration("5h"), 5 * 3600e3);
  assert.equal(parseDuration("1h30m"), 90 * 60e3);
  assert.equal(parseDuration(60), 60e3);
  assert.throws(() => parseDuration("soon"));
  assert.throws(() => parseDuration("5h later"));
});

test("render is single-pass", () => {
  assert.equal(render("a {{X}} b {{Y}} {{1X}}", { X: "{{Y}}", Y: "y" }), "a {{Y}} b y {{1X}}");
  assert.equal(render("{{MISSING}}!", {}), "!");
  assert.equal(render("$& $1 \\", {}), "$& $1 \\");
  assert.equal(render("{{X}}", { X: "$& $1" }), "$& $1");
});

test("default config parses, with no limits", () => {
  const c = parseConfig(DEFAULT_TOML);
  assert.equal(c.label, "agent");
  assert.equal(c.budget.tokens, null);
  assert.equal(c.budget.windowMs, 5 * 3600e3);
  assert.equal(c.repos.length, 0);
});

test("config validation gives readable errors", () => {
  assert.throws(() => parseConfig(`[budget]\ntokens = "heaps"`), /budget.tokens/);
  assert.throws(() => parseConfig(`[[repos]]\nname = "nope"`), /owner\/repo/);
  assert.throws(() => parseConfig(`poll = "1s"`), /at least 10s/);
  assert.throws(() => parseConfig(`port = `), /TOML syntax/);
  const c = parseConfig(`[budget]\ntokens = "40M"\nper_issue = "5M"\n[[repos]]\nname = "o/r"\ncheck = ""`);
  assert.equal(c.budget.tokens, 40e6);
  assert.equal(c.repos[0].up, "just pr-daemon-up");
  assert.equal(c.repos[0].check, "");
});

test("the repos list: several blocks, and the mistakes people make with TOML", () => {
  const c = parseConfig(`[[repos]]\nname = "o/api"\n\n[[repos]]\nname = "o/web"\ncheck = "just test"`);
  assert.deepEqual(c.repos.map((r) => r.name), ["o/api", "o/web"]);
  assert.equal(c.repos[0].check, "just pr-daemon-check");   // settings belong to their own block
  assert.equal(c.repos[1].check, "just test");
  assert.throws(() => parseConfig(`[repos]\nname = "o/r"`), /DOUBLE brackets/);        // single brackets
  assert.throws(() => parseConfig(`repos = ["o/r"]`), /block of settings/);            // a bare list
  assert.throws(() => parseConfig(`[[repos]]\ncheck = ""`), /has no name/);
  assert.throws(() => parseConfig(`[[repos]]\nname = "your-org/your-repo"`), /replace the example/);
  assert.throws(() => parseConfig(`[[repos]]\nname = "o/r"\n[[repos]]\nname = "o/r"`), /two \[\[repos\]\] blocks/);
});

test("docker networks: what a stack owns, and the pool-exhaustion hint", () => {
  // Remembered across several `up`s, deduped, and empty when nothing was created.
  assert.equal(withNetworks("", ["a", "b"]), "a b");
  assert.equal(withNetworks("a b", ["b", "c"]), "a b c");
  assert.equal(withNetworks(undefined, []), "");

  const real = "failed to create network app_default: Error response from daemon: " +
    "could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network";
  assert.match(poolHint(real), /Docker has no address space left/);
  assert.match(poolHint("all predefined address pools have been fully subnetted"), /docker network ls/);
  assert.equal(poolHint("just: command not found"), "");
});

test("budget window, per-issue cap, and when it frees up", () => {
  const dir = mkdtempSync(join(tmpdir(), "prd-"));
  const store = new Store(openDb(join(dir, "t.db")));
  const cfg = parseConfig(`[budget]\nwindow = "5h"\ntokens = "1M"\nper_issue = "700k"\ncount_cache_reads = false`);
  const id = store.enqueue({ repo: "o/r", kind: "build", number: 1, trigger_key: "k" })!;
  const job = store.job(id)!;
  const now = Date.now();
  const add = (at: number, n: number, cacheRead = 0) => store.db.prepare(
    "INSERT INTO usage(job_id, repo, issue, at, input, output, cache_create, cache_read) VALUES(?, 'o/r', ?, ?, ?, 0, 0, ?)")
    .run(job.id, 1, at, n, cacheRead);
  add(now - 4 * 3600e3, 400_000, 9_000_000);   // cache reads not counted
  assert.deepEqual(gate(store, cfg, "o/r", 1, now), { ok: true });
  add(now - 3600e3, 400_000);
  const g = gate(store, cfg, "o/r", 1, now);        // 800k on issue 1 > 700k cap
  assert.equal(g.ok, false);
  assert.equal(!g.ok && g.needsHuman, true);
  assert.equal(gate(store, cfg, "o/r", 2, now).ok, true);   // other issues are fine
  store.db.prepare("INSERT INTO usage(job_id, repo, issue, at, input, output, cache_create, cache_read) VALUES(?, 'o/r', 2, ?, 300000, 0, 0, 0)").run(job.id, now - 60e3);
  const w = windowState(store, cfg, now);
  assert.equal(w.used, 1_100_000);
  assert.equal(w.freesAt, now - 4 * 3600e3 + 5 * 3600e3);  // when the oldest 400k ages out
  const g2 = gate(store, cfg, "o/r", 2, now);
  assert.equal(!g2.ok && g2.needsHuman, false);
});

import { adminAddress, caddyConfig, CADDY_LOG, CHECK_BODY, CHECK_PATH, hostLabel, OPEN_PATHS, pageUrl, publicEnv, publicUrl, serviceUrl } from "./proxy.ts";
import { parseUp, poolHint, stackState } from "./stack.ts";
import { stackWhere, withNetworks } from "./pipeline.ts";
import type { Stack } from "./db.ts";

const stackOf = (branch: string, url: string, repo = "o/r", routes: Record<string, string> = {}): Stack => ({
  repo, branch, issue: Number(branch.split("-")[0]), worktree: "/w", url, pr: null, builder_session: "", healthy: 1, error: "", networks: "",
  routes: JSON.stringify(routes), public_ok: -1, local_code: null, public_code: null,
  checks_state: "", checks_detail: "", checks_sha: "", checks_at: null, checked_at: null, created_at: 0,
  mergeable: "", merge_note: "", merge_level: "", merge_at: null, stopped_at: null, mode: "stack",
});

test("a stack torn down by hand is stopped and gets no route", () => {
  const on = parseConfig(`[preview]\ndomain = "preview.example.com"`);
  const running = stackOf("1-a", "http://127.0.0.1:3001"), stopped = { ...stackOf("2-b", "http://127.0.0.1:3002"), stopped_at: 1 };
  assert.equal(stackState(stopped), "stopped");
  assert.equal(stackState(running), "up");
  const text = JSON.stringify(caddyConfig(on, [running, stopped], "binary"));
  assert.ok(text.includes("1-a.preview.example.com"));
  assert.ok(!text.includes("2-b.preview.example.com"));
});

test("branch → DNS label", () => {
  assert.equal(hostLabel("94-my-new-feature"), "94-my-new-feature");
  assert.equal(hostLabel("94-My_New.Feature"), "94-my-new-feature");
  assert.equal(hostLabel("x".repeat(80)).length, 48);   // leaves room for "--<service>" in 63
  assert.equal(hostLabel("--a--"), "a");
});

test("public URLs", () => {
  const on = parseConfig(`[preview]\ndomain = "preview.example.com"`);
  assert.equal(publicUrl(on, "94-my-new-feature"), "https://94-my-new-feature.preview.example.com");
  assert.equal(publicUrl(parseConfig(`[preview]\ndomain = "p.test"\nhttps_port = 8443`), "1-a"), "https://1-a.p.test:8443");
  assert.equal(publicUrl(parseConfig(`[preview]\ndomain = "p.test"\nhttps_port = 8443\npublic_port = 443`), "1-a"), "https://1-a.p.test");
  assert.equal(publicUrl(parseConfig(`[preview]\ndomain = "p.test"\ntls = "off"`), "1-a"), "http://1-a.p.test");
  assert.equal(publicUrl(parseConfig(`[preview]\ndomain = "p.test"\nproxy = "off"`), "1-a"), "");
  assert.equal(publicUrl(parseConfig(DEFAULT_TOML), "1-a"), "");
  // The status page is public only with its login set.
  assert.equal(pageUrl(on), "");
  const hash = "$2a$14$" + "x".repeat(53);
  assert.equal(pageUrl(parseConfig(`[preview]\ndomain = "p.test"\npage_user = "me"\npage_password_hash = "${hash}"`)), "https://pr-daemon.p.test");
  assert.equal(serviceUrl(on, "94-my-new-feature", "auth"), "https://94-my-new-feature--auth.preview.example.com");
  assert.equal(serviceUrl(parseConfig(`[preview]\ndomain = "p.test"\nhttps_port = 8443`), "1-a", "db"), "https://1-a--db.p.test:8443");
  assert.ok(new URL(serviceUrl(on, "9-" + "x".repeat(80), "abcdefghijkl")).hostname.split(".")[0].length <= 63);
  const env = publicEnv(on, "94-my-new-feature");
  assert.equal(env.PR_DAEMON_PUBLIC_HOST, "94-my-new-feature.preview.example.com");
  assert.equal(env.PR_DAEMON_SERVICE_URL_TEMPLATE.replace("{service}", "auth"), serviceUrl(on, "94-my-new-feature", "auth"));
  assert.deepEqual(Object.values(publicEnv(parseConfig(DEFAULT_TOML), "1-a")), ["", "", ""]);
});

test("preview config validation", () => {
  assert.throws(() => parseConfig(`[preview]\ndomain = "not a domain"`), /preview.domain/);
  assert.throws(() => parseConfig(`[preview]\nproxy = "nginx"`), /preview.proxy must be one of/);
  assert.throws(() => parseConfig(`[[repos]]\nname = "o/r"\nproxy_host = "x"`), /proxy_host/);
  assert.equal(parseConfig(`[preview]\ndomain = "*.Preview.Example.com"`).preview.domain, "preview.example.com");
});

test("up output: the last bare URL, plus PR_DAEMON_ROUTE lines", () => {
  const ok = parseUp("starting…\nPR_DAEMON_ROUTE auth https://local.auth.local.nhost.run:11536\n  PR_DAEMON_ROUTE graphql https://local.graphql.local.nhost.run:11536\nhttps://app.localhost:13536\n");
  assert.deepEqual(ok, { url: "https://app.localhost:13536", routes: { auth: "https://local.auth.local.nhost.run:11536", graphql: "https://local.graphql.local.nhost.run:11536" } });
  assert.deepEqual(parseUp("http://localhost:8080"), { url: "http://localhost:8080", routes: {} });
  assert.match((parseUp("PR_DAEMON_ROUTE Auth-Svc https://x.localhost\nhttp://a") as { error: string }).error, /bad route line/);
  assert.match((parseUp("PR_DAEMON_ROUTE auth\nhttp://a") as { error: string }).error, /bad route line/);
});

test("with a domain the agent is pointed at the public URLs only", () => {
  const cfg = parseConfig(`[preview]\ndomain = "p.example.com"`);
  const up = { ok: true as const, url: "https://app.localhost:1", routes: { auth: "https://a.localhost:2" }, networks: [] };
  const where = stackWhere(cfg, "4-x", up);
  assert.match(where, /^https:\/\/4-x\.p\.example\.com — use ONLY/);
  assert.match(where, /auth → https:\/\/4-x--auth\.p\.example\.com/);
  assert.equal(stackWhere(parseConfig(""), "4-x", up), "https://app.localhost:1");
});

test("preview.dns: one wildcard certificate through DNS-01", () => {
  const cfg = parseConfig(`[preview]\ndomain = "p.example.com"\ndns = "cloudflare"\nemail = "me@example.com"`);
  const c = caddyConfig(cfg, [stackOf("4-x", "http://127.0.0.1:1", "o/r", { auth: "http://127.0.0.1:2" })], "binary") as any;
  assert.deepEqual(c.apps.tls.certificates.automate, ["*.p.example.com"]);
  const [wild, rest] = c.apps.tls.automation.policies;
  assert.deepEqual(wild.subjects, ["*.p.example.com"]);
  assert.equal(wild.issuers[0].email, "me@example.com");
  assert.equal(wild.issuers[0].challenges.dns.provider.name, "cloudflare");
  assert.equal(wild.issuers[0].challenges.dns.provider.api_token, "{env.CLOUDFLARE_API_TOKEN}");  // never the token itself
  assert.equal(rest.subjects, undefined);
  assert.equal(c.apps.http.servers.previews.automatic_https, undefined);   // Caddy ≥ 2.10 prefers the wildcard by itself
  // Without it: per-host certificates, as before.
  const plain = caddyConfig(parseConfig(`[preview]\ndomain = "p.example.com"`), [], "binary") as any;
  assert.equal(plain.apps.tls, undefined);
  assert.throws(() => parseConfig(`[preview]\ndomain = "p.example.com"\ndns = "cloudflare"\ntls = "internal"`), /preview.dns only applies/);
  assert.throws(() => parseConfig(`[preview]\ndns = "route53"`), /preview.dns must be one of: "", cloudflare/);
});

test("caddy config: the status page behind a login, and a log that can't grow forever", () => {
  const hash = "$2a$14$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const cfg = parseConfig(`[preview]\ndomain = "p.example.com"\npage_user = "me"\npage_password_hash = "${hash}"`);
  const c = caddyConfig(cfg, [], "binary") as any;
  const [check, setup, page, fallback] = c.apps.http.servers.previews.routes;
  // The check stays open at its own path, so doctor needs no password.
  assert.deepEqual(check.match, [{ host: ["pr-daemon.p.example.com"], path: [CHECK_PATH] }]);
  assert.equal(check.handle[0].body, CHECK_BODY);
  // The setup instructions are open too (agents have no password), GET only, straight to the page.
  assert.deepEqual(setup.match, [{ host: ["pr-daemon.p.example.com"], path: OPEN_PATHS, method: ["GET", "HEAD"] }]);
  assert.equal(setup.handle.length, 1);
  assert.equal(setup.handle[0].upstreams[0].dial, `127.0.0.1:${cfg.port}`);
  // Everything else on that host asks for the login before it reaches the page, with a Host web.ts accepts.
  assert.deepEqual(page.match, [{ host: ["pr-daemon.p.example.com"] }]);
  assert.equal(page.handle[0].handler, "authentication");
  assert.deepEqual(page.handle[0].providers.http_basic.accounts, [{ username: "me", password: hash }]);
  assert.equal(page.handle[1].upstreams[0].dial, `127.0.0.1:${cfg.port}`);
  assert.deepEqual(page.handle[1].headers.request.set.Host, [`127.0.0.1:${cfg.port}`]);
  assert.equal(fallback.handle[0].status_code, 404);
  // Without a login the page is never put online.
  const open = caddyConfig(parseConfig(`[preview]\ndomain = "p.example.com"`), [], "binary") as any;
  assert.equal(open.apps.http.servers.previews.routes[0].handle[0].body, CHECK_BODY);
  assert.throws(() => parseConfig(`[preview]\npage_user = "me"`), /go together/);
  assert.throws(() => parseConfig(`[preview]\npage_user = "me"\npage_password_hash = "hunter2"`), /bcrypt hash, not the password/);
  assert.throws(() => parseConfig(`[preview]\ntls = "off"\npage_user = "me"\npage_password_hash = "${hash}"`), /needs TLS/);
  // The admin API's own lines are left out; the binary rolls its own file, Docker's log is capped by docker run.
  assert.deepEqual(c.logging.logs.default.exclude, ["admin.api"]);
  assert.equal(c.logging.logs.default.writer.filename, CADDY_LOG);
  assert.ok(c.logging.logs.default.writer.roll_size_mb > 0);
  assert.equal((caddyConfig(cfg, [], "docker") as any).logging.logs.default.writer, undefined);
});

test("caddy config routes each branch host to its local stack", () => {
  const cfg = parseConfig(`[preview]\ndomain = "p.example.com"\nemail = "me@example.com"\n[[repos]]\nname = "o/r"\nproxy_host = "upstream"\n[[repos]]\nname = "o/s"`);
  const c = caddyConfig(cfg, [
    stackOf("94-my-new-feature", "https://framejs-app.localhost:13536", "o/r", { auth: "https://local.auth.local.nhost.run:11536", "bad-name": "http://x.localhost" }),
    stackOf("7-plain", "http://127.0.0.1:8080", "o/s"),
    stackOf("8-no-url", ""),
  ], "binary") as any;
  const server = c.apps.http.servers.previews;
  assert.deepEqual(server.listen, [":443"]);
  assert.equal(server.routes.length, 5); // two stacks + one valid service + the check page + the 404 fallback
  const [a, svc, b, check, fallback] = server.routes;
  // A service: its own host, dialed by name, always with its local Host (gateways route on it).
  assert.deepEqual(svc.match, [{ host: ["94-my-new-feature--auth.p.example.com"] }]);
  assert.equal(svc.handle[0].upstreams[0].dial, "local.auth.local.nhost.run:11536");
  assert.equal(svc.handle[0].transport.tls.server_name, "local.auth.local.nhost.run");
  assert.deepEqual(svc.handle[0].headers.request.set.Host, ["local.auth.local.nhost.run:11536"]);
  assert.deepEqual(a.match, [{ host: ["94-my-new-feature.p.example.com"] }]);
  assert.equal(a.handle[0].upstreams[0].dial, "127.0.0.1:13536");
  assert.equal(a.handle[0].transport.tls.server_name, "framejs-app.localhost");
  assert.deepEqual(a.handle[0].headers.request.set.Host, ["framejs-app.localhost:13536"]);
  assert.equal(b.handle[0].upstreams[0].dial, "127.0.0.1:8080");
  assert.equal(b.handle[0].transport, undefined);
  assert.equal(b.handle[0].headers, undefined);           // proxy_host defaults to public
  // Caddy sends an https upstream its dial address as Host unless told otherwise.
  const tls = caddyConfig(cfg, [stackOf("9-tls", "https://app.localhost:21374", "o/s")], "binary") as any;
  assert.deepEqual(tls.apps.http.servers.previews.routes[0].handle[0].headers.request.set.Host, ["{http.request.hostport}"]);
  assert.deepEqual(check.match, [{ host: ["pr-daemon.p.example.com"] }]);
  assert.equal(check.handle[0].body, CHECK_BODY);
  assert.equal(fallback.handle[0].status_code, 404);
  assert.equal(c.apps.tls.automation.policies[0].issuers[0].email, "me@example.com");
  assert.equal(c.apps.pki.certificate_authorities.local.install_trust, false);
  const d = caddyConfig(cfg, [stackOf("94-x", "https://framejs-app.localhost:13536")], "docker") as any;
  assert.equal(d.apps.http.servers.previews.routes[0].handle[0].upstreams[0].dial, "host.docker.internal:13536");
  assert.match(d.admin.listen, /^0\.0\.0\.0:/);
  assert.deepEqual(d.admin.origins, ["127.0.0.1:2019"]);
});

test("issue text must come from trusted users only", () => {
  const p = { author: "Owner", editors: ["owner", "maintainer"], renamers: ["ghost"] };
  assert.deepEqual(untrustedWriters(p, ["owner"]), ["maintainer", "ghost"]);  // logins match case-insensitively
  assert.deepEqual(untrustedWriters(p, ["OWNER", "maintainer", "ghost"]), []);
  assert.deepEqual(untrustedWriters({ author: "stranger", editors: [], renamers: [] }, ["owner"]), ["stranger"]);
  assert.ok(isListed(["Alice"], "alice"));
  assert.ok(!isListed([], "alice"));
  // A bot is spelled as REST spells it (label events, comments), so one allowed_users entry covers both APIs
  assert.equal(graphqlLogin({ login: "github-actions", __typename: "Bot" }), "github-actions[bot]");
  assert.equal(graphqlLogin({ login: "github-actions", __typename: "User" }), "github-actions");
  assert.equal(graphqlLogin(null), "ghost");
  assert.deepEqual(untrustedWriters({ author: graphqlLogin({ login: "github-actions", __typename: "Bot" }), editors: [], renamers: [] }, ["github-actions[bot]"]), []);
});

test("github-actions[bot] is allowed per repo, never globally", () => {
  const base = `[[repos]]\nname = "o/a"\n`;
  assert.equal(parseConfig(base).repos[0].actions, false);
  assert.equal(parseConfig(base + "actions = true\n").repos[0].actions, true);
  assert.throws(() => parseConfig(`allowed_users = ["me", "GitHub-Actions[bot]"]\n` + base), /actions = true/);
  assert.equal(parseConfig(`allowed_users = ["kodiakhq[bot]"]\n` + base).allowedUsers[0], "kodiakhq[bot]");
});

test("transcript: said, called, came back, once each", () => {
  const lines = [
    { type: "pr-daemon", subtype: "start", at: 1, prompt: "build it", resume: false },
    { type: "system", subtype: "init", model: "m", session_id: "s" },
    { type: "system", subtype: "thinking_tokens", estimated_tokens: 50 },
    { type: "assistant", message: { id: "a", content: [{ type: "thinking", thinking: "" }] } },
    { type: "assistant", message: { id: "a", content: [{ type: "text", text: "Looking around." }] } },
    { type: "assistant", message: { id: "a", content: [{ type: "text", text: "Looking around." }] } },
    { type: "assistant", message: { id: "a", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", description: "list" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x".repeat(MAX_RESULT * 2) }], is_error: true }] } },
    { type: "result", result: "done", is_error: false, num_turns: 3, total_cost_usd: 0.5 },
  ].map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n";
  const t = parseTranscript(lines);
  assert.deepEqual(t.map((e) => e.k), ["start", "init", "text", "tool", "result", "end"]);
  const tool = t[3] as { input: string };
  assert.equal(tool.input, 'ls\n{\n  "description": "list"\n}');
  const res = t[4] as { text: string; error: boolean };
  assert.ok(res.error && res.text.length < MAX_RESULT + 100 && res.text.includes("left out"));
});

test("agentPids finds leftover agents by session, and nothing else", () => {
  const a = "38bdacf0-5107-4cc9-981d-909638a116ff", b = "11111111-2222-3333-4444-555555555555";
  const ps = [
    `  101 claude -p Build it.\\012More --permission-mode bypassPermissions --output-format stream-json --verbose --max-turns 200 --session-id ${a}`,
    `  102 /opt/homebrew/bin/claude -p Continue --resume ${b} --model opus`,
    `  103 /bin/zsh -c source snapshot.sh && eval 'sleep 300' # --session-id ${a}`,
    `  104 vim notes-about-claude -p --resume ${a}`,
    `  105 claude -p other --session-id 99999999-2222-3333-4444-555555555555`,
  ].join("\n");
  assert.deepEqual(agentPids(ps, [a, b]), [{ pid: 101, session: a }, { pid: 102, session: b }]);
});

// ---------------------------------------------------------------- health and checks
import { previewHealth, healthMessage } from "./stack.ts";
import { summarizeChecks } from "./gh.ts";

test("a stack that answers locally isn't necessarily a working preview", () => {
  const state = (l: number, p: number | null) => previewHealth(l, p).state;
  // No public URL: the stack's own answer is the whole story, and a 404 from a
  // running app is the app's answer, not a fault.
  assert.equal(state(200, null), "up");
  assert.equal(state(404, null), "up");
  assert.equal(state(0, null), "down");
  assert.equal(state(502, null), "down");
  // With one: the public URL is what a person opens. This is the case that
  // used to show a green dot while the preview 404'd.
  assert.equal(state(200, 200), "up");
  assert.equal(state(200, 302), "up");
  assert.equal(state(200, 404), "degraded");
  assert.equal(state(200, 0), "degraded");
  assert.equal(state(404, 404), "up");          // the proxy is relaying the app's own answer
  assert.equal(state(0, 200), "down");          // the stack is gone; whatever answers isn't it
  assert.equal(previewHealth(200, 404).reason, "preview-rejected");
  assert.equal(previewHealth(200, 0).reason, "preview-no-answer");
});

test("the degraded message names the fix", () => {
  const o = { url: "https://app.localhost:1", pub: "https://4-x.p.example.com", repo: "o/r", local: 200, publicCode: 404 };
  const msg = healthMessage(previewHealth(200, 404), o);
  assert.match(msg, /proxy_host = "upstream" for o\/r/);
  assert.match(msg, /PR_DAEMON_PUBLIC_HOST.*Restart/);
  assert.match(msg, /4-x\.p\.example\.com/);
  assert.match(healthMessage(previewHealth(200, 0), { ...o, publicCode: 0 }), /\*\.p\.example\.com/);
  assert.equal(healthMessage(previewHealth(200, 200), o), "");
  assert.match(healthMessage(previewHealth(0, null), o), /nothing answered/);
});

test("checks: failure wins, then pending, and skipped isn't failure", () => {
  const run = (name: string, conclusion: string | null, status = "completed") => ({ name, status, conclusion });
  const red = summarizeChecks([run("test", "failure"), run("lint", "success")], []);
  assert.equal(red.state, "failure");
  assert.deepEqual(red.failing.map((f) => f.name), ["test"]);
  assert.match(red.summary, /1 failing: test/);
  assert.equal(summarizeChecks([run("build", null, "in_progress"), run("lint", "success")], []).state, "pending");
  assert.equal(summarizeChecks([run("lint", "success"), run("docs", "skipped"), run("old", "cancelled")], []).state, "success");
  assert.equal(summarizeChecks([], []).state, "none");
  // Commit statuses count too, and a context that reported twice counts once.
  const s = summarizeChecks([], [{ context: "ci/x", state: "pending" }, { context: "ci/x", state: "error", description: "boom" }]);
  assert.equal(s.state, "failure");
  assert.deepEqual(s.failing, [{ name: "ci/x", note: "boom", url: "" }]);
  assert.equal(s.total, 1);
});

test("checks config, and the ci job's place in the queue", () => {
  const c = parseConfig(DEFAULT_TOML).checks;
  assert.deepEqual(c, { watch: true, everyMs: 120e3, fix: true, maxRounds: 2 });
  assert.equal(parseConfig(`[checks]\nfix = false\nevery = "30s"\nmax_rounds = 0`).checks.maxRounds, 0);
  assert.throws(() => parseConfig(`[checks]\nwatch = "yes"`), /checks.watch/);
  // A red PR is worked on before a new build starts.
  assert.ok(PRIORITY.ci < PRIORITY.build && PRIORITY.ci > PRIORITY.restart);
  assert.ok(AGENT_KINDS.includes("ci"));
});

test("one ci job per failing commit, counted per PR", () => {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), "prd-")), "t.db")));
  const key = (sha: string) => `ci:o/r#7:${sha}`;
  assert.ok(store.enqueue({ repo: "o/r", kind: "ci", number: 7, trigger_key: key("aaa") }));
  assert.equal(store.enqueue({ repo: "o/r", kind: "ci", number: 7, trigger_key: key("aaa") }), null);  // same commit: never twice
  assert.ok(store.enqueue({ repo: "o/r", kind: "ci", number: 7, trigger_key: key("bbb") }));           // the fix's own commit went red
  assert.equal(store.countJobs("o/r", "ci", 7), 2);
  // An "ignored" row (the cap was reached) records the decision without counting as a round.
  store.enqueue({ repo: "o/r", kind: "ci", number: 7, trigger_key: key("ccc"), state: "ignored", reason: "cap" });
  assert.equal(store.countJobs("o/r", "ci", 7), 2);
  assert.equal(store.countJobs("o/r", "ci", 8), 0);
});

test("a labelled PR is adopted, not built", () => {
  // The label on an issue and on a PR come from the same list: GitHub's issues
  // endpoint serves both, and only `pull_request` tells them apart.
  assert.ok(isPullRequest({ number: 1, title: "t", body: "", state: "open", html_url: "", labels: [], pull_request: { url: "…" } }));
  assert.ok(!isPullRequest({ number: 1, title: "t", body: "", state: "open", html_url: "", labels: [] }));
  // It drives the check green before the review, so it runs an agent under the
  // budget, and comes before a build: somebody is already waiting on that PR.
  assert.ok(AGENT_KINDS.includes("adopt"));
  assert.ok(PRIORITY.adopt < PRIORITY.build && PRIORITY.adopt > PRIORITY.review);
});

test("what a PR's work is accounted to: its issue, or the PR when it was adopted", () => {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), "prd-")), "t.db")));
  // No stack row: pr-daemon's own branches carry the issue number, anything else can't.
  assert.equal(issueForPr(store, "o/r", "42-dark-mode", 99), 42);
  assert.equal(issueForPr(store, "o/r", "feature/dark-mode", 99), 99);
  assert.equal(issueForPr(store, "o/r", "", 99), 99);
  // The stack row is the authority once the branch has been set up: a human's
  // branch that happens to start with digits is still accounted to its PR.
  store.upsertStack({ repo: "o/r", branch: "42-dark-mode", issue: 42, worktree: "/wt/a" });
  store.upsertStack({ repo: "o/r", branch: "7-not-an-issue", issue: 99, worktree: "/wt/b" });
  assert.equal(issueForPr(store, "o/r", "42-dark-mode", 43), 42);
  assert.equal(issueForPr(store, "o/r", "7-not-an-issue", 99), 99);
});

test("a notice waits for the end of the chain: nothing more coming on the branch", () => {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), "prd-")), "t.db")));
  const build = store.enqueue({ repo: "o/r", kind: "build", number: 9, branch: "9-x", trigger_key: "b" })!;
  const review = store.enqueue({ repo: "o/r", kind: "review", number: 10, branch: "9-x", trigger_key: "r" })!;
  assert.ok(store.pendingOn("o/r", "9-x", build));            // build done, review queued: not yet
  store.update(build, { state: "done" });
  store.update(review, { state: "running" });
  assert.ok(store.pendingOn("o/r", "9-x", build));
  assert.ok(!store.pendingOn("o/r", "9-x", review));          // the review is the last: tell the person
  assert.ok(!store.pendingOn("o/r", "10-y", build));          // other branches don't hold it back
  store.update(build, { state: "paused", resume_after: null });
  assert.ok(!store.pendingOn("o/r", "9-x", review));          // waiting for a person isn't "more coming"
  store.update(build, { resume_after: Date.now() + 1000 });
  assert.ok(store.pendingOn("o/r", "9-x", review));           // a budget pause resumes on its own: it is
  const n = store.notice({ repo: "o/r", number: 10, job_id: review, kind: "ready", level: "ok", title: "t", body: "b", url: "u" });
  assert.equal(store.notices()[0].id, n.id);
});

test("notify_on: checkboxes rewrite one line of the config and keep the rest", () => {
  const text = `# top comment\nport = 7377\nnotify = true            # desktop\n\n[budget]\nwindow = "5h"  # keep me\n`;
  // Missing: goes after notify, before any [table].
  const a = setTopLevel(text, "notify_on", `["ready"]`, "notify", "which notices");
  assert.equal(a, `# top comment\nport = 7377\nnotify = true            # desktop\nnotify_on = ["ready"]  # which notices\n\n[budget]\nwindow = "5h"  # keep me\n`);
  assert.deepEqual(parseConfig(a).notifyOn, ["ready"]);
  // Present: the value changes, its comment stays.
  const b = setTopLevel(a, "notify_on", `["ready", "ci"]`);
  assert.match(b, /^notify_on = \["ready", "ci"\]  # which notices$/m);
  assert.equal(setTopLevel(b, "notify", "false").split("\n")[2], "notify = false            # desktop");
  // A list written over several lines is replaced whole.
  const c = setTopLevel(`notify_on = [\n  "ready",\n  "ci",\n]\nport = 1\n`, "notify_on", "[]");
  assert.equal(c, `notify_on = []\nport = 1\n`);
  // A key of the same name inside a table is not the top-level one.
  assert.equal(setTopLevel(`[x]\nnotify = true\n`, "notify", "false"), `notify = false\n\n[x]\nnotify = true\n`);
  // Unset means all; an unknown kind is a readable error.
  assert.equal(parseConfig("").notifyOn.length, NOTICE_KINDS.length);
  assert.throws(() => parseConfig(`notify_on = ["redy"]`), /notify_on: unknown "redy"/);
});

test("revision commands: /pr-daemon or a devil, as the first word", () => {
  assert.equal(parseCommand("/pr-daemon make it blue"), "make it blue");
  assert.equal(parseCommand("  😈 make it blue\n"), "make it blue");
  assert.equal(parseCommand("😈\uFE0F make it blue"), "make it blue");
  assert.equal(parseCommand("👿 fix the test"), "fix the test");
  assert.equal(parseCommand(":imp: a"), "a");
  assert.equal(parseCommand(":smiling_imp: b"), "b");
  assert.equal(parseCommand(":demon:\nc"), "c");
  assert.equal(parseCommand("/pr-daemon"), "");
  assert.equal(parseCommand("/pr-daemonic x"), null);
  assert.equal(parseCommand(":impish: x"), null);
  assert.equal(parseCommand("looks good 😈"), null);
});

test("on a PR pr-daemon works on, any comment is feedback, except pr-daemon's own", () => {
  assert.equal(commentFeedback("make it blue\n", true), "make it blue");
  assert.equal(commentFeedback("make it blue", false), null);
  assert.equal(commentFeedback("😈 make it blue", false), "make it blue");
  assert.equal(commentFeedback("/pr-daemon steps", true), "steps");
  assert.equal(commentFeedback(withMark("✅ **pr-daemon** pushed the changes"), true), null);
  assert.equal(commentFeedback("   \n", true), null);
});

test("a closed issue or PR takes its notices with it", () => {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), "pr-daemon-")), "t.db")));
  const n = (repo: string, number: number) => store.notice({ repo, number, job_id: null, kind: "ready", level: "ok", title: `#${number}`, body: "", url: "" });
  n("o/r", 5); n("o/r", 6); n("o/r", 7); n("o/other", 5);
  assert.deepEqual(store.clearNotices("o/r", [5, 6, 0]).map((x) => x.number).sort(), [5, 6]);
  assert.deepEqual(store.notices().map((x) => `${x.repo}#${x.number}`).sort(), ["o/other#5", "o/r#7"]);
  assert.deepEqual(store.clearNotices("o/r", []), []);
});

// superslides #178–#180: `up` started its dev server with fd 3 (our stdout)
// still open, `close` never came, and three builds held their slots for hours.
test("run() returns when a background child keeps the output pipe open", async () => {
  const t0 = Date.now();
  const r = await run("bash", ["-c", "sleep 5 >/dev/null 2>&1 3>&1 & exec 3>&1; sleep 5 >&3 & echo url"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "url");
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
});

test("run() timeout resolves even when children hold the pipes", async () => {
  const t0 = Date.now();
  const r = await run("bash", ["-c", "sleep 5 & sleep 5"], { timeoutMs: 200 });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /timed out/);
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
});

test("restart: down, then up, even when down fails", async () => {
  const wt = mkdtempSync(join(tmpdir(), "prd-"));
  const store = new Store(openDb(join(wt, "t.db")));
  const cfg = parseConfig('[[repos]]\nname = "o/r"\n');
  store.upsertStack({ repo: "o/r", branch: "9-x", issue: 9, worktree: wt, url: "http://old" });
  const id = store.enqueue({ repo: "o/r", kind: "restart", number: 9, branch: "9-x", trigger_key: "k" })!;
  const go = (down: string) => restart({ store, cfg: () => cfg, job: store.job(id)!,
    repo: { ...cfg.repos[0], down, up: "echo up >> log; echo http://new" } } as unknown as Ctx);
  await go('echo "down keep=$PR_DAEMON_KEEP_DATA" >> log');
  await go("echo down >> log; exit 1");
  assert.equal(readFileSync(join(wt, "log"), "utf8"), "down keep=1\nup\ndown\nup\n");
  await stack.down('echo "down keep=${PR_DAEMON_KEEP_DATA:-no}" > log', wt);   // what teardown calls: deletes
  assert.equal(readFileSync(join(wt, "log"), "utf8"), "down keep=no\n");
  assert.equal(store.stack("o/r", "9-x")!.url, "http://new");
});

test("run() timeout kills a detached command's whole group", async () => {
  const r = await run("bash", ["-c", "sleep 5 & sleep 5"], { timeoutMs: 200, detached: true });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /timed out/);
});

test("a repo's dev secrets are one file per repo, shared by its branches", () => {
  const home = "/home/u/.pr-daemon";
  assert.equal(secretsFor(`${home}/worktrees/org__repo/42-thing`, home, home), `${home}/secrets/org__repo.env`);
  assert.equal(secretsFor(`${home}/worktrees/org__repo/feat/nested/sub`, home, home), `${home}/secrets/org__repo.env`);
  assert.equal(secretsFor("/tmp/somewhere-else", home, home), "");
  assert.equal(secretsFor(`${home}/worktrees`, home, home), "");
  // In a container the worktrees are on the work disk and the secrets are on
  // the read-only credentials mount, so the two roots are not the same place.
  assert.equal(secretsFor("/work/worktrees/org__repo/42-thing", "/work", "/creds"), "/creds/secrets/org__repo.env");
  assert.equal(secretsFor("/creds/worktrees/org__repo/42-thing", "/work", "/creds"), "");
});

test("a repo's data directory is one per repo, outside every worktree", () => {
  const home = "/home/u/.pr-daemon";
  assert.equal(dataFor(`${home}/worktrees/org__repo/42-thing`, home, `${home}/data`), `${home}/data/org__repo`);
  assert.equal(dataFor(`${home}/worktrees/org__repo/feat/nested`, home, `${home}/data`), `${home}/data/org__repo`);
  assert.equal(dataFor("/tmp/somewhere-else", home, `${home}/data`), "");
  // In a container the data mount is its own root, at the host's path.
  assert.equal(dataFor("/work/worktrees/org__repo/42-thing", "/work", "/Users/u/pr-data"), "/Users/u/pr-data/org__repo");
});

test("a reference repo's clone lands outside the worktree", () => {
  const home = "/home/u/.pr-daemon";
  // The mapping pr-daemon ref uses instead of configuration: worktrees/… → refs/….
  assert.equal(refsFor(`${home}/worktrees/org__repo/42-thing`, home), `${home}/refs/org__repo/42-thing`);
  // An adopted PR's branch was named by somebody else and can have slashes.
  assert.equal(refsFor(`${home}/worktrees/org__repo/feat/nested`, home), `${home}/refs/org__repo/feat/nested`);
  // Anything that isn't one of pr-daemon's worktrees gets nothing.
  assert.equal(refsFor("/tmp/somewhere-else", home), "");
  assert.equal(refsFor(`${home}/worktrees`, home), "");
  assert.equal(refsFor(`${home}/worktrees-elsewhere/x`, home), "");
  // The note an agent is given names the command and that path, never the worktree.
  const note = refsNote(join(HOME, "worktrees", "org__repo", "42-thing"));
  assert.match(note, /pr-daemon ref <owner\/repo>/);
  assert.match(note, new RegExp(`refs/org__repo/42-thing`));
  assert.doesNotMatch(note, /worktrees/);
});

test("buildDiscussion: nothing without a conversation; with one, a section the build prompt carries", () => {
  assert.equal(buildDiscussion(""), "");
  assert.equal(buildDiscussion("  \n"), "");
  const s = buildDiscussion("--- @owner, 2026-11-07\nlet's do the manifest");
  assert.match(s, /^\n# The conversation on the issue\n/);
  assert.match(s, /let's do the manifest\n$/);
  const page = render(readFileSync(new URL("../prompts/build.md", import.meta.url), "utf8"), { ISSUE_BODY: "the body", DISCUSSION: s });
  assert.match(page, /the body\n\n# The conversation on the issue[\s\S]*manifest\n\n# Your environment/);
  assert.match(render(readFileSync(new URL("../prompts/build.md", import.meta.url), "utf8"), { ISSUE_BODY: "the body", DISCUSSION: "" }), /the body\n\n# Your environment/);
});

test("workflows: off unless a repo opts in, and the prompts say which", () => {
  const [off, on] = parseConfig(`[[repos]]\nname = "o/a"\n[[repos]]\nname = "o/b"\nworkflows = true\n`).repos;
  assert.equal(off.workflows, false);
  assert.equal(on.workflows, true);
  assert.throws(() => parseConfig(`[[repos]]\nname = "o/a"\nworkflows = "yes"\n`), /workflows/);
  assert.match(workflowsNote(off), /Don't edit anything under `\.github\/workflows\/`/);
  assert.match(workflowsNote(on), /You may edit `\.github\/workflows\/`[\s\S]*secrets/);
  for (const f of ["build", "revise", "fix", "ci", "merge", "green"]) {
    const text = readFileSync(join(import.meta.dirname, "..", "prompts", `${f}.md`), "utf8");
    assert.match(text, /\{\{WORKFLOWS\}\}/, `${f}.md says what the repo allows`);
    assert.doesNotMatch(text, /can't push workflow files/, `${f}.md doesn't hard-code the old rule`);
  }
});

test("untrustedCommits: every commit's author and committer must be trusted", () => {
  const trusted = ["me", "Friend"];
  const c = (sha: string, author: string | null, committer: string | null, name = "Some One") => ({ sha, author, committer, name });
  assert.deepEqual(untrustedCommits([c("a1", "me", "me"), c("a2", "friend", "web-flow")], trusted), []);
  assert.deepEqual(untrustedCommits([c("b1", "me", "stranger")], trusted), [{ sha: "b1", who: "@stranger" }]);
  assert.deepEqual(untrustedCommits([c("b2", "stranger", "web-flow")], trusted), [{ sha: "b2", who: "@stranger" }]);
  assert.deepEqual(untrustedCommits([c("b3", null, "me", "Ghost Writer")], trusted), [{ sha: "b3", who: '"Ghost Writer" (no GitHub account)' }]);
});

test("GitHub tokens: one file per owner, any case, else gh-token; asOwner carries the owner through awaits", async () => {
  const home = mkdtempSync(join(tmpdir(), "prd-gh-"));
  mkdirSync(join(home, "gh-tokens"));
  writeFileSync(join(home, "gh-tokens", "MetaPages"), "github_pat_org\n");
  // gh has a login of its own, so a call with no token file of its own falls back to it.
  const ghConfig = mkdtempSync(join(tmpdir(), "prd-ghcfg-"));
  writeFileSync(join(ghConfig, "hosts.yml"), "github.com:\n");
  process.env.GH_CONFIG_DIR = ghConfig;
  assert.equal(ghTokenFile("metapages", home), join(home, "gh-tokens", "MetaPages"));
  assert.equal(ghTokenFile("someone", home), join(home, "gh-token"), "no file for that owner: the default");
  assert.equal(ghTokenFile(undefined, home), join(home, "gh-token"), "no owner: the default");
  const seen = await asOwner("metapages/framejs.app", async () => { await sleep(5); return ghTokenFile(undefined, home); });
  assert.equal(seen, join(home, "gh-tokens", "MetaPages"));
  assert.equal(ghTokenFile(undefined, home), join(home, "gh-token"), "and only inside it");
  delete process.env.GH_CONFIG_DIR;
});

test("in a container there is no gh login to fall back on, so the viewer question borrows a token", () => {
  const home = mkdtempSync(join(tmpdir(), "prd-ghc-"));
  mkdirSync(join(home, "gh-tokens"));
  writeFileSync(join(home, "gh-tokens", "metapages"), "github_pat_org\n");
  writeFileSync(join(home, "gh-tokens", "dionjwa"), "github_pat_me\n");
  process.env.GH_CONFIG_DIR = mkdtempSync(join(tmpdir(), "prd-nogh-"));   // no hosts.yml: gh has no login
  // Who pr-daemon acts as is asked with no owner at all. With no gh-token file that
  // question had no answer in a container, which left git without an identity too.
  assert.equal(ghTokenFile(VIEWER, home), join(home, "gh-tokens", "dionjwa"), "any of them: they are the same user");
  assert.equal(ghTokenFile("metapages", home), join(home, "gh-tokens", "metapages"), "an owner with a file still gets its own");
  // Any other call with no owner borrows nothing: another owner's fine-grained
  // token would only fail as a confusing 404.
  assert.equal(ghTokenFile(undefined, home), join(home, "gh-token"));
  assert.equal(ghTokenFile("someone", home), join(home, "gh-token"));
  // And an explicit fallback file always wins over borrowing one.
  writeFileSync(join(home, "gh-token"), "github_pat_default\n");
  assert.equal(ghTokenFile(VIEWER, home), join(home, "gh-token"));
  delete process.env.GH_CONFIG_DIR;
});

test("a review gets the automatic revise round when it blocks or lists follow-ups to just do", () => {
  const review = (followUps: string) => `VERDICT: ok\n\n## Review\n\nNothing blocks the merge.\n\n${followUps}\n## Manual test suggestions\n\n- open it\n`;
  assert.equal(reviewWantsRevise("VERDICT: changes\n\n## Review\n\n- src/a.ts:3 is wrong"), true);
  assert.equal(reviewWantsRevise(review("")), false);
  assert.equal(reviewWantsRevise(review("## Follow-ups\n\n### Just do\n\n- `src/a.ts:1` unused import: remove it\n")), true);
  assert.equal(reviewWantsRevise(review("## Follow-ups\n\n### Just do\n1. fix the typo\n")), true);
  assert.equal(reviewWantsRevise(review("## Follow-ups\n\n### Needs a decision\n\n- rename the route?\n")), false);
  assert.equal(reviewWantsRevise(review("## Follow-ups\n\n### Just do\n\nNothing.\n\n### Needs a decision\n\n- rename the route?\n")), false);
  // the last section of the file
  assert.equal(reviewWantsRevise("VERDICT: ok\n\n### Just do\n- remove the dead branch"), true);
});

test("portClashes: two running stacks on one port are flagged, stopped ones and 443 are not", () => {
  const nhost = (p: number) => JSON.stringify({ auth: `https://local.auth.local.nhost.run:${p}`, graphql: `https://local.graphql.local.nhost.run:${p}` });
  const r = "metapages/superslides.io";
  const m = stack.portClashes([
    { repo: r, branch: "260-a", url: "http://localhost:13791", routes: nhost(11791) },
    { repo: r, branch: "266-b", url: "http://127.0.0.1:13791", routes: nhost(11791) },
    { repo: r, branch: "300-c", url: "http://localhost:13000", routes: nhost(11000) },
    { repo: r, branch: "301-d", url: "http://localhost:13000", routes: null, stopped_at: 1 },
    { repo: "o/x", branch: "1-e", url: "https://x.example", routes: null },
    { repo: "o/x", branch: "2-f", url: "https://y.example", routes: null },
  ]);
  assert.deepEqual(m.get(`${r}|266-b`), [{ branch: "260-a", ports: [13791, 11791] }]);
  assert.deepEqual(m.get(`${r}|260-a`), [{ branch: "266-b", ports: [13791, 11791] }]);
  assert.equal(m.size, 2);
  const msg = stack.clashMessage("266-b", m.get(`${r}|266-b`)!);
  assert.match(msg, /same ports \(13791, 11791\) as 260-a/);
  assert.match(msg, /Tear down on 260-a/);
  assert.match(msg, /lsof -nP -iTCP:13791 -sTCP:LISTEN/);
});

// ---------------------------------------------------------------- in a container
// The container's whole networking problem in three pure functions: inside it,
// "localhost" is not where the preview stacks are.

test("viaHost rewrites only the container's own localhost", () => {
  // The stack's ports are published on the host, so an agent in here needs its address.
  assert.equal(viaHost("http://localhost:5173", "host.docker.internal"), "http://host.docker.internal:5173");
  assert.equal(viaHost("http://127.0.0.1:8080/app", "host.docker.internal"), "http://host.docker.internal:8080/app");
  assert.equal(viaHost("https://127.0.0.1:443", "host.docker.internal"), "https://host.docker.internal");   // a default port is dropped
  // A name is left alone: rewriting it would change the Host the app is routed by.
  assert.equal(viaHost("http://app.localhost:1234", "host.docker.internal"), "http://app.localhost:1234");
  assert.equal(viaHost("https://42-x.example.com", "host.docker.internal"), "https://42-x.example.com");
  // No container, nothing to rewrite.
  assert.equal(viaHost("http://localhost:5173", ""), "http://localhost:5173");
  assert.equal(viaHost("not a url", "host.docker.internal"), "not a url");
  assert.equal(viaHost("", "host.docker.internal"), "");
});

test("the container's /etc/hosts block is rebuilt from the stacks, and leaves the rest alone", () => {
  const cfg = parseConfig(`[preview]\ndomain = "previews.example.com"\n`);
  const stacks = [
    { repo: "org/repo", branch: "42-thing", url: "http://localhost:5173",
      routes: JSON.stringify({ auth: "https://local.auth.local.nhost.run:1337" }), stopped_at: null },
    // Torn down: no route, so no name.
    { repo: "org/repo", branch: "9-old", url: "http://localhost:5174", routes: null, stopped_at: 1 },
  ] as any;
  const names = stackNames(cfg, stacks).filter((n) => !LOOPBACK_NAMES.includes(n) || n === "local.auth.local.nhost.run");
  // "localhost" itself is never redirected: it is where the status page listens.
  assert.ok(!names.includes("localhost"));
  assert.deepEqual(names, ["42-thing--auth.previews.example.com", "42-thing.previews.example.com",
    "local.auth.local.nhost.run", "pr-daemon.previews.example.com"]);
  assert.ok(!names.some((n) => n.startsWith("9-old")));

  const before = "127.0.0.1 localhost\n::1 localhost ip6-localhost\n";
  const after = hostsBlock(before, names, "192.168.65.254");
  assert.match(after, /^127\.0\.0\.1 localhost/);
  assert.match(after, /192\.168\.65\.254 42-thing\.previews\.example\.com/);
  // Rebuilding replaces the block instead of stacking another one on top.
  const again = hostsBlock(after, ["one.example.com"], "192.168.65.254");
  assert.equal((again.match(/pr-daemon previews/g) ?? []).length, 2);   // the begin and end markers, once
  assert.doesNotMatch(again, /42-thing/);
  // Nothing running: the file goes back to how it arrived.
  assert.equal(hostsBlock(again, [], "192.168.65.254").trimEnd(), before.trimEnd());
  // No address found for the host gateway: no block either, rather than a broken one.
  assert.equal(hostsBlock(before, names, ""), before.replace(/\n$/, "\n"));
});

test("Caddy's admin API is reached by container name when pr-daemon shares its network", () => {
  // On a host it is the address Caddy listens on. In a container that address
  // is Caddy's own loopback, not ours (and publishing it to 127.0.0.1 on a
  // Linux host would not be reachable through host-gateway at all).
  const cfg = parseConfig(`[preview]\nadmin = "127.0.0.1:2019"\n`);
  assert.equal(adminAddress(cfg), "127.0.0.1:2019");
});

test("a name UNDER localhost is a host address, and the testing domain depends on it", () => {
  // `[preview] domain = "pr-daemon.localhost"` is the documented way to try
  // previews without a real domain, and `app.localhost` is how some stacks
  // print their own address. Both are the host's, so both belong in the block.
  const cfg = parseConfig(`[preview]\ndomain = "pr-daemon.localhost"\ntls = "internal"\nhttps_port = 8443\n`);
  const stacks = [{ repo: "org/repo", branch: "4-x", url: "http://app.localhost:1234", routes: null, stopped_at: null }] as any;
  assert.deepEqual(stackNames(cfg, stacks).filter((n) => !LOOPBACK_NAMES.includes(n)),
    ["4-x.pr-daemon.localhost", "app.localhost", "pr-daemon.pr-daemon.localhost"]);
});

test("nhost's local names point at the host before any stack has recorded a route", () => {
  // Public DNS sends local.<svc>.local.nhost.run to 127.0.0.1, which in a
  // container is the container. A project's `up` needs them while it starts
  // (superslides.io waits for Hasura, which is never a route), so they are
  // there with no stacks at all.
  const names = stackNames(parseConfig(""), []);
  assert.ok(names.includes("local.hasura.local.nhost.run"));
  assert.ok(names.includes("local.auth.local.nhost.run"));
});

test("with no preview domain, a containerised agent is told both addresses", () => {
  const cfg = parseConfig("");
  const up = { ok: true as const, url: "http://localhost:5173", routes: {}, networks: [] };
  // On a host there is one address and nothing to explain.
  assert.equal(stackWhere(cfg, "4-x", up), "http://localhost:5173");
  // In a container the agent can only reach the first and a person only the
  // second, so the note says which goes in the PR.
  const where = stackWhere(cfg, "4-x", up, "host.docker.internal");
  assert.match(where, /^http:\/\/host\.docker\.internal:5173 — use that address yourself/);
  assert.match(where, /a PERSON opens is http:\/\/localhost:5173/);
  assert.match(where, /never host\.docker\.internal:5173/);
});

test("review steps: the default is the one review, and the shipped config spells out the same", () => {
  assert.deepEqual(parseConfig("").review.steps, DEFAULT_STEPS);
  assert.deepEqual(parseConfig(DEFAULT_TOML).review.steps, DEFAULT_STEPS);
});

test("review steps: parsed in order, per repo overrides, readable errors", () => {
  const cfg = parseConfig(`
[[review.steps]]
name = "simplify"
prompt = "simplify"
mode = "edit"

[[review.steps]]
name = "security"
prompt = "Look for security problems only."
skills = ["security-review"]
model = "claude-opus-5-5"
max_turns = 50

[[repos]]
name = "o/a"

[[repos]]
name = "o/b"
[[repos.steps]]
name = "review"
prompt = "review"
revise = false
`);
  const [simplify, security] = cfg.review.steps;
  assert.equal(simplify.mode, "edit");
  assert.equal(simplify.revise, false);
  assert.deepEqual(security, { name: "security", prompt: "Look for security problems only.", skills: ["security-review"], mode: "comment", revise: true, model: "claude-opus-5-5", maxTurns: 50 });
  assert.equal(stepsFor(cfg, cfg.repos[0]).length, 2);
  assert.deepEqual(stepsFor(cfg, cfg.repos[1]).map((s) => [s.name, s.revise]), [["review", false]]);
  const bad = (t: string, re: RegExp) => assert.throws(() => parseConfig(t), re);
  bad(`[[review.steps]]\nname = "x"\n`, /set prompt/);
  bad(`[[review.steps]]\nname = "x y"\nprompt = "review"\n`, /short word/);
  bad(`[[review.steps]]\nname = "x"\nprompt = "no-such-prompt"\n`, /isn't one of pr-daemon's prompts/);
  bad(`[[review.steps]]\nname = "x"\nprompt = "review"\nmode = "fix"\n`, /mode must be one of/);
  bad(`[[review.steps]]\nname = "x"\nprompt = "simplify"\nmode = "edit"\nrevise = true\n`, /comment steps only/);
  bad(`[[review.steps]]\nname = "x"\nprompt = "review"\n[[review.steps]]\nname = "x"\nprompt = "review"\n`, /two steps are named "x"/);
  bad(`[review]\nsteps = []\n`, /empty/);
  // A prompt file that doesn't exist yet is only an error when files are checked.
  assert.equal(parseConfig(`[[review.steps]]\nname = "x"\nprompt = "mine.md"\n`, false).review.steps[0].prompt, "mine.md");
});

test("review steps: what a prompt names", () => {
  assert.equal(stepPromptKind("review").kind, "builtin");
  assert.equal(stepPromptKind("security.md").kind, "file");
  assert.equal(stepPromptKind("Look for bugs.").kind, "text");
  for (const f of ["step-comment", "step-edit", "simplify"]) {
    const text = readFileSync(join(import.meta.dirname, "..", "prompts", `${f}.md`), "utf8");
    if (f !== "simplify") assert.match(text, /\{\{TASK\}\}/, `${f}.md has a place for the step's own prompt`);
    assert.match(text, /\{\{WORKFLOWS\}\}|review\.md/, `${f}.md says how to deliver`);
  }
});

test("review steps: sections, skills asked for and skills loaded", () => {
  const r = "VERDICT: ok\n\n## Follow-ups\n\n### Just do\n\n- a.ts:1 typo\n\n### Needs a decision\n\n- rename the API?\n\n## Manual test suggestions\n\n- click it";
  assert.equal(section(r, "Just do"), "- a.ts:1 typo");
  assert.equal(section(r, "Needs a decision"), "- rename the API?");
  assert.equal(section("### Needs a decision\n\nnothing here\n", "Needs a decision"), "");
  assert.equal(skillsNote([]), "");
  assert.match(skillsNote(["simplify", "code-review"]), /Skill tool[\s\S]*`simplify`, `code-review`/);
  const log = [
    JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "pstack:simplify" } }] } }),
    JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "echo Skill" } }] } }),
    "not json",
  ].join("\n");
  assert.deepEqual(skillsUsed(log), ["pstack:simplify"]);
  assert.deepEqual(missingSkills(["simplify", "code-review"], skillsUsed(log)), ["code-review"]);
  assert.deepEqual(missingSkills(["pstack:simplify"], ["simplify"]), []);
});

test("plugins: config, and the plan only adds what's missing", () => {
  const a = parseConfig(`[agent]\nmarketplaces = ["anthropics/claude-plugins-official"]\nplugins = ["code-review@claude-plugins-official", "pstack"]\n`).agent;
  assert.deepEqual(a.plugins, ["code-review@claude-plugins-official", "pstack"]);
  assert.deepEqual(parseConfig("").agent.plugins, []);
  assert.throws(() => parseConfig(`[agent]\nplugins = ["not a plugin"]\n`), /name@marketplace/);
  const have = {
    marketplaces: [{ name: "cursor-plugins", repo: "cursor/plugins" }, { name: "local", path: "/x/market/" }, { name: "web", url: "https://github.com/o/m.git" }],
    plugins: [{ id: "pstack@cursor-plugins", enabled: true }, { id: "off@cursor-plugins", enabled: false }],
  };
  assert.equal(hasMarketplace(have.marketplaces, "Cursor/Plugins"), true);
  assert.equal(hasMarketplace(have.marketplaces, "cursor-plugins"), true);
  assert.equal(hasMarketplace(have.marketplaces, "/x/market"), true);
  assert.equal(hasMarketplace(have.marketplaces, "o/m"), true);
  assert.equal(hasMarketplace(have.marketplaces, "anthropics/claude-plugins-official"), false);
  assert.equal(findPlugin(have.plugins, "pstack")?.id, "pstack@cursor-plugins");
  assert.equal(findPlugin(have.plugins, "pstack@other"), undefined);
  assert.deepEqual(pluginPlan({ marketplaces: ["cursor/plugins", "anthropics/claude-plugins-official"], plugins: ["pstack", "off", "code-review@claude-plugins-official"] }, have), {
    addMarketplaces: ["anthropics/claude-plugins-official"], install: ["code-review@claude-plugins-official"], enable: ["off@cursor-plugins"],
  });
  assert.equal(pluginHelp([{ what: "marketplace a/b", error: "" }, { what: "plugin x@y", error: "" }], true),
    "just container-shell\nclaude plugin marketplace add a/b\nclaude plugin install x@y");
});

import { checkFor, ciOnlyNote, modeLabel, parseTriage, swapHelp } from "./pipeline.ts";
import { modeFromLabels } from "./gh.ts";

test("stack mode: labels, config, triage answer, what agents and people are told", () => {
  assert.equal(modeFromLabels([{ name: "agent" }, { name: "agent:ci-only" }], "agent"), "ci");
  assert.equal(modeFromLabels(["agent:stack"], "agent"), "stack");
  assert.equal(modeFromLabels(["agent:stack", "agent:ci-only"], "agent"), "stack", "both: the one that can do everything");
  assert.equal(modeFromLabels(["agent", "agent:in-review"], "agent"), null);
  assert.equal(modeFromLabels(["bot:ci-only"], "agent"), null, "another trigger label's mode isn't ours");
  assert.equal(modeLabel("agent", "ci"), "agent:ci-only");

  const d = parseConfig("");
  assert.equal(d.stacks.mode, "auto");
  assert.equal(d.stacks.triageModel, "");
  const c = parseConfig(`[stacks]\nmode = "stack"\n[[repos]]\nname = "o/a"\nstack_mode = "ci-only"\nci_check = "just unit"\n[[repos]]\nname = "o/b"\n`);
  assert.equal(c.stacks.mode, "stack");
  assert.equal(c.repos[0].stackMode, "ci-only");
  assert.equal(c.repos[1].stackMode, undefined, "unset: stacks.mode applies");
  assert.equal(checkFor(c.repos[0], true), "just unit");
  assert.equal(checkFor(c.repos[0], false), "just pr-daemon-check");
  assert.equal(checkFor(c.repos[1], true), "", "no ci_check: CI is the only test");
  assert.throws(() => parseConfig(`[stacks]\nmode = "never"\n`), /stacks.mode must be one of: auto, stack, ci-only/);

  assert.deepEqual(parseTriage("I looked.\n\nSTACK: no\nREASON: docs only."), { stack: false, reason: "docs only." });
  assert.deepEqual(parseTriage("**STACK: YES**\n**REASON:** a UI change**"), { stack: true, reason: "a UI change" });
  assert.equal(parseTriage("STACK: no\nthen changed my mind\nSTACK: yes\nREASON: e2e")?.stack, true, "the last answer counts");
  assert.equal(parseTriage("no idea"), null);

  const note = ciOnlyNote(c.repos[0], "agent");
  assert.match(note, /CI ONLY/);
  assert.match(note, /don't run `just pr-daemon-up`/);
  assert.match(note, /`just unit` is the check here/);
  assert.match(note, /agent:stack/);
  const help = swapHelp("o/a", 7, "agent", "ci", true);
  assert.match(help, /remove `agent:ci-only` and add `agent:stack`/);
  assert.match(help, /gh pr edit 7 -R o\/a --remove-label 'agent:ci-only' --add-label 'agent:stack'/);
  assert.match(swapHelp("o/a", 7, "agent", "stack", false), /gh issue edit 7/);

  assert.equal(stack.stackState({ healthy: -1, public_ok: -1, stopped_at: null, mode: "ci" }), "ci-only");
  assert.equal(stack.stackState({ healthy: 1, public_ok: -1, stopped_at: null, mode: "stack" }), "up");
});

import { teardown } from "./pipeline.ts";

test("stack mode switch: to CI only stops the stack and keeps the row; Restart refuses a CI-only row; to a stack brings it up", async () => {
  const wt = mkdtempSync(join(tmpdir(), "prd-"));
  const store = new Store(openDb(join(wt, "t.db")));
  const cfg = parseConfig('[[repos]]\nname = "o/r"\n');
  const repo = { ...cfg.repos[0], down: "echo down >> log", up: "echo up >> log; echo http://new" };
  store.upsertStack({ repo: "o/r", branch: "9-x", issue: 9, worktree: wt, url: "http://old", healthy: 1 });
  const ctx = (kind: "teardown" | "restart", payload: object, key: string) => ({ store, cfg: () => cfg, repo,
    job: store.job(store.enqueue({ repo: "o/r", kind, number: 9, branch: "9-x", trigger_key: key, payload })!)! } as unknown as Ctx);

  await teardown(ctx("teardown", { toCi: true }, "a"));
  let s = store.stack("o/r", "9-x")!;
  assert.equal(s.mode, "ci");
  assert.equal(s.url, "", "no address: Caddy drops its route");
  assert.equal(s.stopped_at, null, "still live: CI, merges and reviews go on");
  assert.equal(stack.stackState(s), "ci-only");
  assert.equal(readFileSync(join(wt, "log"), "utf8"), "down\n");

  await assert.rejects(restart(ctx("restart", {}, "b")), /CI only, so there is no stack to restart/);
  assert.equal(readFileSync(join(wt, "log"), "utf8"), "down\n", "nothing ran");

  await restart(ctx("restart", { toStack: true }, "c"));
  s = store.stack("o/r", "9-x")!;
  assert.equal(s.mode, "stack");
  assert.equal(s.url, "http://new");
  assert.equal(readFileSync(join(wt, "log"), "utf8"), "down\nup\n", "up only: there was nothing to take down");
});

test("withSteps: step() names the step and sh() reports each output line", async () => {
  const seen: string[] = [];
  await withSteps({ step: (l) => seen.push(`step ${l}`), output: (l) => seen.push(`out ${l}`) }, async () => {
    step("up");
    await sh("printf 'a\\nb\\n'; echo c >&2", ".");
  });
  assert.deepEqual(seen.slice(0, 1), ["step up"]);
  assert.deepEqual(seen.slice(1).sort(), ["out a", "out b", "out c"]);
  step("outside a job does nothing");
});
