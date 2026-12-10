// A minimal WebSocket server side (RFC 6455): the handshake, framing, ping and
// close. Enough for one terminal; no extensions, no subprotocols.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 4 << 20;
/** A client that reads slower than this much queued output is dropped; it reconnects and gets a snapshot. */
const MAX_QUEUED = 8 << 20;

export class WebSocket {
  onMessage: (text: string) => void = () => {};
  onClose: () => void = () => {};
  private buf: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private closed = false;
  private alive = true;
  private timer: NodeJS.Timeout;
  private socket: Duplex;

  constructor(socket: Duplex, head: Buffer) {
    this.socket = socket;
    (socket as Duplex & { setNoDelay?: (b: boolean) => void }).setNoDelay?.(true);
    socket.on("data", (d: Buffer) => this.read(d));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
    // A ping every 25s keeps proxies (Caddy) from idling the connection out,
    // and finds a client that vanished without a close.
    this.timer = setInterval(() => {
      if (!this.alive) return this.destroy();
      this.alive = false;
      this.frame(0x9, Buffer.alloc(0));
    }, 25_000);
    if (head.length) this.read(head);
  }

  send(text: string): void {
    if (this.closed) return;
    if (this.socket.writableLength > MAX_QUEUED) return this.destroy();
    this.frame(0x1, Buffer.from(text, "utf8"));
  }

  close(code = 1000): void {
    if (this.closed) return;
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code);
    this.frame(0x8, b);
    this.socket.end();
    this.finish();
  }

  private destroy(): void {
    this.socket.destroy();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.onClose();
  }

  private frame(op: number, data: Buffer): void {
    const n = data.length;
    const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = n;
    else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    this.socket.write(Buffer.concat([head, data]));
  }

  private read(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, at = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); at = 10; }
      // Clients must mask (RFC 6455 5.1); an oversized message is refused.
      if (!masked || len > MAX_MESSAGE) return this.close(1002);
      if (b.length < at + 4 + len) return;
      const mask = b.subarray(at, at + 4);
      const data = Buffer.from(b.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(at + 4 + len);
      this.alive = true;
      if (op === 0x8) return this.close();
      if (op === 0x9) { this.frame(0xa, data); continue; }
      if (op === 0xa) continue;
      if (op === 0x1 || op === 0x2 || op === 0x0) {
        this.parts.push(data);
        if (this.parts.reduce((s, p) => s + p.length, 0) > MAX_MESSAGE) return this.close(1009);
        if (fin) { const msg = Buffer.concat(this.parts).toString("utf8"); this.parts = []; this.onMessage(msg); }
      }
    }
  }
}

/** Complete the upgrade handshake, or answer 400 and return null. */
export function accept(req: IncomingMessage, socket: Duplex, head: Buffer): WebSocket | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return null;
  }
  const acceptKey = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
  return new WebSocket(socket, head);
}

/** Refuse an upgrade with a plain HTTP status. */
export function refuse(socket: Duplex, code: number, why: string): void {
  socket.end(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why)}\r\n\r\n${why}`);
}
