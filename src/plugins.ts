// Claude Code plugins the agents should have, declared in config.toml
// ([agent] marketplaces / plugins) and installed with Claude's own commands.
//
// Why declared and not just installed by hand: in a container the agents'
// ~/.claude is the image's, so `claude plugin install` there is lost every
// time the container is recreated. The list lives in config.toml instead
// (backed up, survives a rebuild), and pr-daemon installs what's missing at
// startup and whenever the list changes. It only adds: a plugin installed by
// hand is left alone, and one taken off the list stays installed.
import { claudeEnv } from "./agent.ts";
import { homedir } from "node:os";
import { run } from "./util.ts";

export interface Marketplace { name: string; repo?: string; url?: string; path?: string }
export interface InstalledPlugin { id: string; enabled: boolean }
export interface PluginPlan { addMarketplaces: string[]; install: string[]; enable: string[] }

/** Whether a configured marketplace source (owner/repo, URL, path or name) is one Claude already knows. Pure. */
export function hasMarketplace(have: Marketplace[], source: string): boolean {
  const norm = (s = "") => s.toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
  const want = norm(source);
  return have.some((m) => [m.name, m.repo, m.url, m.path].some((v) => v && (norm(v) === want || norm(v).endsWith(`github.com/${want}`))));
}

/** The installed plugin a configured one names: `name@marketplace` exactly, or a bare `name` from any marketplace. Pure. */
export function findPlugin(have: InstalledPlugin[], want: string): InstalledPlugin | undefined {
  const w = want.toLowerCase();
  return have.find((p) => p.id.toLowerCase() === w) ?? (w.includes("@") ? undefined : have.find((p) => p.id.toLowerCase().startsWith(`${w}@`)));
}

/** What to run to get from what Claude has to what config.toml asks for. Never removes anything. Pure. */
export function pluginPlan(want: { marketplaces: string[]; plugins: string[] }, have: { marketplaces: Marketplace[]; plugins: InstalledPlugin[] }): PluginPlan {
  const found = want.plugins.map((p) => [p, findPlugin(have.plugins, p)] as const);
  return {
    addMarketplaces: want.marketplaces.filter((m) => !hasMarketplace(have.marketplaces, m)),
    install: found.filter(([, p]) => !p).map(([w]) => w),
    enable: found.filter(([, p]) => p && !p.enabled).map(([, p]) => p!.id),
  };
}

export interface SyncResult { done: string[]; failed: { what: string; error: string }[]; plan: PluginPlan }

// From the user's home, so a repo's own .claude/settings.json is never what gets read or changed.
const claude = (args: string[]) => run("claude", ["plugin", ...args], { cwd: homedir(), env: claudeEnv(), timeoutMs: 5 * 60e3 });

function parseList<T>(stdout: string): T[] {
  try { const v = JSON.parse(stdout.trim() || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** What Claude has installed right now, for doctor and for the plan. */
export async function installed(): Promise<{ marketplaces: Marketplace[]; plugins: InstalledPlugin[] }> {
  const [m, p] = await Promise.all([claude(["marketplace", "list", "--json"]), claude(["list", "--json"])]);
  return { marketplaces: parseList<Marketplace>(m.stdout), plugins: parseList<InstalledPlugin>(p.stdout) };
}

/**
 * Install what's missing: marketplaces first (a plugin is found through
 * them), then plugins, then enable any that were switched off. No `-y`: a
 * plugin that installs by running a command the marketplace declares needs a
 * person to read that command, so it fails here with Claude's own message
 * and is reported, rather than being run unseen.
 */
export async function syncPlugins(want: { marketplaces: string[]; plugins: string[] }): Promise<SyncResult> {
  const plan = pluginPlan(want, await installed());
  const res: SyncResult = { done: [], failed: [], plan };
  const step = async (what: string, args: string[]) => {
    const r = await claude(args);
    if (r.code === 0) res.done.push(what);
    else res.failed.push({ what, error: (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-6).join("\n") || `exit ${r.code}` });
  };
  for (const m of plan.addMarketplaces) await step(`marketplace ${m}`, ["marketplace", "add", m, "--scope", "user"]);
  for (const p of plan.install) await step(`plugin ${p}`, ["install", p, "--scope", "user"]);
  for (const p of plan.enable) await step(`enable ${p}`, ["enable", p, "--scope", "user"]);
  return res;
}

/** The commands a person runs to do by hand what failed, for an error or doctor. Pure. */
export function pluginHelp(failed: SyncResult["failed"], inContainer: boolean): string {
  const shell = inContainer ? "just container-shell\n" : "";
  const cmds = failed.map((f) => {
    const [kind, name] = f.what.split(" ");
    return kind === "marketplace" ? `claude plugin marketplace add ${name}` : kind === "plugin" ? `claude plugin install ${name}` : `claude plugin enable ${name}`;
  });
  return `${shell}${cmds.join("\n")}`;
}
