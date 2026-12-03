// The sender's run loop: the detached process the Stop and SessionEnd hooks start
// (docs/auto-capture-design.md, section 2). It sends the spool, a batch at a time, then exits.
//
// - One at a time, under a lock file in the data directory (see takeLock). The token is
//   refreshed only while the lock is held, since two refreshes of one refresh token make the
//   server revoke the whole grant.
// - No request unless capture is on, not paused, and signed in. Capture off deletes the spool,
//   with no request at all. The grant stays: only the person's off command revokes it, and it
//   can still forget turns kept before (forget.ts).
// - A network failure, a 408, a 5xx or an answer that covers none of the turns sent waits with
//   exponential backoff and full jitter, capped at MAX_BACKOFF_MS. A 429 or 503 with Retry-After
//   waits as long as it says, up to an hour. The wait is kept in `send-state.json`, so a sender
//   started before it is over exits without a request. A wait that fits in what is left of
//   MAX_RUN_MS is slept in this run. No run makes more than MAX_REQUESTS_PER_RUN requests.
// - 401 refreshes the token once and sends again. A second 401 stops the run.
// - 403 `capture-off` turns capture off: the controls say off, the spool is deleted, and a
//   marker says the server turned it off (SERVER_OFF_FILE). The grant stays, so the person can
//   still forget the session's turns; the server lets a capture-off grant forget and nothing else.
// - A refresh token the server no longer takes turns capture off and deletes the grant. No
//   token, no capture: turns spooled while signed out would go to whoever signs in next.
// - A grant that is kept but can't be read just now (a locked keychain) backs off and changes
//   nothing: only a place that surely holds no grant means signed out.
//
// It logs only event names and numbers. The Log type takes nothing else, so a token, a key or
// a turn's text can't reach it.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { turnOff } from "./capture.ts";
import type { Fetch } from "./http.ts";
import { pruneLedgers } from "./ledger.ts";
import { originOf, PRODUCTION_ORIGIN, refresh } from "./oauth.ts";
import { type CaptureConfig, readConfig } from "./policy.ts";
import { flush, httpSender, type SendAnswer } from "./send.ts";
import { deleteSpool, spooled, writeAtomic } from "./spool.ts";
import {
  type Grant,
  GrantNotKeptError,
  type GrantStore,
  GrantUnreadableError,
} from "./token-store.ts";

export const LOCK_FILE = "send.lock";
export const STATE_FILE = "send-state.json";
/** Present once the server answered capture-off: the person's setting or the owner's off. */
export const SERVER_OFF_FILE = "server-off";

/** The longest one sender runs. Turns left over go with the next. */
export const MAX_RUN_MS = 2 * 60 * 1000;
/** A lock not touched for this long was left by a sender that died. */
export const LOCK_STALE_MS = MAX_RUN_MS + 60 * 1000;
/** The most requests to /capture in one run. A full spool takes 50 batches. */
export const MAX_REQUESTS_PER_RUN = 60;
/** The shortest wait before a retry, and the longest backoff. */
export const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 15 * 60 * 1000;
/** Refresh an access token this long before it ends. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** Event names and counts. Nothing else can be logged. */
export type Log = (event: string, counts?: Readonly<Record<string, number>>) => void;

export type RunOutcome =
  | "locked"
  | "off"
  | "paused"
  | "waiting"
  | "signed-out"
  | "sent"
  | "capture-off"
  | "unauthorized"
  | "stopped"
  | "capped"
  | "out-of-time"
  | "unreadable";

export interface RunOptions {
  readonly dataDir: string;
  readonly store: GrantStore;
  readonly fetch?: Fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly log?: Log;
  /** The MCP host this plugin is set up for. Turns go there and nowhere else. */
  readonly origin?: string;
}

/**
 * The wait before retry number `failures` (1 for the first): exponential from BASE_BACKOFF_MS,
 * capped at MAX_BACKOFF_MS, with full jitter so many machines don't retry in step.
 */
export function backoffMs(failures: number, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 30);
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
  // Never under the base, so bad luck in the jitter can't make a run hammer the server.
  return Math.max(BASE_BACKOFF_MS, Math.floor(random() * ceiling));
}

