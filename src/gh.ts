// GitHub through the `gh` CLI, as the logged-in user. `gh` (and git, via
// `gh auth git-credential`) use your own login, or the repo owner's token from
// ~/.pr-daemon/gh-tokens/ when there is one (util.ts ghAuth() and asOwner():
// cleanEnv() hands it to every child as GH_TOKEN).
import { readFileSync } from "node:fs";
import { ACTIONS_BOT } from "./config.ts";
import { asViewer, ghAuth, must, run, tail } from "./util.ts";

async function api<T>(path: string, args: string[] = []): Promise<T> {
  return JSON.parse((await must("gh", ["api", ...args, path])) || "null") as T;
}

/** All pages of a list endpoint, flattened. */
async function apiAll<T>(path: string): Promise<T[]> {
  const out = await must("gh", ["api", "--paginate", "--slurp", path]);
  return (JSON.parse(out) as T[][]).flat();
}

/** All pages of an endpoint that wraps its list in an object (check-runs, workflow runs). */
async function apiPages<T>(path: string, pick: (page: Record<string, unknown>) => T[] | undefined): Promise<T[]> {
  const out = await must("gh", ["api", "--paginate", "--slurp", path]);
  return (JSON.parse(out) as Record<string, unknown>[]).flatMap((p) => pick(p) ?? []);
}

let viewerLogin: string | undefined;
export async function viewer(): Promise<string> {
  viewerLogin ??= (await asViewer(() => api<{ login: string }>("user"))).login;
  return viewerLogin;
}

/** The login every workflow's GITHUB_TOKEN acts as. Allowed per repo (`actions = true`), and only in a private one. */
export { ACTIONS_BOT };

const visibility = new Map<string, { private: boolean; at: number }>();
/** Whether a repo is private, asked again every 5 minutes (a repo can be made public). An error counts as public. */
export async function isPrivate(repo: string): Promise<boolean> {
  const v = visibility.get(repo);
  if (v && Date.now() - v.at < 5 * 60_000) return v.private;
  const priv = await api<{ private: boolean }>(`repos/${repo}`).then((r) => r.private === true, () => false);
  visibility.set(repo, { private: priv, at: Date.now() });
  return priv;
}

/** What a repo's own settings add to who may direct pr-daemon there. */
export interface RepoTrust { name: string; actions: boolean }

/**
 * github-actions[bot], when the repo sets `actions = true` and is private. In a
 * public repo anyone can start a workflow (an issue, a comment, a fork's PR),
 * and what that workflow writes into an issue would become agent instructions.
 */
export async function repoBots(repo?: RepoTrust): Promise<string[]> {
  return repo?.actions && await isPrivate(repo.name) ? [ACTIONS_BOT] : [];
}

/** Who may direct pr-daemon: `allowed_users`, or else only the gh user; plus the repo's own additions. */
export async function allowedUsers(configured: string[], repo?: RepoTrust): Promise<string[]> {
  return [...(configured.length ? configured : [await viewer()]), ...(await repoBots(repo))];
}

/**
 * Whose words may reach an agent: the allowed users plus the gh user (whose
 * account pr-daemon itself writes with: PR bodies, reviews, summaries).
 */
export async function trustedAuthors(configured: string[], repo?: RepoTrust): Promise<string[]> {
  return [...new Set([...(await allowedUsers(configured, repo)), await viewer()])];
}

/** GitHub logins are case-insensitive. */
export function isListed(users: string[], login: string): boolean {
  const l = login.toLowerCase();
  return users.some((u) => u.toLowerCase() === l);
}

/** What a PR comment may start with to ask for a revision: the command, or a devil. */
export const COMMANDS = ["/pr-daemon", ":smiling_imp:", ":imp:", ":demon:", "😈", "👿"];

/**
 * The feedback in a comment that asks for a revision, or null if it doesn't.
 * The trigger must be the comment's first word: "/pr-daemonic" isn't one.
 */
export function parseCommand(body: string): string | null {
  const text = body.trimStart();
  for (const c of COMMANDS) {
    if (!text.startsWith(c)) continue;
    const rest = text.slice(c.length).replace(/^️/, ""); // emoji variation selector
    if (rest && !/^\s/.test(rest)) continue;
    return rest.trim();
  }
  return null;
}

/**
 * Hidden in every comment pr-daemon posts. pr-daemon writes as the owner's own
 * user, who is an allowed user, so without it a plain PR comment of its own
 * would read as the owner asking for a revision, and loop.
 */
