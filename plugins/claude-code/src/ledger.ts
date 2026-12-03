// The session ledger: which turn keys each session spooled, so `/metaphor:capture forget-session`
// can forget one session's captured turns by key (docs/auto-capture-design.md, section 4).
//
// One file per session, `sessions/<hash>.log`, one turn key a line. The file is named by a
// SHA-256 of the session ID, so a path never carries the ID itself. A key is a UUIDv5 and holds
// nothing of the text (keys.ts). A key is written when its turn is spooled, whether or not it
// reaches the server: forgetting a key the server never kept forgets nothing.
//
// An append of a short line is atomic, as counts.log is, so hooks running at once don't lose
// each other's keys. A forget moves a ledger aside before it reads it (takeKeys). Files are 0600
// in a 0700 directory. A ledger not written for 30 days is deleted, and turning capture off
// deletes them all. A 403 `capture-off` keeps them, since the grant can still forget what was
// kept before the off.

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isTurnKey, type TurnKey } from "./keys.ts";
import type { SessionId } from "./payload.ts";
import { writeAtomic } from "./spool.ts";

export const LEDGER_DIR = "sessions";
/** A ledger not written for this long is deleted. */
export const LEDGER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** One ledger stops growing here: about 27,000 keys. Keys past it can't be forgotten by session. */
const MAX_LEDGER_BYTES = 1024 * 1024;

/** Keys taken by a forget-session that has not finished. */
const TAKING_SUFFIX = ".taking";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function ledgerDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: DIR_MODE });
  const dir = join(dataDir, LEDGER_DIR);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error("The ledger is not a directory");
  if ((stat.mode & 0o777) !== DIR_MODE) chmodSync(dir, DIR_MODE);
  return dir;
}

function fileOf(session: SessionId): string {
  return `${createHash("sha256").update(session, "utf8").digest("hex")}.log`;
}

/** Notes that `session` spooled the turn `key`. */
export function record(dataDir: string, session: SessionId, key: TurnKey): void {
  const path = join(ledgerDir(dataDir), fileOf(session));
  // O_NOFOLLOW refuses a ledger that is a symlink, which could append somewhere else.
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    FILE_MODE,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("A ledger is not a file");
    if (stat.size >= MAX_LEDGER_BYTES) return;
    writeSync(fd, `${key}\n`);
  } finally {
    closeSync(fd);
  }
}

function keysIn(path: string): TurnKey[] {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) return [];
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const keys = new Set<TurnKey>();
  for (const line of text.split("\n")) if (isTurnKey(line)) keys.add(line);
  return [...keys];
}

/**
 * Takes `session`'s ledger for a forget, and returns its keys, each once. The ledger is moved
 * aside first, so a hook that spools meanwhile starts a new one and no key is lost. Keys taken by
 * a forget that never finished are taken again. Only the holder of the sender lock calls this.
 */
export function takeKeys(dataDir: string, session: SessionId): TurnKey[] {
  const dir = ledgerDir(dataDir);
  const name = fileOf(session);
  const taking = join(dir, `${name}${TAKING_SUFFIX}`);
  const part = join(dir, `.${randomBytes(8).toString("hex")}.part`);
  try {
    renameSync(join(dir, name), part);
  } catch {
    // Nothing spooled since the last take.
  }
  const keys = new Set([...keysIn(taking), ...keysIn(part)]);
  if (keys.size === 0) {
    rmSync(part, { force: true });
    rmSync(taking, { force: true });
    return [];
  }
  writeAtomic(taking, [...keys].map((key) => `${key}\n`).join(""));
  rmSync(part, { force: true });
  return [...keys];
}

/** Takes `forgotten` out of the keys taken for `session`'s forget; the file goes once empty. */
export function forgotten(dataDir: string, session: SessionId, keys: Iterable<TurnKey>): void {
  const taking = join(ledgerDir(dataDir), `${fileOf(session)}${TAKING_SUFFIX}`);
  const gone = new Set(keys);
  const left = keysIn(taking).filter((key) => !gone.has(key));
  if (left.length === 0) rmSync(taking, { force: true });
  else writeAtomic(taking, left.map((key) => `${key}\n`).join(""));
}

/** How many keys `session` has to forget, taken or not. */
export function countKeys(dataDir: string, session: SessionId): number {
  const dir = join(dataDir, LEDGER_DIR);
  const name = fileOf(session);
  return new Set([...keysIn(join(dir, name)), ...keysIn(join(dir, `${name}${TAKING_SUFFIX}`))])
    .size;
}

/** Deletes every ledger not written for LEDGER_MAX_AGE_MS. */
export function pruneLedgers(dataDir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(join(dataDir, LEDGER_DIR));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dataDir, LEDGER_DIR, name);
    try {
      if (now - lstatSync(path).mtimeMs > LEDGER_MAX_AGE_MS) rmSync(path, { force: true });
    } catch {
      // Gone already.
    }
  }
}

/** Deletes every ledger. Run when the person turns capture off. */
export function deleteLedgers(dataDir: string): void {
  rmSync(join(dataDir, LEDGER_DIR), { recursive: true, force: true });
}
