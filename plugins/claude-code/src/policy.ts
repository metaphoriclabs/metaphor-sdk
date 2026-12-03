// Whether a turn may be captured (docs/auto-capture-design.md, section 3).
//
// Capture is off unless `capture.json` in the plugin's data directory says it is on. A file that
// is missing, unreadable or not exactly the shape below is off. When it is on, a turn is still
// skipped, in this order, when:
//
// - no person is at the run (headless: `claude -p`, the Agent SDK, a background job, CI);
// - it comes from a subagent;
// - capture is paused, until a time or for one session;
// - its directory or git remote is denied: by the built-in list, the person's deny-list, a
//   `.metaphor/no-capture` file in it or any directory above it, or an allow-list it is not on.
//   Deny wins over allow.
//
// Paths and remotes are matched here and never leave the machine.
//
// Headless runs. Claude Code gives no hook field that says a run is headless, so this reads
// three variables Claude Code sets in the processes it starts. None of them is in the
// environment-variable reference (https://code.claude.com/docs/en/env-vars.md, read
// 2026-12-03), so a missing or unknown value is a skip: a change on Claude Code's side stops
// capture rather than widening it. A turn is captured only when all three hold:
//
// - CLAUDE_CODE_ENTRYPOINT is `cli` or `claude-vscode`, the interactive terminal and IDE. Its
//   values are documented only as the `app.entrypoint` telemetry attribute
//   (https://code.claude.com/docs/en/monitoring-usage.md). A real `claude -p` reports `sdk-cli`.
// - CLAUDE_CODE_SESSION_ATTENDED is exactly `1`. A real `claude -p` and a background job set it
//   to `0`.
// - CLAUDE_JOB_DIR is unset. A background job sets it, and reports CLAUDE_CODE_ENTRYPOINT=cli.
//
// These values were observed by running Claude Code 2.1.334, not read in its documentation,
// and must be checked again when Claude Code changes.
//
// Paths are compared after the system resolves symlinks, and without letter case on macOS and
// Windows, whose file systems usually ignore it. Git remotes are read by asking git, so
// includes, insteadOf, pushurl and any spelling of the config are seen as git sees them. When
// git fails or is slow, the turn is skipped.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { SessionId } from "./payload.ts";

/** The entry points that are a person at an interactive session. */
export const INTERACTIVE_ENTRYPOINTS: ReadonlySet<string> = new Set(["cli", "claude-vscode"]);

/** The controls file, in the plugin's data directory. */
export const CONFIG_FILE = "capture.json";

/** A file that turns capture off for its directory and everything below it. */
export const REPO_OPT_OUT = join(".metaphor", "no-capture");

export interface CaptureConfig {
  readonly on: boolean;
  /** Paused until this time, in milliseconds since the epoch. */
  readonly pausedUntil: number | undefined;
  /** Paused for this one session. */
  readonly pausedSession: string | undefined;
  /** Paths (absolute or starting `~/`) and git remotes never captured. */
  readonly deny: readonly string[];
  /** When not empty, only these paths and remotes are captured. */
  readonly allow: readonly string[];
}

export const OFF: CaptureConfig = {
  on: false,
  pausedUntil: undefined,
  pausedSession: undefined,
  deny: [],
  allow: [],
};

/** The most entries one list may hold, and the longest entry. Beyond them the file is off. */
const MAX_LIST = 500;
const MAX_ENTRY = 1024;
const CONFIG_KEYS = new Set(["on", "paused_until", "paused_session", "deny", "allow"]);

function list(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_ENTRY) {
      return undefined;
    }
    entries.push(entry);
  }
  return entries;
}