export const OURS = "<!-- pr-daemon -->";
export const withMark = (body: string) => `${body.trimEnd()}\n\n${OURS}\n`;

/**
 * The feedback in a comment, or null when it asks for nothing. A command
 * always counts; on a PR pr-daemon works on (`plainCounts`), so does any
 * other comment that isn't one of pr-daemon's own. The caller checks the
 * author. Pure.
 */
export function commentFeedback(body: string, plainCounts: boolean): string | null {
  const cmd = parseCommand(body);
  if (cmd !== null) return cmd;
  if (!plainCounts || body.includes(OURS)) return null;
  return body.trim() || null;
}

/** Everyone whose words are in an issue's or PR's title or body: the author, body editors, title renamers. */
export interface Provenance { author: string; editors: string[]; renamers: string[] }

/** The writers of an issue's or PR's title and body who aren't trusted (deleted accounts show as "ghost"). */
export function untrustedWriters(p: Provenance, trusted: string[]): string[] {
  return [...new Set([p.author, ...p.editors, ...p.renamers])].filter((u) => !isListed(trusted, u));
}

/** Why an issue's or PR's text isn't safe to hand an agent, and what to do about it. */
export const untrustedText = (who: string[]) =>
  `its title or text was written or edited by ${who.map((u) => `@${u}`).join(", ")}, who ${who.length === 1 ? "isn't" : "aren't"} in allowed_users`;
export const UNTRUSTED_HELP = "The issue is the agent's instructions, so only allowed users may write it. Open a new issue in your own words (or add them to allowed_users), then label that.";
export const UNTRUSTED_PR_HELP = "A labelled PR's title and text are agent input too, so only allowed users may write them. Add them to allowed_users if you trust them, then label it again.";

/** One commit of a PR: its author's and committer's GitHub logins (null when the email isn't linked to an account). */
export interface PrCommit { sha: string; author: string | null; committer: string | null; name: string }

/**
 * The commits on a PR whose author or committer isn't trusted. An adopted
 * PR's code is what `up` and `check` run here and what an agent edits, so it
 * must come from trusted people as much as its text does. `web-flow` is
 * GitHub committing for someone (the web editor, "Update branch"): it says
 * nothing about who wrote it, so only the author counts then. An email with no
 * GitHub account behind it can't be trusted.
 */
export function untrustedCommits(commits: PrCommit[], trusted: string[]): { sha: string; who: string }[] {
  const out: { sha: string; who: string }[] = [];
  for (const c of commits) {
    const people = [c.author, c.committer === "web-flow" ? c.author : c.committer];
    const bad = people.find((l) => !l || !isListed(trusted, l));
    if (bad !== undefined) out.push({ sha: c.sha, who: bad ? `@${bad}` : `"${c.name}" (no GitHub account)` });
  }
  return out;
}

/** A PR's commits (GitHub lists up to 250). */
export async function prCommits(repo: string, n: number): Promise<PrCommit[]> {
  const raw = await apiAll<{ sha: string; author: { login: string } | null; committer: { login: string } | null; commit: { author: { name: string } } }>(
    `repos/${repo}/pulls/${n}/commits?per_page=100`);
  return raw.map((c) => ({ sha: c.sha, author: c.author?.login ?? null, committer: c.committer?.login ?? null, name: c.commit.author.name }));
}

/** Why a PR's commits aren't safe to run and work on, and what to do about it. */
export const untrustedCode = (bad: { sha: string; who: string }[]) => {
  const who = [...new Set(bad.map((b) => b.who))];
  return `${bad.length} of its commits (${bad.slice(0, 5).map((b) => b.sha.slice(0, 7)).join(", ")}${bad.length > 5 ? ", …" : ""}) ` +
    `${bad.length === 1 ? "was" : "were"} written or committed by ${who.join(", ")}, who ${who.length === 1 ? "isn't" : "aren't"} in allowed_users`;
};
export const UNTRUSTED_CODE_HELP = "pr-daemon runs a PR's code on its own machine and lets an agent change it, so only allowed users may write it. " +
  "Add them to allowed_users if you trust them, then label the PR again (or comment `/pr-daemon` again).";

type Who = { login: string; __typename?: string } | null;

/**
 * An actor's login as REST spells it. GraphQL gives a bot's login without the
 * `[bot]` suffix ("github-actions"), REST gives it with ("github-actions[bot]"),
 * and allowed_users must match both the same way. A deleted account is "ghost".
 */
