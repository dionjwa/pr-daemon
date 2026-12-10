// The web terminal: ssh sessions to the host at /terminal (never a shell in here). A separate app that
// shares the status page's HTTP server; web.ts routes /terminal to it and
// nothing here knows about the daemon.
//
//   /terminal            the list of sessions, New terminal, and the login
//   /terminal/<id>       one session in its own window (made on first connect)
//   /terminal/ws/<id>    its WebSocket
//   /terminal/api/...    state, login, logout, end a session
//   /terminal/assets/... xterm.js and its addons, from node_modules
//
// Each session lives in this process, not in the browser: closing the window
// leaves its shell running. A session ends with its shell, End, or this process.
//
// Three locks: the status page's own (localhost, or Caddy's login), this
// app's password (auth.ts), and the Origin check on the WebSocket, because
// any web page can open one to localhost.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { TerminalAuth } from "./auth.ts";
import { Session } from "./session.ts";
import { accept, refuse } from "./ws.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export interface TerminalOptions {
  /** Is a browser page at this Origin allowed a shell? */
  allowOrigin: (origin: string) => boolean;
  /** Is this Host header ours (DNS rebinding)? */
  allowHost: (host: string) => boolean;
  /** The shell's environment. */
  env: () => NodeJS.ProcessEnv;
  log: (msg: string, level?: "info" | "warn") => void;
  /**
   * `user@host` every terminal is an ssh session to (in a container:
   * `<you>@host.docker.internal`). "": the terminal is off. There is never a
   * shell in here: the owner wants the host, not the container. No key is
   * given: ssh asks for the password in the terminal, so nothing stored in
   * here (where the agents run too) opens the host.
   */
  ssh: string;
  /** Where ssh keeps the host's key between restarts. */
  knownHosts: string;
}

/** The command a new session runs. */
function command(opts: TerminalOptions): string[] {
  return [
    "ssh", "-tt",
    "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4",
    // The host's key is trusted on first use and checked after that.
    "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${opts.knownHosts}`,
    // No keys from in here, and no connection sharing: a shared control
    // socket would let anything in here run commands on the host unasked.
    "-o", "PubkeyAuthentication=no", "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "--", opts.ssh,
  ];
}

/** Browser files, served from node_modules so the page works offline. */
const ASSETS: Record<string, [string, string]> = {
  "xterm.js": ["@xterm/xterm/lib/xterm.js", "text/javascript"],
  "xterm.css": ["@xterm/xterm/css/xterm.css", "text/css"],
  "addon-fit.js": ["@xterm/addon-fit/lib/addon-fit.js", "text/javascript"],
  "addon-web-links.js": ["@xterm/addon-web-links/lib/addon-web-links.js", "text/javascript"],
  "addon-webgl.js": ["@xterm/addon-webgl/lib/addon-webgl.js", "text/javascript"],
};

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_SESSIONS = 16;

function json(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function html(res: ServerResponse, file: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" });
  res.end(readFileSync(join(HERE, file), "utf8"));
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const chunk of req) { s += chunk; if (s.length > 1e4) throw new Error("body too large"); }
  return s ? JSON.parse(s) : {};
}

