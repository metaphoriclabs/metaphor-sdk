// The local spool of captured turns (docs/auto-capture-design.md, section 2).
//
// Each side of a turn is one file, `spool/<key>.json`, written whole to a temporary file and
// renamed into place. So a run killed at any point leaves either the whole turn or none of it,
// and two hooks of one session running at once never overwrite each other's turns. A turn
// written twice lands on the same file under the same key; a later reply under one key (a Stop
// hook that made Claude continue) replaces the earlier one.
//
// Files are 0600 in a 0700 directory under ${CLAUDE_PLUGIN_DATA}. The spool keeps at most
// MAX_SPOOL_TURNS turns, MAX_SPOOL_BYTES bytes and MAX_SPOOL_AGE_MS of age; the oldest go first,
// and each drop is counted. Turning capture off, or a 403 `capture-off`, deletes it at once.
//
// Counts of skipped and dropped turns are lines appended to `counts.log`, one name a line. An
// append of a short line is atomic, so hooks running at once don't lose each other's counts.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CAPTURE_COUNTS } from "@metaphoriclabs/contract/capture";
import { isTurnKey, type Role, type TurnKey } from "./keys.ts";

export const SPOOL_DIR = "spool";
export const COUNTS_FILE = "counts.log";
/** Counts taken for a send that has not been answered yet. */
export const SENDING_SUFFIX = ".sending";

export const MAX_SPOOL_TURNS = 1_000;
export const MAX_SPOOL_BYTES = 10 * 1024 * 1024;
export const MAX_SPOOL_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A temporary file older than this was left by a run that was killed. */
const STALE_TEMP_MS = 60 * 1000;
/** counts.log stops growing here; counts past it are lost, never the turns. */
const MAX_COUNTS_BYTES = 1024 * 1024;

/** The counts the server reads (@metaphoriclabs/contract/capture), and the plugin's own. */
export const SENT_COUNTS = CAPTURE_COUNTS;
export const LOCAL_COUNTS = [
  "skipped_no_turn",
  "skipped_injected",
  "hook_errors",
  "send_conflicts",
] as const;
export type Count = (typeof SENT_COUNTS)[number] | (typeof LOCAL_COUNTS)[number];
const ALL_COUNTS: readonly Count[] = [...SENT_COUNTS, ...LOCAL_COUNTS];

function isCount(value: string): value is Count {
  return ALL_COUNTS.some((name) => name === value);
}

export interface SpooledTurn {
  readonly key: TurnKey;
  readonly role: Role;
  readonly text: string;
  /** When it was spooled, in milliseconds since the epoch. */
  readonly at: number;
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * The spool directory, made 0700 if it is missing. Refuses a directory that is a symlink,
 * which could point the spool somewhere the person didn't choose.
 */
function spoolDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: DIR_MODE });
  const dir = join(dataDir, SPOOL_DIR);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error("The spool is not a directory");
  if ((stat.mode & 0o777) !== DIR_MODE) chmodSync(dir, DIR_MODE);
  return dir;
}