export function graphqlLogin(w: Who | undefined): string {
  if (!w) return "ghost";
  return w.__typename === "Bot" && !w.login.endsWith("[bot]") ? `${w.login}[bot]` : w.login;
}

/**
 * Who wrote an issue or a PR. One query for both: issues and PRs share a
 * number space, and a labelled PR's text is agent input exactly as an issue's
 * is, so `issueOrPullRequest` asks without having to know which it is.
 */
export async function provenance(repo: string, n: number): Promise<Provenance> {
  const [owner, name] = repo.split("/");
  const wrote = `author { login __typename }
    userContentEdits(last: 100) { nodes { editor { login __typename } } }
    timelineItems(last: 100, itemTypes: [RENAMED_TITLE_EVENT]) { nodes { ... on RenamedTitleEvent { actor { login __typename } } } }`;
  const query = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $n) {
    ... on Issue { ${wrote} }
    ... on PullRequest { ${wrote} } } } }`;
  const r = JSON.parse(await must("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${n}`]));
  const i = r.data.repository.issueOrPullRequest as { author: Who; userContentEdits: { nodes: { editor: Who }[] }; timelineItems: { nodes: { actor?: Who }[] } };
  if (!i) throw new Error(`${repo}#${n}: GitHub has no issue or PR with that number`);
  const who = graphqlLogin;
  return { author: who(i.author), editors: i.userContentEdits.nodes.map((e) => who(e.editor)), renamers: i.timelineItems.nodes.map((e) => who(e.actor)) };
}

