// Chat from the status page: the owner writes to the agent on an issue or PR
// directly, with no GitHub comment and no wait for the poll. Each message
// becomes the same job a `/pr-daemon` comment makes (discuss on an issue with
// no PR, revise on a PR), so it continues the same Claude session. The
// agent's reply still goes to GitHub as a comment; the owner's message stays
// here. These are the pure rules; daemon.ts does the queueing.

/** One message the owner wrote on the page. */
export interface PageMessage { text: string; at: number }

/** What the page knows about a conversation, kept in kv `chat:<repo>#<n>`. */
export interface ChatMeta { title: string; isPr: boolean; branch?: string; at: number }

export type ChatTarget =
  | { kind: "revise"; number: number; branch: string }
  | { kind: "discuss"; number: number; branch: string }
  | { kind: "hold"; why: string };

/**
 * Where a page message about issue or PR `n` goes. A PR (its own, or the one
 * built for the issue) gets a revise in the builder's session. An issue with
 * a build still running has no PR yet, so the message waits for it. Any other
 * issue gets a discuss: an agent that reads the code and replies. Pure.
 */
export function chatTarget(o: { n: number; isPr: boolean; prBranch?: string; stack?: { pr: number | null; branch: string }; building: boolean }): ChatTarget {
  if (o.stack?.pr) return { kind: "revise", number: o.stack.pr, branch: o.stack.branch };
  if (o.isPr) return o.prBranch ? { kind: "revise", number: o.n, branch: o.prBranch } : { kind: "hold", why: "the PR's branch is not known yet" };
  if (o.building) return { kind: "hold", why: "the build has no PR yet: your message goes to the builder when the PR opens" };
  return { kind: "discuss", number: o.n, branch: `discuss-${o.n}` };
}

/** Several messages sent while the agent was busy, as one turn. Pure. */
export function joinMessages(msgs: PageMessage[]): string {
  return msgs.map((m) => m.text.trim()).filter(Boolean).join("\n\n");
}

/**
 * The owner's page messages for a prompt, in the same shape as the GitHub
 * conversation (`--- who, time`), so an agent that starts fresh (a build, or a
 * lost session) gets them too. They are not on GitHub. Pure.
 */
export function pageTalk(msgs: PageMessage[]): string {
  return msgs.filter((m) => m.text.trim())
    .map((m) => `--- the owner, on the pr-daemon status page, ${new Date(m.at).toISOString()}\n${m.text.trim()}`).join("\n\n");
}

/**
 * The page messages a job carries in its payload: none for a job a GitHub
 * event made, and none once the owner took them back to edit (`withdrawn`).
 */
export function jobMessages(payload: string): PageMessage[] {
  try {
    const p = JSON.parse(payload || "{}") as { fromPage?: boolean; messages?: PageMessage[]; withdrawn?: boolean };
    return p.fromPage && !p.withdrawn && Array.isArray(p.messages) ? p.messages : [];
  } catch { return []; }
}
