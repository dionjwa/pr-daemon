// Prints the value for PR_DAEMON_TERMINAL_PASSWORD_HASH. Reads the password
// from stdin (one line), so it never shows up in argv or the shell history.
// `just terminal-password` runs this and writes the result into docker/.env.
import { hashPassword } from "./auth.ts";

let input = "";
for await (const chunk of process.stdin) input += chunk;
try {
  console.log(await hashPassword(input.replace(/\r?\n$/, "")));
} catch (e) {
  console.error(`terminal-password: ${(e as Error).message}`);
  process.exit(1);
}