/** A PR's or an issue's conversation (comments, and a PR's review bodies), oldest first, from trusted authors only. */
export async function trustedDiscussion(repo: string, pr: number, trusted: string[], skipCommentId?: number, isIssue = false): Promise<{ text: string; dropped: number }> {
  const [comments, reviews] = await Promise.all([
    apiAll<{ id: number; body: string; user: { login: string } | null; created_at: string }>(`repos/${repo}/issues/${pr}/comments?per_page=100`),
    isIssue ? [] : apiAll<{ body: string; user: { login: string } | null; submitted_at: string }>(`repos/${repo}/pulls/${pr}/reviews?per_page=100`),
  ]);
  const all = [
    ...comments.filter((c) => c.id !== skipCommentId).map((c) => ({ who: c.user?.login ?? "ghost", at: c.created_at, body: c.body })),
    ...reviews.filter((r) => r.body?.trim()).map((r) => ({ who: r.user?.login ?? "ghost", at: r.submitted_at, body: r.body })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const kept = all.filter((c) => isListed(trusted, c.who));
  const text = kept.map((c) => `--- @${c.who}, ${c.at}\n${c.body.replace(OURS, "").trim()}`).join("\n\n").slice(-30_000);
  return { text, dropped: all.length - kept.length };
}

export async function defaultBranch(repo: string): Promise<string> {
  return (await api<{ default_branch: string }>(`repos/${repo}`)).default_branch;
}

export interface Issue { number: number; title: string; body: string | null; state: string; html_url: string; labels: { name: string }[]; pull_request?: unknown }

/**
 * Everything open carrying the label: issues to build, and PRs a human
 * labelled for pr-daemon to adopt. One call for both — GitHub's issues
 * endpoint serves PRs too, and marks them with `pull_request`.
 */
export async function labeled(repo: string, label: string): Promise<Issue[]> {
  return apiAll<Issue>(`repos/${repo}/issues?state=open&per_page=100&labels=${encodeURIComponent(label)}`);
}

export const isPullRequest = (i: Issue): boolean => !!i.pull_request;

export async function issue(repo: string, n: number): Promise<Issue> {
  return api<Issue>(`repos/${repo}/issues/${n}`);
}

/** The most recent time `label` was added to the issue or PR: event id + who added it. */
export async function lastLabeled(repo: string, n: number, label: string): Promise<{ id: number; actor: string } | null> {
  const events = await apiAll<{ id: number; event: string; label?: { name: string }; actor?: { login: string } }>(
    `repos/${repo}/issues/${n}/events?per_page=100`);
  const hits = events.filter((e) => e.event === "labeled" && e.label?.name === label);
  const last = hits[hits.length - 1];
  return last ? { id: last.id, actor: last.actor?.login ?? "" } : null;
}

export interface Comment { id: number; body: string; user: { login: string }; html_url: string; issue_url: string; created_at: string }

/** Every issue + PR comment in the repo created/updated since `since` (ISO). */
export async function commentsSince(repo: string, since: string): Promise<Comment[]> {
  return apiAll<Comment>(`repos/${repo}/issues/comments?per_page=100&sort=created&direction=asc&since=${encodeURIComponent(since)}`);
}

export interface PR {
  number: number; title: string; state: string; merged_at: string | null; base: { ref: string; sha: string }; html_url: string;
  /** `repo` is null for a fork whose repository is gone; a fork's full_name isn't this repo. */
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  labels?: { name: string }[];
  /** GitHub works this out lazily after a push to either side: null means "not known yet, ask again". */
  mergeable?: boolean | null;
  /** dirty (conflicts), behind, clean, blocked, unstable, has_hooks, draft, or unknown. */
  mergeable_state?: string;
}

export async function pr(repo: string, n: number): Promise<PR> {
  return api<PR>(`repos/${repo}/pulls/${n}`);
}

/** One word for the status page: GitHub's view of whether a PR can merge. */
export function mergeability(p: Pick<PR, "mergeable" | "mergeable_state">): string {
  if (p.mergeable === false || p.mergeable_state === "dirty") return "conflicts";
  if (p.mergeable === null || p.mergeable === undefined || !p.mergeable_state || p.mergeable_state === "unknown") return "unknown";
  return p.mergeable_state === "behind" ? "behind" : "ok";
}

/**
 * How far a head commit is behind a branch, and that branch's tip. GitHub's
 * `mergeable_state` only says "behind" when branch protection requires
 * up-to-date branches; otherwise a PR that's behind reads "clean", so ask.
 */
export async function behind(repo: string, base: string, head: string): Promise<{ by: number; baseSha: string }> {
  const c = await api<{ behind_by: number; base_commit: { sha: string } }>(
    `repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=1`);
  return { by: c.behind_by, baseSha: c.base_commit.sha };
}

/**
 * GitHub merges the base into the PR branch itself (the "Update branch"
 * button). Only for a merge without conflicts. `expected` makes it refuse if
 * someone pushed in the meantime.
 */
export async function updateBranch(repo: string, n: number, expected: string): Promise<void> {
  await must("gh", ["api", "-X", "PUT", `repos/${repo}/pulls/${n}/update-branch`, "-f", `expected_head_sha=${expected}`]);
}

/**
 * Can the gh login push changes to .github/workflows/? A merge that brings in
 * the base's workflow edits is such a push, and GitHub refuses it without the
 * `workflow` scope. Unknown counts as no. A fine-grained token reports no
 * scopes, so it counts as yes: the README says to give it Workflows
 * read/write, and a push it refuses after all is still caught and explained.
 */
export async function hasWorkflowScope(): Promise<boolean> {
  if (ghAuth().fine) return true;
  const r = await run("gh", ["auth", "status", "-h", "github.com"]);
  return /Token scopes:.*\bworkflow\b/.test(r.stdout + r.stderr);
}

// ---------------------------------------------------------------- checks (the project's own CI)
// pr-daemon pushes as the owner, so the repo's normal CI runs on every push.
// Two APIs describe it, and a repo can use either: check runs (GitHub Actions
// and most apps) and the older commit statuses (external CI). Read both, for
// one commit, and reduce them to "is this red, and what is red".

/**
 * Conclusions worth waking an agent for. Everything else that has finished
 * counts as done, including `neutral`, `skipped`, `cancelled` and `stale`: a
 * skipped job is not a red PR, and a cancelled one is somebody's decision.
 */
const FAILED = ["failure", "timed_out", "action_required", "error"];

export type ChecksState = "none" | "pending" | "failure" | "success";

export interface Checks {
  state: ChecksState;
  /** Check runs plus statuses, as GitHub counts them. */
  total: number;
  pending: string[];
  failing: { name: string; note: string; url: string }[];
  /** One line for the status page and the event log. */
  summary: string;
}

export interface CheckRun {
  name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null;
  output?: { title?: string | null; summary?: string | null };
}
export interface CommitStatus { context: string; state: string; description?: string | null; target_url?: string | null }

/**
 * Every check GitHub knows about for one commit. `state` is the whole PR's
 * verdict: `failure` if anything failed, else `pending` while anything is
 * still running, else `success` (or `none` when the repo has no CI at all).
 */
export async function checks(repo: string, sha: string): Promise<Checks> {
  const [runs, combined] = await Promise.all([
    apiPages<CheckRun>(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, (p) => p.check_runs as CheckRun[] | undefined)
      .catch((e: Error) => { if (/not accessible by personal access token/.test(e.message)) return actionsJobs(repo, sha); throw e; }),
    api<{ statuses: CommitStatus[] } | null>(`repos/${repo}/commits/${sha}/status`).catch(() => null),
  ]);
  return summarizeChecks(runs, combined?.statuses ?? []);
}

/**
 * The check runs GitHub Actions made for a commit, read through the Actions
 * API instead: a fine-grained token may not be offered the Checks permission,
 * and Actions makes one check run per job, so its jobs are the same list.
 * Check runs from other apps aren't in it.
 */
async function actionsJobs(repo: string, sha: string): Promise<CheckRun[]> {
  const runs = await apiPages<{ id: number }>(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`,
    (p) => p.workflow_runs as { id: number }[] | undefined);
  const jobs = await Promise.all(runs.map((r) => apiPages<CheckRun>(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`,
    (p) => p.jobs as CheckRun[] | undefined)));
  return jobs.flat();
}