export function createTerminal(opts: TerminalOptions) {
  const auth = new TerminalAuth();
  const sessions = new Map<string, Session>();
  const off = auth.off || (opts.ssh ? "" : "the terminal is off: set PR_DAEMON_TERMINAL_SSH (e.g. you@host.docker.internal in docker/.env) to the account it logs in to");
  if (off) opts.log(off);
  process.on("exit", () => { for (const s of sessions.values()) s.kill(); });

  /** Behind Caddy the browser is on https, and the cookie should say Secure. */
  const secure = (req: IncomingMessage) => req.headers["x-forwarded-proto"] === "https";

  /** Answer a /terminal request. False: not ours, let web.ts 404 it. */
  async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const m = req.method ?? "GET";
    const parts = pathname.split("/").filter(Boolean).slice(1); // after "terminal"

    if (m === "GET" && parts.length === 0) { html(res, "index.html"); return true; }
    if (m === "GET" && parts.length === 1 && ID.test(parts[0])) { html(res, "terminal.html"); return true; }
    if (m === "GET" && parts[0] === "assets" && parts.length === 2 && ASSETS[parts[1]]) {
      const [file, type] = ASSETS[parts[1]];
      res.writeHead(200, { "content-type": `${type}; charset=utf-8`, "cache-control": "max-age=3600", "x-content-type-options": "nosniff" });
      res.end(readFileSync(require.resolve(file)));
      return true;
    }
    if (parts[0] !== "api") return false;
    const api = parts.slice(1).join("/");

    if (m === "GET" && api === "state") {
      const authed = auth.check(req.headers.cookie);
      json(res, 200, {
        off, authed, host: opts.ssh,
        sessions: authed ? [...sessions.values()].map((s) => s.info()).sort((a, b) => a.started - b.started) : [],
      });
      return true;
    }
    if (m === "POST" && api === "login") {
      if (off) { json(res, 503, { error: off }); return true; }
      const r = await auth.login(String((await body(req)).password ?? ""));
      if (typeof r === "object") { json(res, 200, { ok: true }, { "set-cookie": auth.setCookie(r.cookie, secure(req)) }); return true; }
      if (r === "wrong") {
        opts.log("terminal: a wrong password", "warn");
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      if (r === "locked") opts.log("terminal: too many wrong passwords; logins refused for up to 15 minutes", "warn");
      json(res, r === "locked" ? 429 : r === "off" ? 503 : 401, {
        error: r === "locked" ? "Too many wrong passwords. Try again in 15 minutes." : r === "off" ? auth.off : "Wrong password.",
      });
      return true;
    }
    // Everything below needs a login.
    if (!auth.check(req.headers.cookie)) { json(res, 401, { error: "not logged in" }); return true; }
    if (m === "POST" && api === "logout") {
      auth.logout();
      for (const s of sessions.values()) s.detachAll();
      json(res, 200, { ok: true }, { "set-cookie": auth.setCookie("", secure(req)) });
      return true;
    }
    const end = /^sessions\/([^/]+)\/end$/.exec(api);
    if (m === "POST" && end) {
      sessions.get(end[1])?.kill();
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  /** The WebSocket upgrade for /terminal/ws/<id>. */
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const ws = /^\/terminal\/ws\/([^/]+)$/.exec(url.pathname);
    if (!ws || !ID.test(ws[1])) return refuse(socket, 404, "Not Found");
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!opts.allowHost(host)) return refuse(socket, 403, "Forbidden");
    const origin = req.headers.origin ?? "";
    if (!opts.allowOrigin(origin)) {
      opts.log(`terminal: refused a connection from origin ${JSON.stringify(origin)}`, "warn");
      return refuse(socket, 403, "Forbidden");
    }
    if (off || !auth.check(req.headers.cookie)) return refuse(socket, 401, "Unauthorized");
    const id = ws[1];
    let s = sessions.get(id);
    if (!s && sessions.size >= MAX_SESSIONS) return refuse(socket, 429, `At most ${MAX_SESSIONS} terminals`);
    const conn = accept(req, socket, head);
    if (!conn) return;
    const cols = Number(url.searchParams.get("cols")) || 80, rows = Number(url.searchParams.get("rows")) || 24;
    if (!s) {
      try {
        const made: Session = new Session(id, command(opts), cols, rows, opts.env(), () => { if (sessions.get(id) === made) sessions.delete(id); opts.log(`terminal ${id}: ended`); });
        s = made;
        sessions.set(id, s);
        opts.log(`terminal ${id}: started ssh ${opts.ssh} (pid ${s.info().pid})`);
      } catch (e) { conn.send(`o[terminal: ${(e as Error).message}]\r\n`); conn.close(1011); return; }
    }
    s.attach(conn, cols, rows);
  }

  return { handle, upgrade };
}
