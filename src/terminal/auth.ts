// The terminal's own password, on top of the status page's protection
// (localhost, or Caddy's login). Only its scrypt HASH is given to pr-daemon
// (PR_DAEMON_TERMINAL_PASSWORD_HASH, made by `just terminal-password`), so
// whoever reads this process's environment gets a value that is slow to crack,
// not the password. It is still removed from the environment when this module
// loads, so no shell, agent or stack inherits it. No hash: the terminal is off.
//
// A login gives the browser a cookie: an expiry signed with a key made fresh
// at each start. So a restart (which ends the shells anyway) logs everyone
// out, and Log out rotates the key, which logs out every browser.
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const HASH_ENV = "PR_DAEMON_TERMINAL_PASSWORD_HASH";
/** The old plain-text setting: refused, so a password never sits in the environment. */
const PLAIN_ENV = "PR_DAEMON_TERMINAL_PASSWORD";
export const MIN_LENGTH = 12;
const COOKIE = "pr_daemon_terminal";
const MAX_AGE_S = 7 * 24 * 3600;
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;

// Taken out of the environment when this module loads (web.ts imports it, so
// before pr-daemon starts any child).
const HASH = process.env[HASH_ENV];
const PLAIN = Boolean(process.env[PLAIN_ENV]);
delete process.env[HASH_ENV];
delete process.env[PLAIN_ENV];

// scrypt with N=2^15, r=8, p=1: about 32 MB and 0.1 s per try, so an offline
// guess costs the same. Written as scrypt:<N>:<r>:<p>:<salt>:<key>, base64url,
// with no "$" (compose would read it as a variable in docker/.env).
const PARAMS = { N: 1 << 15, r: 8, p: 1 };
const KEYLEN = 32;

function derive(password: string, salt: Buffer, o: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((ok, fail) =>
    scrypt(password, salt, KEYLEN, { ...o, maxmem: 256 * o.N * o.r }, (e, k) => (e ? fail(e) : ok(k))));
}

/** The value for PR_DAEMON_TERMINAL_PASSWORD_HASH. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_LENGTH) throw new Error(`the password must be at least ${MIN_LENGTH} characters`);
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS);
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64url"), key.toString("base64url")].join(":");
}

interface Hash { N: number; r: number; p: number; salt: Buffer; key: Buffer }

function parseHash(s: string): Hash | null {
  const m = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(s.trim());
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Bounds, so a bad value can't make each login take a minute or a gigabyte.
  if (N < 1 << 14 || N > 1 << 20 || (N & (N - 1)) || r < 1 || r > 16 || p < 1 || p > 4) return null;
  const key = Buffer.from(m[5], "base64url");
  return key.length === KEYLEN ? { N, r, p, salt: Buffer.from(m[4], "base64url"), key } : null;
}

export class TerminalAuth {
  /** Why the terminal is off, or "" when it is on. */
  readonly off: string;
  private hash: Hash | null;
  private key = randomBytes(32);
  private failures: number[] = [];

  constructor(hash = HASH ?? "", plain = PLAIN) {
    this.hash = hash ? parseHash(hash) : null;
    this.off = this.hash ? ""
      : hash ? `the terminal is off: ${HASH_ENV} is not a hash from \`just terminal-password\``
      : plain ? `the terminal is off: ${PLAIN_ENV} is no longer read (a password must not sit in the environment). Run \`just terminal-password\`: it stores a hash instead`
      : `the terminal is off: run \`just terminal-password\` to set its password`;
  }

  /** "locked" after too many wrong passwords in 15 minutes. */
  async login(password: string): Promise<{ cookie: string } | "wrong" | "locked" | "off"> {
    const h = this.hash;
    if (!h) return "off";
    let now = Date.now();
    this.failures = this.failures.filter((t) => now - t < WINDOW_MS);
    if (this.failures.length >= MAX_FAILURES) return "locked";
    // Counted before the slow part, so parallel guesses can't slip past the limit.
    this.failures.push(now);
    const got = await derive(password.slice(0, 1024), h.salt, h);
    if (!timingSafeEqual(got, h.key)) return "wrong";
    this.failures.splice(this.failures.lastIndexOf(now), 1);
    now = Date.now();
    const exp = String(Math.floor(now / 1000) + MAX_AGE_S);
    return { cookie: `${exp}.${this.sign(exp)}` };
  }

  logout(): void {
    this.key = randomBytes(32);
  }

  /** Is the request's cookie a valid login? */
  check(cookieHeader: string | undefined): boolean {
    if (!this.hash) return false;
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9]+)\\.([A-Za-z0-9_-]+)`).exec(cookieHeader ?? "");
    if (!m || Number(m[1]) * 1000 < Date.now()) return false;
    const want = Buffer.from(this.sign(m[1])), got = Buffer.from(m[2]);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  /** The Set-Cookie header: scoped to /terminal, invisible to scripts, never sent cross-site. */
  setCookie(value: string, secure: boolean): string {
    return `${COOKIE}=${value}; Path=/terminal; HttpOnly; SameSite=Strict; Max-Age=${value ? MAX_AGE_S : 0}${secure ? "; Secure" : ""}`;
  }

  private sign(exp: string): string {
    return createHmac("sha256", this.key).update(exp).digest("base64url");
  }
}