/** Writes `text` to `path` whole: a new 0600 file, renamed over `path`. */
export function writeAtomic(path: string, text: string): void {
  const temp = join(dirname(path), `.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", FILE_MODE);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Adds one to the count `name`. */
export function count(dataDir: string, name: Count): void {
  mkdirSync(dataDir, { recursive: true, mode: DIR_MODE });
  const path = join(dataDir, COUNTS_FILE);
  // O_NOFOLLOW refuses a counts.log that is a symlink, which could append somewhere else.
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    FILE_MODE,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("counts.log is not a file");
    if (stat.size >= MAX_COUNTS_BYTES) return;
    writeSync(fd, `${name}\n`);
  } finally {
    closeSync(fd);
  }
}

/** The counts in one counts file, by name. Lines it doesn't know are ignored. */
export function tally(text: string): Partial<Record<Count, number>> {
  const counts: Partial<Record<Count, number>> = {};
  for (const line of text.split("\n")) {
    if (isCount(line)) counts[line] = (counts[line] ?? 0) + 1;
  }
  return counts;
}

function turnOf(text: string): SpooledTurn | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const key: unknown = Reflect.get(raw, "key");
  const role: unknown = Reflect.get(raw, "role");
  const body: unknown = Reflect.get(raw, "text");
  const at: unknown = Reflect.get(raw, "at");
  if (!isTurnKey(key)) return undefined;
  if (role !== "user" && role !== "assistant") return undefined;
  if (typeof body !== "string" || typeof at !== "number" || !Number.isFinite(at)) return undefined;
  return { key, role, text: body, at };
}

interface Entry {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly modified: number;
}

function entries(dir: string): { turns: Entry[]; temps: Entry[] } {
  const turns: Entry[] = [];
  const temps: Entry[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const entry = { name, path, size: stat.size, modified: stat.mtimeMs };
    if (name.endsWith(".tmp")) temps.push(entry);
    else if (name.endsWith(".json")) turns.push(entry);
  }
  return { turns, temps };
}

/** Removes what is past the spool's limits, oldest first, counting each turn dropped. */
export function enforceCaps(dataDir: string, now: number): void {
  const dir = spoolDir(dataDir);
  const { turns, temps } = entries(dir);
  for (const temp of temps) {
    if (now - temp.modified > STALE_TEMP_MS) rmSync(temp.path, { force: true });
  }
  turns.sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name));
  let bytes = turns.reduce((sum, entry) => sum + entry.size, 0);
  let left = turns.length;
  for (const entry of turns) {
    const expired = now - entry.modified > MAX_SPOOL_AGE_MS;
    if (!expired && left <= MAX_SPOOL_TURNS && bytes <= MAX_SPOOL_BYTES) break;
    rmSync(entry.path, { force: true });
    bytes -= entry.size;
    left -= 1;
    count(dataDir, "spool_dropped");
  }
}

/** Spools one side of a turn and keeps the spool within its limits. */
export function spool(dataDir: string, turn: SpooledTurn): void {
  const dir = spoolDir(dataDir);
  writeAtomic(join(dir, `${turn.key}.json`), JSON.stringify(turn));
  enforceCaps(dataDir, turn.at);
}

/** Every turn in the spool, oldest first and a prompt before its reply. Bad files are removed. */
export function spooled(dataDir: string): SpooledTurn[] {
  const dir = spoolDir(dataDir);
  const turns: SpooledTurn[] = [];
  for (const entry of entries(dir).turns) {
    let text: string;
    try {
      text = readFileSync(entry.path, "utf8");
    } catch {
      continue;
    }
    const turn = turnOf(text);
    if (turn === undefined || `${turn.key}.json` !== entry.name) {
      rmSync(entry.path, { force: true });
      continue;
    }
    turns.push(turn);
  }
  const order = (role: Role) => (role === "user" ? 0 : 1);
  return turns.sort((a, b) => a.at - b.at || order(a.role) - order(b.role));
}

/**
 * Removes each of `turns` from the spool only if its file still holds that very turn. A turn
 * spooled again under the same key while the batch was out (a reply that grew) is newer than
 * what the server answered for, so it stays and goes with the next send. The file is moved
 * aside before it is compared, so a turn spooled during the compare is never the one removed.
 */
export function unspoolSent(dataDir: string, turns: Iterable<SpooledTurn>): void {
  const dir = spoolDir(dataDir);
  for (const turn of turns) {
    if (!isTurnKey(turn.key)) continue;
    const path = join(dir, `${turn.key}.json`);
    const aside = join(dir, `.${randomBytes(8).toString("hex")}.sent.tmp`);
    try {
      renameSync(path, aside);
    } catch {
      continue;
    }
    let held: SpooledTurn | undefined;
    try {
      held = turnOf(readFileSync(aside, "utf8"));
    } catch {
      held = undefined;
    }
    const same =
      held !== undefined &&
      held.key === turn.key &&
      held.role === turn.role &&
      held.text === turn.text &&
      held.at === turn.at;
    if (!same) {
      try {
        // Never over a turn spooled since: that one is newer still.
        linkSync(aside, path);
      } catch {
        // A newer one is in place.
      }
    }
    rmSync(aside, { force: true });
  }
}

/**
 * Removes the turns spooled under `keys`, whatever they hold, and returns how many there were.
 * A forget-session runs this, under the sender lock, so no send has them out.
 */
export function dropKeys(dataDir: string, keys: Iterable<TurnKey>): number {
  const dir = spoolDir(dataDir);
  let dropped = 0;
  for (const key of keys) {
    if (!isTurnKey(key)) continue;
    try {
      unlinkSync(join(dir, `${key}.json`));
      dropped += 1;
    } catch {
      // Sent already, or never spooled.
    }
  }
  return dropped;
}

/**
 * Moves the counts so far aside for one send, and returns them with any left from sends that
 * were never answered. New counts go to a fresh counts.log meanwhile.
 */
export function takeCounts(dataDir: string): Partial<Record<Count, number>> {
  mkdirSync(dataDir, { recursive: true, mode: DIR_MODE });
  const current = join(dataDir, COUNTS_FILE);
  try {
    renameSync(current, join(dataDir, `counts.${randomBytes(8).toString("hex")}${SENDING_SUFFIX}`));
  } catch {
    // No counts since the last send.
  }
  const counts: Partial<Record<Count, number>> = {};
  for (const name of readdirSync(dataDir)) {
    if (!name.endsWith(SENDING_SUFFIX)) continue;
    const found = tally(readFileSync(join(dataDir, name), "utf8"));
    for (const count of ALL_COUNTS) {
      const value = found[count];
      if (value !== undefined) counts[count] = (counts[count] ?? 0) + value;
    }
  }
  return counts;
}

/** Forgets the counts taken for sends, once the server has them. */
export function clearSentCounts(dataDir: string): void {
  for (const name of readdirSync(dataDir)) {
    if (name.endsWith(SENDING_SUFFIX)) unlinkSync(join(dataDir, name));
  }
}

/** Deletes the spool and every count. Run when capture is turned off or the server says off. */
export function deleteSpool(dataDir: string): void {
  rmSync(join(dataDir, SPOOL_DIR), { recursive: true, force: true });
  rmSync(join(dataDir, COUNTS_FILE), { force: true });
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith(SENDING_SUFFIX)) rmSync(join(dataDir, name), { force: true });
  }
}