/** The verdict for one commit's checks. Pure: unit-tested. */
export function summarizeChecks(runs: CheckRun[], rawStatuses: CommitStatus[]): Checks {
  // A context can report many times; only its latest state counts.
  const statuses = new Map<string, CommitStatus>();
  for (const s of rawStatuses) statuses.set(s.context, s);

  const pending = [
    ...runs.filter((r) => r.status !== "completed").map((r) => r.name),
    ...[...statuses.values()].filter((s) => s.state === "pending").map((s) => s.context),
  ];
  const failing = [
    ...runs.filter((r) => FAILED.includes(r.conclusion ?? "")).map((r) => ({
      name: r.name,
      note: ((r.output?.title || r.output?.summary || r.conclusion) ?? "").split("\n")[0].slice(0, 300),
      url: r.html_url || r.details_url || "",
    })),
    ...[...statuses.values()].filter((s) => FAILED.includes(s.state)).map((s) => ({
      name: s.context, note: (s.description ?? "").slice(0, 300), url: s.target_url ?? "",
    })),
  ];
  const total = runs.length + statuses.size;
  const done = total - pending.length - failing.length;
  const state: ChecksState = failing.length ? "failure" : pending.length ? "pending" : total ? "success" : "none";
  const summary = state === "none" ? "no checks"
    : state === "failure" ? `${failing.length} failing: ${failing.map((f) => f.name).join(", ")}`.slice(0, 300)
    : state === "pending" ? `${pending.length} running: ${pending.join(", ")}`.slice(0, 300)
    : `${done} passing`;
  return { state, total, pending, failing, summary };
}

/**
 * The tail of the logs of whatever failed on this commit, for the agent to
 * read. Only GitHub Actions has logs we can fetch; an external CI's failure
 * is just its name, note and link (see checks() above).
 *
 * Logs don't always survive: GitHub expires them, and a self-hosted runner may
 * never upload any — `gh run view --log-failed` then prints nothing and exits
 * 0. So when there is no log, say which steps failed, which at least tells the
 * agent where to look.
 */
