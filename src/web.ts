// The status page + a tiny JSON API, bound to localhost only.
// Writes need an `X-PR-Daemon: 1` header: browsers won't send a custom header
// cross-site without a CORS preflight (which we never grant), so other web
// pages can't drive this one. The Host check blocks DNS-rebinding.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TOML } from "./config.ts";
import type { Daemon } from "./daemon.ts";
import { pageUrl } from "./proxy.ts";
import { createTerminal } from "./terminal/server.ts";
import { cleanEnv, inContainer, WORK_HOME } from "./util.ts";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, "ui.html");
/** The state machines, as mermaid diagrams: how a label becomes a PR and what watches it afterwards. */
const DOCS = join(HERE, "docs.html");

function send(res: ServerResponse, code: number, body: unknown, type = "application/json"): void {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(type === "application/json" ? JSON.stringify(body) : String(body));
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const chunk of req) { s += chunk; if (s.length > 1e6) throw new Error("body too large"); }
  return s ? JSON.parse(s) : {};
}

export function serve(d: Daemon): void {
  // Shells in the browser: a separate app (src/terminal/) with its own
  // password. A browser lets any site open a WebSocket to localhost without a
  // preflight, so its Origin must be one of our own pages: this port on
  // loopback, or the public status page behind Caddy's login.
  const terminal = createTerminal({
    allowHost: (host) => LOCAL_HOSTS.includes(host),
    allowOrigin: (origin) => {
      try {
        const o = new URL(origin);
        const page = pageUrl(d.cfg);
        return LOCAL_HOSTS.includes(o.hostname) || (page !== "" && o.origin === new URL(page).origin);
      } catch { return false; }
    },
    env: () => cleanEnv(),
    log: (msg, level) => d.store.event(msg, null, level ?? "info"),
    // e.g. you@host.docker.internal: terminals on the host, not in here.
    ssh: process.env.PR_DAEMON_TERMINAL_SSH?.trim() ?? "",
    knownHosts: join(WORK_HOME, "terminal-known_hosts"),
  });
  const server = createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (!LOCAL_HOSTS.includes(host)) return send(res, 403, { error: "localhost only" });
      const url = new URL(req.url ?? "/", "http://localhost");
      const m = req.method ?? "GET";
      if (m !== "GET" && req.headers["x-pr-daemon"] !== "1") return send(res, 403, { error: "missing X-PR-Daemon header" });

      if (m === "GET" && url.pathname === "/") return send(res, 200, readFileSync(PAGE, "utf8"), "text/html; charset=utf-8");
      // Plain text so `curl http://localhost:<port>/setup` hands an agent the
      // whole contract, and a browser shows it ready to copy.
      if (m === "GET" && url.pathname === "/setup") return send(res, 200, d.setupDoc(), "text/plain; charset=utf-8");
      // How it works, as state machines. A page, not plain text: the diagrams
      // are the point, and they need a browser to draw them.
      if (m === "GET" && (url.pathname === "/docs" || url.pathname === "/docs/")) return send(res, 200, readFileSync(DOCS, "utf8"), "text/html; charset=utf-8");
      if (m === "GET" && url.pathname === "/api/status") return send(res, 200, d.status());
      if (m === "GET" && url.pathname === "/api/config") return send(res, 200, { text: d.configText() });
      // The documented template: every setting with its default and what it
      // does. The page shows it beside your config, read-only.
      if (m === "GET" && url.pathname === "/api/config/default") return send(res, 200, { text: DEFAULT_TOML });
      if (m === "PUT" && url.pathname === "/api/config") {
        const { text } = await body(req);
        try { d.saveConfig(String(text ?? "")); return send(res, 200, { ok: true }); }
        catch (e) { return send(res, 400, { error: (e as Error).message }); }
      }
      if (m === "POST" && url.pathname === "/api/pause") { d.setPaused(Boolean((await body(req)).paused)); return send(res, 200, { ok: true }); }
      if (m === "POST" && url.pathname === "/api/shutdown") { d.requestShutdown(); return send(res, 200, { ok: true }); }
      if (m === "POST" && url.pathname === "/api/poll") { void d.poll(); return send(res, 200, { ok: true }); }
      if (m === "PUT" && url.pathname === "/api/config/notify") {
        const { kind, on } = await body(req);
        try { return send(res, 200, { text: d.setNotify({ kind: kind === undefined ? undefined : String(kind), on: Boolean(on) }) }); }
        catch (e) { return send(res, 400, { error: (e as Error).message }); }
      }
      if (m === "POST" && url.pathname === "/api/notify/test") { d.testNotice(); return send(res, 200, { ok: true }); }

      const tx = /^\/api\/jobs\/(\d+)\/transcript$/.exec(url.pathname);
      if (m === "GET" && tx) return send(res, 200, d.transcript(Number(tx[1]), Number(url.searchParams.get("from") ?? 0)));

      // Chat with the agent from the page (chat.ts): a new issue, a message, Build it, and the conversation.
      if (m === "GET" && url.pathname === "/api/threads") return send(res, 200, { threads: d.threads() });
      if (m === "GET" && url.pathname === "/api/thread") return send(res, 200, d.thread(String(url.searchParams.get("repo")), Number(url.searchParams.get("n"))));
      const chat = /^\/api\/thread\/(new|message|build|withdraw)$/.exec(url.pathname);
      if (m === "POST" && chat) {
        const b = await body(req);
        try {
          if (chat[1] === "new") return send(res, 200, await d.newIssue({ repo: String(b.repo ?? ""), title: String(b.title ?? ""), body: String(b.body ?? ""), build: !!b.build }));
          if (chat[1] === "withdraw") return send(res, 200, d.withdraw(String(b.repo), Number(b.n), b.job ? Number(b.job) : undefined));
          if (chat[1] === "message") {
            if (!String(b.text ?? "").trim()) throw new Error("the message is empty");
            await d.sendMessage(String(b.repo), Number(b.n), String(b.text));
          } else await d.buildIssue(String(b.repo), Number(b.n));
          return send(res, 200, { ok: true });
        } catch (e) { return send(res, 400, { error: (e as Error).message }); }
      }

      const job = /^\/api\/jobs\/(\d+)\/(cancel|resume|retry)$/.exec(url.pathname);
      if (m === "POST" && job) { d[job[2] as "cancel" | "resume" | "retry"](Number(job[1])); return send(res, 200, { ok: true }); }

      const st = /^\/api\/stacks\/(teardown|restart|pull)$/.exec(url.pathname);
      if (m === "POST" && st) {
        const { repo, branch } = await body(req);
        if (st[1] === "teardown") d.teardownStack(String(repo), String(branch));
        else if (st[1] === "pull") d.pullStack(String(repo), String(branch));
        else d.restartStack(String(repo), String(branch));
        return send(res, 200, { ok: true });
      }
      // A shell on this machine, in the browser: a separate app (src/terminal/).
      if ((url.pathname === "/terminal" || url.pathname.startsWith("/terminal/")) && await terminal.handle(req, res, url.pathname)) return;
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, 500, { error: (e as Error).message });
    }
  });
  server.on("upgrade", terminal.upgrade);
  // Loopback unless PR_DAEMON_BIND says otherwise. docker/compose.yaml sets
  // 0.0.0.0, because in a container loopback is the container's own, which
  // Docker's published port can't reach (it dials the container's address);
  // there the port is published to the host's 127.0.0.1 only. It is an explicit
  // setting and not "any container", because a devcontainer or
  // `network_mode: host` has no such publishing, and the Host check alone is
  // a header any client can send.
  const bind = process.env.PR_DAEMON_BIND?.trim() || "127.0.0.1";
  server.listen(d.cfg.port, bind, () => d.store.event(`status page: http://localhost:${d.cfg.port}${bind === "127.0.0.1" ? "" : ` (listening on ${bind})`}`));
  if (inContainer() && bind === "127.0.0.1") d.store.event("the status page listens on this container's own loopback, which a published port can't reach: set PR_DAEMON_BIND=0.0.0.0 (docker/compose.yaml does) and publish the port to 127.0.0.1 only", null, "warn");
}