/** The controls `text` holds, or OFF when it is not exactly a controls file. */
export function configOf(text: string): CaptureConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return OFF;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return OFF;
  const read = (name: string): unknown =>
    Object.hasOwn(raw, name) ? Reflect.get(raw, name) : undefined;
  if (Object.keys(raw).some((key) => !CONFIG_KEYS.has(key))) return OFF;
  const on = read("on");
  const pausedUntil = read("paused_until");
  const pausedSession = read("paused_session");
  const deny = list(read("deny"));
  const allow = list(read("allow"));
  if (on !== true) return OFF;
  if (pausedUntil !== undefined && !(typeof pausedUntil === "number" && pausedUntil >= 0)) {
    return OFF;
  }
  if (pausedSession !== undefined && typeof pausedSession !== "string") return OFF;
  if (deny === undefined || allow === undefined) return OFF;
  return { on: true, pausedUntil, pausedSession, deny, allow };
}

/** The controls in `dataDir`, or OFF when there are none or they can't be read. */
export function readConfig(dataDir: string): CaptureConfig {
  let text: string;
  try {
    text = readFileSync(join(dataDir, CONFIG_FILE), "utf8");
  } catch {
    return OFF;
  }
  return configOf(text);
}

/**
 * Present while a capture grant is kept. The grant store writes and deletes it with the grant,
 * so a hook can tell whether anyone is signed in without opening the keychain.
 */
export const SIGNED_IN_FILE = "signed-in";

/** Whether a capture grant is kept. With none, nothing is spooled: no token, no capture. */
export function signedIn(dataDir: string): boolean {
  try {
    return lstatSync(join(dataDir, SIGNED_IN_FILE)).isFile();
  } catch {
    return false;
  }
}

// --- Where a turn happens ------------------------------------------------------------------

/** `path` with symlinks resolved by the system when it exists, so /tmp and /private/tmp match. */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** `path` as compared: without letter case where the file systems usually ignore it. */
function folded(path: string, platform: NodeJS.Platform): string {
  return platform === "darwin" || platform === "win32" ? path.toLowerCase() : path;
}

/** Whether `path` is `root` or inside it. */
function within(path: string, root: string, platform: NodeJS.Platform): boolean {
  const p = folded(path, platform);
  const r = folded(root, platform);
  return p === r || p.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

/** The repo root holding `cwd`: the nearest directory with a `.git`, or undefined. */
export function repoRoot(cwd: string): string | undefined {
  let dir = cwd;
  for (let depth = 0; depth < 4096; depth += 1) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/**
 * A git remote URL as `host/path`, lowercase, without scheme, user, password, port or `.git`:
 * `git@github.com:Acme/App.git` and `https://github.com/acme/app` are both `github.com/acme/app`.
 */
export function normalizeRemote(url: string): string {
  let rest = url.trim().toLowerCase();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//.exec(rest);
  if (scheme !== null) {
    rest = rest.slice(scheme[0].length);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "");
    rest = `${host}${slash === -1 ? "" : rest.slice(slash)}`;
  } else {
    // scp-like: user@host:path
    const colon = rest.indexOf(":");
    if (colon !== -1) {
      const host = rest.slice(0, colon);
      rest = `${host.slice(host.lastIndexOf("@") + 1)}/${rest.slice(colon + 1)}`;
    }
  }
  return rest
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/\/+/g, "/");
}

/** How long one git command may take before the turn is skipped. */
const GIT_TIMEOUT_MS = 1_500;

/** Runs git in `root`, with the environment's GIT_* settings removed so they can't redirect it. */
function git(root: string, args: readonly string[]): string {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
}

/** Whether `error` is git exiting with `status`. */
function exited(error: unknown, status: number): boolean {
  return error instanceof Error && Reflect.get(error, "status") === status;
}

/**
 * The remotes of the repo at `root`, normalized: every url and pushurl as written, and as git
 * rewrites them with insteadOf. Undefined when git fails or times out.
 */