export async function failureLogs(repo: string, sha: string, lines = 120): Promise<string> {
  type Run = { id: number; name: string; conclusion: string | null };
  const runs = await apiPages<Run>(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`,
    (p) => p.workflow_runs as Run[] | undefined).catch(() => []);
  const out: string[] = [];
  for (const r of runs.filter((x) => FAILED.includes(x.conclusion ?? "")).slice(0, 3)) {
    // --log-failed prints only the failed steps, which is what we want to pay for.
    const log = await run("gh", ["run", "view", String(r.id), "-R", repo, "--log-failed"], { timeoutMs: 120_000 });
    const text = (log.stdout || log.stderr).trim();
    out.push(`--- ${r.name} (run ${r.id})\n${text ? tail(text, lines) : await failedSteps(repo, r.id)}`);
  }
  return out.join("\n\n").slice(-20_000);
}

/** Which jobs and steps failed, when the logs are gone. */
async function failedSteps(repo: string, runId: number): Promise<string> {
  type Job = { name: string; conclusion: string | null; html_url: string | null; steps?: { name: string; conclusion: string | null }[] };
  const jobs = await apiPages<Job>(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, (p) => p.jobs as Job[] | undefined).catch(() => []);
  const bad = jobs.filter((j) => FAILED.includes(j.conclusion ?? ""));
  if (!bad.length) return "(no logs and no failed jobs: the run may have been cancelled or its logs expired)";
  return `(no logs: GitHub has none for this run — expired, or a runner that uploads none. The failures were:)\n` +
    bad.map((j) => `  job "${j.name}": step(s) ${(j.steps ?? []).filter((s) => FAILED.includes(s.conclusion ?? "")).map((s) => `"${s.name}"`).join(", ") || "unknown"}` +
      `${j.html_url ? `\n    ${j.html_url}` : ""}`).join("\n");
}

export async function openPrForBranch(repo: string, branch: string): Promise<number | null> {
  const owner = repo.split("/")[0];
  const prs = await api<PR[]>(`repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`);
  return prs[0]?.number ?? null;
}

export async function createPr(repo: string, o: { base: string; head: string; title: string; bodyFile: string }): Promise<number> {
  const url = await must("gh", ["pr", "create", "-R", repo, "--base", o.base, "--head", o.head, "--title", o.title, "--body-file", o.bodyFile]);
  return Number(/\/pull\/(\d+)/.exec(url)?.[1]);
}

export async function editPr(repo: string, n: number, o: { title: string; bodyFile: string }): Promise<void> {
  await must("gh", ["pr", "edit", String(n), "-R", repo, "--title", o.title, "--body-file", o.bodyFile]);
}

/** Close a PR, saying why. */
export async function closePr(repo: string, n: number, why: string): Promise<void> {
  await must("gh", ["pr", "close", String(n), "-R", repo, "--comment", withMark(why)]);
}

/**
 * Delete a branch on GitHub. "gone" when it isn't there (never pushed, or the
 * repo deletes head branches on merge itself). A PR's commits stay reachable
 * from the PR, and GitHub offers "Restore branch" on it.
 */
export async function deleteBranch(repo: string, branch: string): Promise<"deleted" | "gone"> {
  const r = await run("gh", ["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`]);
  if (r.code === 0) return "deleted";
  if (/Reference does not exist|Not Found|\b(404|422)\b/i.test(r.stderr + r.stdout)) return "gone";
  throw new Error(`deleting branch ${branch} failed: ${(r.stderr || r.stdout).trim().slice(-400)}`);
}

/**
 * Where pr-daemon's newest comment (or review) on each issue/PR is, so the
 * status page links straight to it instead of the top of a long thread.
 * The daemon sets the sink (it keeps them in kv); a one-off `run` has none.
 */
let commentSink: ((repo: string, n: number, url: string) => void) | null = null;
export function onCommented(fn: typeof commentSink): void { commentSink = fn; }
function commented(repo: string, n: number, url: string | undefined): void {
  if (url && commentSink) try { commentSink(repo, n, url); } catch { /* a link is not worth failing a job over */ }
}

