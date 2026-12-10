// One shell session: a PTY (pty_helper.py) plus a headless xterm that mirrors
// its output, so a returning browser gets the screen and scrollback as they are
// (vim included), not a replay. It lives as long as the shell or this process.
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "./ws.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless") as typeof import("@xterm/headless");
const { SerializeAddon } = require("@xterm/addon-serialize") as typeof import("@xterm/addon-serialize");

const SCROLLBACK = 10_000;

export interface SessionInfo { id: string; title: string; started: number; viewers: number; cols: number; rows: number; pid: number | undefined }

export class Session {
  readonly id: string;
  readonly started = Date.now();
  title = "";
  private child: ChildProcess;
  private term: InstanceType<typeof Terminal>;
  private ser: InstanceType<typeof SerializeAddon>;
  private decoder = new StringDecoder("utf8");
  /** Attached browsers. A queue while one waits for its snapshot, so nothing is lost or doubled. */
  private clients = new Map<WebSocket, string[] | null>();
  private onEnd: () => void;
  private ended = false;

  /** `argv`: the command to run in the terminal (ssh to the host). */
  constructor(id: string, argv: string[], cols: number, rows: number, env: NodeJS.ProcessEnv, onEnd: () => void) {
    this.id = id;
    this.onEnd = onEnd;
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.ser = new SerializeAddon();
    this.term.loadAddon(this.ser);
    this.term.onTitleChange((t) => { this.title = t; });
    const full: NodeJS.ProcessEnv = { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", PR_DAEMON_TERMINAL: id };
    this.child = spawn("python3", ["-I", join(HERE, "pty_helper.py"), String(rows), String(cols), ...argv], {
      cwd: full.HOME || "/",
      env: full,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    this.child.stdout!.on("data", (d: Buffer) => this.output(this.decoder.write(d)));
    this.child.stderr!.on("data", (d: Buffer) => this.output(d.toString("utf8").replace(/\r?\n/g, "\r\n")));
    this.child.stdin!.on("error", () => {});
    (this.child.stdio[3] as Writable).on("error", () => {});
    this.child.on("error", (e) => { this.output(`\r\n[terminal: ${e.message}]\r\n`); this.end(127); });
    this.child.on("close", (code) => this.end(code ?? 0));
  }

  info(): SessionInfo {
    return { id: this.id, title: this.title, started: this.started, viewers: this.clients.size, cols: this.term.cols, rows: this.term.rows, pid: this.child.pid };
  }

  private output(s: string): void {
    if (!s) return;
    this.term.write(s);
    for (const [ws, queue] of this.clients) queue ? queue.push(s) : ws.send("o" + s);
  }

  private end(code: number): void {
    if (this.ended) return;
    this.ended = true;
    const rest = this.decoder.end();
    if (rest) this.output(rest);
    for (const ws of this.clients.keys()) ws.send("x" + code);
    this.clients.clear();
    this.term.dispose();
    this.onEnd();
  }

  attach(ws: WebSocket, cols: number, rows: number): void {
    this.resize(cols, rows);
    this.clients.set(ws, []);
    // The headless terminal parses in order: this callback runs once it has
    // everything written before it, and anything newer is in the queue.
    this.term.write("", () => {
      const queue = this.clients.get(ws);
      if (!queue) return;
      ws.send("s" + this.ser.serialize({ scrollback: SCROLLBACK }));
      for (const s of queue) ws.send("o" + s);
      this.clients.set(ws, null);
    });
    ws.onMessage = (text) => this.message(text);
    ws.onClose = () => this.clients.delete(ws);
  }

  /** Disconnect every browser (after a logout); the shell keeps running. */
  detachAll(): void {
    for (const ws of [...this.clients.keys()]) ws.close(4401);
  }

  private message(text: string): void {
    let m: { t?: string; d?: string; cols?: number; rows?: number };
    try { m = JSON.parse(text); } catch { return; }
    if (m.t === "in" && typeof m.d === "string") this.child.stdin!.write(Buffer.from(m.d, "utf8"));
    else if (m.t === "bin" && typeof m.d === "string") this.child.stdin!.write(Buffer.from(m.d, "latin1"));
    else if (m.t === "resize") this.resize(Number(m.cols), Number(m.rows));
  }

  /** The last browser to attach or resize sets the size. */
  private resize(cols: number, rows: number): void {
    if (!(cols > 1 && rows > 1 && cols < 1000 && rows < 500)) return;
    if (cols === this.term.cols && rows === this.term.rows) return;
    this.term.resize(cols, rows);
    (this.child.stdio[3] as Writable).write(`${rows} ${cols}\n`);
  }

  /** Hang up: the helper sees its stdin close and ends the shell. */
  kill(): void {
    this.child.stdin!.end();
  }
}