export function remotesOf(root: string): string[] | undefined {
  const urls = new Set<string>();
  try {
    // Each fetch and push URL after insteadOf. No output is a repo with no remotes.
    for (const line of git(root, ["remote", "-v"]).split("\n")) {
      const url = /^\S+\t(\S+)/.exec(line)?.[1];
      if (url !== undefined) urls.add(normalizeRemote(url));
    }
    // The URLs as written, which an entry may name instead. Exit 1 means there are none.
    let written = "";
    try {
      written = git(root, ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"]);
    } catch (error) {
      if (!exited(error, 1)) throw error;
    }
    for (const line of written.split("\n")) {
      const url = /^\S+\s+(.+)$/.exec(line)?.[1];
      if (url !== undefined) urls.add(normalizeRemote(url));
    }
  } catch {
    return undefined;
  }
  return [...urls];
}

/** Whether a list entry is a path rather than a remote. */
function isPathEntry(entry: string): boolean {
  return isAbsolute(entry) || entry === "~" || entry.startsWith("~/");
}

function expand(entry: string, home: string): string {
  return entry === "~" ? home : entry.startsWith("~/") ? join(home, entry.slice(2)) : entry;
}

/**
 * Whether a `.metaphor/no-capture` file sits in `cwd` or any directory above it, up to the
 * file system's root. It covers everything below it, nested repos and submodules included.
 */
function optedOut(cwd: string): boolean {
  let dir = cwd;
  for (let depth = 0; depth < 4096; depth += 1) {
    if (existsSync(join(dir, REPO_OPT_OUT))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  // Deeper than any real path: denied rather than half checked.
  return true;
}

/** Whether the directory `cwd` is denied, by the built-in list, the person's or the repo's. */
export function denied(
  cwdPath: string,
  config: CaptureConfig,
  homePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const cwd = real(cwdPath);
  const home = real(homePath);
  if (folded(cwd, platform) === folded(home, platform)) return true;
  for (const secret of [".ssh", ".aws", ".config"]) {
    if (within(cwd, join(home, secret), platform)) return true;
  }
  if (optedOut(cwd)) return true;
  let remotes: readonly string[] = [];
  if ([...config.deny, ...config.allow].some((entry) => !isPathEntry(entry))) {
    const root = repoRoot(cwd);
    if (root !== undefined) {
      const found = remotesOf(root);
      // The remotes can't be checked, so the turn is denied.
      if (found === undefined) return true;
      remotes = found;
    }
  }
  const matches = (entry: string): boolean => {
    if (isPathEntry(entry)) return within(cwd, real(expand(entry, home)), platform);
    const pattern = normalizeRemote(entry);
    return remotes.some((remote) => remote === pattern || remote.startsWith(`${pattern}/`));
  };
  if (config.deny.some(matches)) return true;
  if (config.allow.length === 0) return false;
  return !config.allow.some(matches);
}

// --- The decision --------------------------------------------------------------------------

export type Skip = "off" | "headless" | "subagent" | "paused" | "denied";

export interface Where {
  readonly session: SessionId;
  readonly cwd: string | undefined;
  readonly subagent: boolean;
}

/** Whether a person is at this run. All three variables in the header must say so. */
export function attended(env: Readonly<Record<string, string | undefined>>): boolean {
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT;
  return (
    entrypoint !== undefined &&
    INTERACTIVE_ENTRYPOINTS.has(entrypoint) &&
    env.CLAUDE_CODE_SESSION_ATTENDED === "1" &&
    env.CLAUDE_JOB_DIR === undefined
  );
}

/** Whether to capture a turn at `where`, or why it is skipped. */
export function decide(
  where: Where,
  config: CaptureConfig,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  now: number,
  platform: NodeJS.Platform = process.platform,
): { readonly capture: true } | { readonly capture: false; readonly skip: Skip } {
  if (!config.on) return { capture: false, skip: "off" };
  if (!attended(env)) return { capture: false, skip: "headless" };
  if (where.subagent) return { capture: false, skip: "subagent" };
  if (config.pausedUntil !== undefined && now < config.pausedUntil) {
    return { capture: false, skip: "paused" };
  }
  if (config.pausedSession !== undefined && config.pausedSession === where.session) {
    return { capture: false, skip: "paused" };
  }
  // A turn with no directory can't be checked against the lists, so it is denied.
  if (where.cwd === undefined || !isAbsolute(where.cwd)) return { capture: false, skip: "denied" };
  if (denied(where.cwd, config, home, platform)) return { capture: false, skip: "denied" };
  return { capture: true };
}