export async function comment(repo: string, n: number, body: string): Promise<void> {
  const r = await run("gh", ["issue", "comment", String(n), "-R", repo, "--body-file", "-"], { input: withMark(body) });
  // gh prints the new comment's URL (…#issuecomment-<id>).
  if (r.code === 0) commented(repo, n, r.stdout.match(/https:\/\/\S+#issuecomment-\d+/)?.[0]);
}

/**
 * Append `mark` to a comment, so whoever wrote it can see pr-daemon took it.
 * Reactions can't do this: GitHub only offers eight, and none is the mark.
 * Re-reads the body (it may have been edited since) and does nothing when the
 * mark is already there, so a resumed job doesn't add it twice. Editing
 * doesn't re-trigger: triggers are keyed by comment id.
 */
export async function markComment(repo: string, id: number, mark: string): Promise<void> {
  const c = await api<{ body: string }>(`repos/${repo}/issues/comments/${id}`);
  if (c.body.includes(mark)) return;
  await must("gh", ["api", "-X", "PATCH", `repos/${repo}/issues/comments/${id}`, "--input", "-"], { input: JSON.stringify({ body: `${c.body.trimEnd()}\n\n${mark}` }) });
}

/** A COMMENT review (you can't approve or request changes on your own PR). */
export async function review(repo: string, n: number, bodyFile: string): Promise<void> {
  const r = await run("gh", ["pr", "review", String(n), "-R", repo, "--comment", "--body-file", bodyFile]);
  if (r.code !== 0) {
    const c = await run("gh", ["pr", "comment", String(n), "-R", repo, "--body-file", "-"], { input: withMark(readFileSync(bodyFile, "utf8")) });
    if (c.code === 0) commented(repo, n, c.stdout.match(/https:\/\/\S+#issuecomment-\d+/)?.[0]);
    return;
  }
  // `gh pr review` doesn't print where the review went: the newest one is ours.
  const reviews = await apiAll<{ html_url: string }>(`repos/${repo}/pulls/${n}/reviews?per_page=100`).catch(() => []);
  commented(repo, n, reviews.at(-1)?.html_url);
}

/** A new issue, written by the owner on the status page. Returns its number. */
export async function createIssue(repo: string, title: string, body: string): Promise<{ number: number; html_url: string }> {
  return JSON.parse(await must("gh", ["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-"], { input: JSON.stringify({ title, body }) }));
}

/** Add one label. The `labeled` event this makes is what the poll acts on. */
export async function addLabel(repo: string, n: number, label: string): Promise<void> {
  await must("gh", ["api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", `labels[]=${label}`]);
}

export async function ensureLabels(repo: string, label: string): Promise<void> {
  const labels: [string, string, string][] = [
    [label, "5319e7", "An agent builds this issue (pr-daemon)"],
    [`${label}:working`, "fbca04", "pr-daemon is working on this"],
    [`${label}:in-review`, "0e8a16", "pr-daemon opened a PR; waiting for a human"],
    [`${label}:paused`, "c5def5", "pr-daemon paused this (token budget); resumes automatically"],
    [`${label}:failed`, "d93f0b", "pr-daemon gave up; see the issue comments"],
    [`${label}:stack`, "1d76db", "pr-daemon runs a full dev stack and preview for this (swap for :ci-only to stop it)"],
    [`${label}:ci-only`, "bfd4f2", "pr-daemon works from CI alone, no dev stack (swap for :stack to start one)"],
  ];
  await Promise.all(labels.map(([name, color, desc]) =>
    run("gh", ["label", "create", name, "-R", repo, "--color", color, "--description", desc])));
}

const labelsReady = new Set<string>();

/**
 * The stack mode a set of labels asks for: `<label>:stack` or `<label>:ci-only`,
 * or null for neither. Both at once is read as stack, the one that can do
 * everything (and is what a person adding a label most likely meant). Pure.
 */
export function modeFromLabels(labels: { name: string }[] | string[], label: string): "stack" | "ci" | null {
  const names = labels.map((l) => (typeof l === "string" ? l : l.name));
  return names.includes(`${label}:stack`) ? "stack" : names.includes(`${label}:ci-only`) ? "ci" : null;
}

export async function labelsOf(repo: string, n: number): Promise<string[]> {
  return (await api<{ name: string }[]>(`repos/${repo}/issues/${n}/labels`)).map((l) => l.name);
}

/** Put exactly one mode label on an issue or PR (`<label>:stack` or `<label>:ci-only`). */
export async function setMode(repo: string, n: number, label: string, mode: "stack" | "ci"): Promise<void> {
  if (!labelsReady.has(repo)) { await ensureLabels(repo, label); labelsReady.add(repo); }
  const want = `${label}:${mode === "ci" ? "ci-only" : "stack"}`;
  const other = `${label}:${mode === "ci" ? "stack" : "ci-only"}`;
  const has = await labelsOf(repo, n);
  if (has.includes(other)) await run("gh", ["api", "-X", "DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(other)}`]);
  if (!has.includes(want)) await run("gh", ["api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", `labels[]=${want}`]);
}

/** Set exactly one of the status labels (or none). Only touches labels the issue has. */
export async function setStatus(repo: string, n: number, label: string, status: "working" | "in-review" | "paused" | "failed" | null): Promise<void> {
  if (!labelsReady.has(repo)) { await ensureLabels(repo, label); labelsReady.add(repo); }
  const want = status ? `${label}:${status}` : null;
  const has = (await api<{ name: string }[]>(`repos/${repo}/issues/${n}/labels`)).map((l) => l.name);
  const statuses = ["working", "in-review", "paused", "failed"].map((s) => `${label}:${s}`);
  for (const l of has) {
    if (statuses.includes(l) && l !== want) await run("gh", ["api", "-X", "DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(l)}`]);
  }
  if (want && !has.includes(want)) await run("gh", ["api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", `labels[]=${want}`]);
}