/** The wait after a failed send: Retry-After when the server gave one, else the backoff. */
export function retryWait(
  failures: number,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number {
  if (retryAfterMs === undefined) return backoffMs(failures, random);
  return Math.max(retryAfterMs, BASE_BACKOFF_MS);
}

interface SendState {
  readonly failures: number;
  /** No request before this, in milliseconds since the epoch. */
  readonly notBefore: number;
}

const FRESH: SendState = { failures: 0, notBefore: 0 };

export function readState(dataDir: string): SendState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, STATE_FILE), "utf8"));
  } catch {
    return FRESH;
  }
  if (typeof raw !== "object" || raw === null) return FRESH;
  const failures: unknown = Reflect.get(raw, "failures");
  const notBefore: unknown = Reflect.get(raw, "notBefore");
  if (typeof failures !== "number" || !Number.isSafeInteger(failures) || failures < 0) {
    return FRESH;
  }
  if (typeof notBefore !== "number" || !Number.isFinite(notBefore)) return FRESH;
  return { failures, notBefore };
}

function writeState(dataDir: string, state: SendState): void {
  writeAtomic(join(dataDir, STATE_FILE), JSON.stringify(state));
}

// --- The lock ---------------------------------------------------------------------------------

/** A held sender lock. */
export interface Lock {
  /** Whether the lock file is still this sender's. Checked before every request. */
  held(): boolean;
  /** Marks the lock as in use at `now`, so no one takes it over as stale. */
  touch(now: number): void;
  release(): void;
}

/** A lock file as read through one open file: its text, inode and last touch. */
interface LockFile {
  text: string;
  ino: number;
  touched: number;
}

/** Reads the lock file at `path`, or undefined when there is none (or it is a link). */
function readLock(path: string): LockFile | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    const text = stats.isFile() ? readFileSync(fd, "utf8") : "";
    return { text, ino: stats.ino, touched: stats.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/**
 * Makes a file at `path` holding `text`, or returns false when one is there already. The text
 * is written to a file of this sender's own first and then linked into place, so no one ever
 * reads the lock half written.
 */
function makeWith(path: string, text: string, id: string): boolean {
  const own = `${path}.${id}`;
  try {
    writeFileSync(own, text, { mode: 0o600, flag: "wx" });
    linkSync(own, path);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(own, { force: true });
  }
}

/** Whether process `pid` is running. EPERM means it runs as someone else. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, "code") === "EPERM";
  }
}

/** Whether `lock` was left by a dead sender: untouched for too long, or its process gone. */
function stale(lock: LockFile, now: number): boolean {
  if (now - lock.touched > LOCK_STALE_MS) return true;
  let pid: unknown;
  try {
    const raw: unknown = JSON.parse(lock.text);
    pid = typeof raw === "object" && raw !== null ? Reflect.get(raw, "pid") : undefined;
  } catch {
    // Not a lock this sender wrote: only age can make it stale.
    return false;
  }
  return Number.isSafeInteger(pid) && typeof pid === "number" && pid > 0 && !running(pid);
}

/**
 * A takeover guard older than this was left by a sender that died while holding it, which
 * takes a crash in the few microseconds the guard is held.
 */
const GUARD_STALE_MS = 10_000;

/**
 * Removes the stale lock `seen` from `path`, one sender at a time: under a guard file made
 * like the lock, it moves the lock aside only if it is still the same file, and puts back a
 * lock that changed in the meantime. Returns false when another sender is taking it over.
 */
function removeStale(path: string, seen: LockFile, id: string): boolean {
  const guard = `${path}.takeover`;
  const left = readLock(guard);
  if (left !== undefined && Date.now() - left.touched > GUARD_STALE_MS) {
    rmSync(guard, { force: true });
  }
  if (!makeWith(guard, id, `${id}.guard`)) return false;
  const aside = `${path}.${id}.aside`;
  try {
    const current = readLock(path);
    if (current === undefined) return true;
    if (current.ino !== seen.ino || current.text !== seen.text) return false;
    renameSync(path, aside);
    // Only its owner removes a lock otherwise, so this is still `seen` unless the owner woke.
    if (readLock(aside)?.ino === seen.ino) return true;
    try {
      // A hard link puts it back only if no lock has been made since, never over one.
      linkSync(aside, path);
    } catch {
      // A new lock was made in the gap; the owner of the moved one sees it lost.
    }
    return false;
  } catch {
    return false;
  } finally {
    rmSync(aside, { force: true });
    rmSync(guard, { force: true });
  }
}

/**
 * Takes the sender lock, or returns undefined when a live sender holds it. The lock is a file
 * holding a random id and this process's pid. One not touched for LOCK_STALE_MS, or whose
 * process has exited, is taken over through removeStale.
 */
export function takeLock(dataDir: string, now: number): Lock | undefined {
  const path = join(dataDir, LOCK_FILE);
  const id = randomBytes(16).toString("hex");
  const record = JSON.stringify({ id, pid: process.pid });
  const lock: Lock = {
    held: () => readLock(path)?.text === record,
    touch(at) {
      if (lock.held()) utimesSync(path, new Date(at), new Date(at));
    },
    release() {
      // Only our own: a lock taken over as stale is another sender's now.
      if (lock.held()) rmSync(path, { force: true });
    },
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (makeWith(path, record, id)) {
      lock.touch(now);
      return lock.held() ? lock : undefined;
    }
    const seen = readLock(path);
    if (seen === undefined) continue;
    if (!stale(seen, now)) return undefined;
    if (!removeStale(path, seen, id)) return undefined;
  }
  return undefined;
}

// --- The run ----------------------------------------------------------------------------------

function paused(config: CaptureConfig, now: number): boolean {
  return config.pausedUntil !== undefined && config.pausedUntil > now;
}

/** Signed out: the controls say off, and the spool, backoff and grant are deleted. */
async function captureOff(dataDir: string, store: GrantStore): Promise<void> {
  turnOff(dataDir);
  rmSync(join(dataDir, STATE_FILE), { force: true });
  await store.remove();
}

/** The server said off: the controls say off and the spool and backoff go. The grant stays. */
function serverOff(dataDir: string): void {
  turnOff(dataDir);
  rmSync(join(dataDir, STATE_FILE), { force: true });
  writeAtomic(join(dataDir, SERVER_OFF_FILE), "");
}

/** The kept grant, or `unreadable` when where it is kept can't be read just now. */
export async function readGrant(
  store: GrantStore,
  now: number,
): Promise<Grant | undefined | "unreadable"> {
  try {
    return await store.read(now);
  } catch (error) {
    if (error instanceof GrantUnreadableError) return "unreadable";
    throw error;
  }
}

/**
 * Swaps the grant's refresh token for new tokens, under the lock. The kept grant is read again
 * first, so a newer one (a sign-in since this run began) is used rather than refreshed over.
 * The server rotates refresh tokens, so the new grant is kept the moment it comes back, before
 * it is used and whether or not this run goes on.
 */
export async function renew(
  fetchFn: Fetch,
  store: GrantStore,
  grant: Grant,
  now: number,
  origin: string,
): Promise<{ grant: Grant; fresh: boolean } | "signed-out" | "retry"> {
  const kept = await readGrant(store, now);
  if (kept === "unreadable") return "retry";
  if (kept === undefined || kept.origin !== origin) return "signed-out";
  if (kept.refreshToken !== grant.refreshToken && kept.accessExpiresAt > now + EXPIRY_MARGIN_MS) {
    return { grant: kept, fresh: false };
  }
  const result = await refresh(fetchFn, kept, now);
  switch (result.kind) {
    case "refreshed":
      try {
        await store.write(result.grant);
      } catch (error) {
        // Locked since the read: the old refresh token is spent, so this run uses the new one
        // while it can, and the next must sign in again.
        if (!(error instanceof GrantNotKeptError)) throw error;
      }
      return { grant: result.grant, fresh: true };
    case "signed-out":
      return "signed-out";
    case "retry":
      return "retry";
  }
}

/** Sends what is spooled, as one run. A server's answer never makes it throw. */
export async function runSender(options: RunOptions): Promise<RunOutcome> {
  const { dataDir, store } = options;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const log: Log = options.log ?? (() => {});
  const fetchFn = options.fetch ?? fetch;
  const origin = originOf(options.origin ?? PRODUCTION_ORIGIN).origin;

  pruneLedgers(dataDir, now());
  if (!readConfig(dataDir).on) {
    // Off removes what is spooled, with no request. The off command revokes the grant.
    deleteSpool(dataDir);
    return "off";
  }

  const lock = takeLock(dataDir, now());
  if (lock === undefined) return "locked";
  const started = now();
  try {
    const kept = await readGrant(store, now());
    if (kept === "unreadable") {
      // A locked keychain, say: maybe signed in, so the grant and the controls stay as they are.
      const failures = readState(dataDir).failures + 1;
      writeState(dataDir, { failures, notBefore: now() + backoffMs(failures, random) });
      log("sender.grant_unreadable", { failures });
      return "unreadable";
    }
    let grant = kept;
    if (grant === undefined || grant.origin !== origin) {
      // On with no grant: nothing spooled may go to whoever signs in next. A grant for another
      // host is refused the same way: the turns go only to the host this plugin is set up for.
      await captureOff(dataDir, store);
      return "signed-out";
    }
    // Whether `grant` came from a refresh this run: a 401 for it means the sign-in is over.
    let fresh = false;
    let refreshedFor401 = false;
    const backOff = (failures: number, event: string) => {
      writeState(dataDir, { failures, notBefore: now() + backoffMs(failures, random) });
      log(event, { failures });
    };
    let sent = 0;
    let requests = 0;

    for (;;) {
      if (now() - started > MAX_RUN_MS) return "out-of-time";
      if (!lock.held()) return "locked";
      lock.touch(now());
      // Capture can be turned off or paused while a run goes on.
      const config = readConfig(dataDir);
      if (!config.on) {
        deleteSpool(dataDir);
        return "off";
      }
      if (paused(config, now())) return "paused";
      const state = readState(dataDir);
      if (state.notBefore > now()) {
        const wait = state.notBefore - now();
        if (now() - started + wait > MAX_RUN_MS) return "waiting";
        await sleep(wait);
        continue;
      }
      if (spooled(dataDir).length === 0) return "sent";
      if (requests >= MAX_REQUESTS_PER_RUN) {
        log("sender.capped", { sent, requests });
        return "capped";
      }

      if (grant.accessExpiresAt - EXPIRY_MARGIN_MS <= now()) {
        const renewed = await renew(fetchFn, store, grant, now(), origin);
        if (renewed === "signed-out") {
          await captureOff(dataDir, store);
          log("sender.signed_out", { sent });
          return "signed-out";
        }
        if (renewed === "retry") {
          backOff(state.failures + 1, "sender.refresh_retry");
          continue;
        }
        // Sent with even if it is short-lived: refreshing again at once would loop.
        grant = renewed.grant;
        fresh = renewed.fresh;
      }

      const http = httpSender({
        origin,
        accessToken: grant.accessToken,
        fetch: fetchFn,
        now,
      });
      let last: SendAnswer | undefined;
      const outcome = await flush(dataDir, {
        async send(body) {
          requests += 1;
          last = await http.send(body);
          return last;
        },
      });
      switch (outcome) {
        case "empty":
          return "sent";
        case "answered":
        case "refused":
          sent += 1;
          if (state.failures > 0 || state.notBefore > 0) writeState(dataDir, FRESH);
          refreshedFor401 = false;
          fresh = false;
          continue;
        case "capture-off":
          serverOff(dataDir);
          log("sender.capture_off", { sent });
          return "capture-off";
        case "unauthorized": {
          if (fresh) {
            // Refused with tokens the server just issued: the sign-in is over.
            await captureOff(dataDir, store);
            log("sender.signed_out", { sent });
            return "signed-out";
          }
          if (refreshedFor401) {
            backOff(state.failures + 1, "sender.unauthorized");
            return "unauthorized";
          }
          refreshedFor401 = true;
          if (!lock.held()) return "locked";
          const renewed = await renew(fetchFn, store, grant, now(), origin);
          if (renewed === "signed-out") {
            await captureOff(dataDir, store);
            log("sender.signed_out", { sent });
            return "signed-out";
          }
          if (renewed === "retry") {
            backOff(state.failures + 1, "sender.unauthorized");
            return "unauthorized";
          }
          grant = renewed.grant;
          fresh = renewed.fresh;
          continue;
        }
        case "stop":
          // A 403 that isn't capture-off, say: every hook would ask again at once otherwise.
          backOff(state.failures + 1, "sender.stopped");
          return "stopped";
        case "retry": {
          const failures = state.failures + 1;
          const answer: SendAnswer | undefined = last;
          const retryAfterMs = answer?.kind === "retry" ? answer.retryAfterMs : undefined;
          const wait = retryWait(failures, retryAfterMs, random);
          writeState(dataDir, { failures, notBefore: now() + wait });
          log("sender.retry", { failures, waitMs: wait });
          continue;
        }
      }
    }
  } finally {
    lock.release();
  }
}
