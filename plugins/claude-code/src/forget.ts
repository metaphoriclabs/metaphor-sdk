// Forgetting one session's captured turns: what `/metaphor:capture forget-session` runs
// (docs/auto-capture-design.md, section 4).
//
// The session ledger (ledger.ts) lists the keys of every turn the session spooled. Under the
// sender lock, so no send has a turn out, the turns still waiting are deleted here, and every key
// is sent to POST /capture/forget, MAX_FORGET_KEYS a request. The server forgets only captured
// turns, and only in the person's own space: a key it never kept forgets nothing. A capture
// grant may forget after capture is off, so the person can still forget what was kept before.
//
// A key leaves the ledger only once the server has answered 202 for it. A forget stopped by a
// limit, a lost connection or a sign-in keeps the rest for the next forget-session. The answer
// names, as `dropped`, the turns the server had kept but not yet saved: it took them back, so
// they are never saved and never said to have failed. A server from before says none.

import type { Fetch } from "./http.ts";
import { request } from "./http.ts";
import { forgotten, takeKeys } from "./ledger.ts";
import { originOf, PRODUCTION_ORIGIN } from "./oauth.ts";
import type { SessionId } from "./payload.ts";
import { retryAfterOf } from "./send.ts";
import { readGrant, renew, takeLock } from "./sender.ts";
import { dropKeys } from "./spool.ts";
import type { GrantStore } from "./token-store.ts";

/** Where the server forgets captured turns, under the MCP host. */
export const FORGET_PATH = "/capture/forget";
/** The most keys one forget names (packages/shared/src/mcp-gate.ts, MAX_CAPTURE_FORGET_KEYS). */
export const MAX_FORGET_KEYS = 50;

/** How long a forget-session waits for a send under way to finish. */
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 250;
/** Refresh an access token this long before it ends. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** Why a forget-session stopped before every key was forgotten. */
export type ForgetStop =
  /** A send held the lock for longer than LOCK_WAIT_MS. */
  | "busy"
  /** No grant for this host, or the server no longer takes it. */
  | "signed-out"
  /** Where the grant is kept can't be read just now: a locked keychain. */
  | "unreadable"
  /** The server's limits on forgets: try again after `retryAfterMs`. */
  | "limited"
  /** The server or the network failed: try again soon. */
  | "unavailable"
  /** Any other refusal. */
  | "refused";

export interface ForgetResult {
  /** Keys the server answered for, less those it took back before they were saved. */
  readonly forgotten: number;
  /** Keys the server had kept but not yet saved, and took back: they are never saved. */
  readonly taken: number;
  /** Turns deleted here before they were sent. */
  readonly dropped: number;
  /** Keys left for the next forget-session. */
  readonly left: number;
  readonly stop?: ForgetStop;
  readonly retryAfterMs?: number;
}

export interface ForgetOptions {
  readonly dataDir: string;
  readonly session: SessionId;
  readonly store: GrantStore;
  readonly fetch?: Fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly origin?: string;
}

type Answer =
  | { kind: "forgotten"; taken: number }
  | { kind: "unauthorized" }
  | { kind: "limited"; retryAfterMs: number | undefined }
  | { kind: "unavailable"; retryAfterMs: number | undefined }
  | { kind: "refused" };

async function forgetBatch(
  fetchFn: Fetch,
  origin: string,
  accessToken: string,
  keys: readonly string[],
  now: number,
): Promise<Answer> {
  let answer: Awaited<ReturnType<typeof request>>;
  try {
    answer = await request(fetchFn, new URL(FORGET_PATH, origin), {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ keys }),
    });
  } catch {
    return { kind: "unavailable", retryAfterMs: undefined };
  }
  const retryAfterMs = retryAfterOf(answer.headers.get("retry-after"), now);
  if (answer.status === 202) return { kind: "forgotten", taken: takenOf(answer.json, keys) };
  if (answer.status === 401) return { kind: "unauthorized" };
  if (answer.status === 429) return { kind: "limited", retryAfterMs };
  if (answer.status === 408 || answer.status >= 500) return { kind: "unavailable", retryAfterMs };
  return { kind: "refused" };
}

/**
 * How many of `keys` the answer `json` names as taken back before they were saved. Only keys
 * this batch sent count, each once, so an answer can never say more were taken than were sent.
 */
function takenOf(json: unknown, keys: readonly string[]): number {
  if (typeof json !== "object" || json === null) return 0;
  const dropped: unknown = Reflect.get(json, "dropped");
  if (!Array.isArray(dropped)) return 0;
  const sent = new Set(keys);
  return new Set(dropped.filter((key): key is string => typeof key === "string" && sent.has(key)))
    .size;
}

/** Forgets `session`'s captured turns. A server's answer never makes it throw. */
export async function forgetSession(options: ForgetOptions): Promise<ForgetResult> {
  const { dataDir, session, store } = options;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchFn = options.fetch ?? fetch;
  const origin = originOf(options.origin ?? PRODUCTION_ORIGIN).origin;

  let lock = takeLock(dataDir, now());
  for (let waited = 0; lock === undefined && waited < LOCK_WAIT_MS; waited += LOCK_POLL_MS) {
    await sleep(LOCK_POLL_MS);
    lock = takeLock(dataDir, now());
  }
  if (lock === undefined) return { forgotten: 0, taken: 0, dropped: 0, left: 0, stop: "busy" };

  try {
    const keys = takeKeys(dataDir, session);
    const dropped = dropKeys(dataDir, keys);
    let done = 0;
    let taken = 0;
    const stopped = (stop: ForgetStop, retryAfterMs?: number): ForgetResult => ({
      forgotten: done - taken,
      taken,
      dropped,
      left: keys.length - done,
      stop,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
    if (keys.length === 0) return { forgotten: 0, taken: 0, dropped, left: 0 };

    const kept = await readGrant(store, now());
    if (kept === "unreadable") return stopped("unreadable");
    if (kept === undefined || kept.origin !== origin) return stopped("signed-out");
    let grant = kept;
    let refreshed = false;

    while (done < keys.length) {
      if (!lock.held()) return stopped("busy");
      lock.touch(now());
      if (grant.accessExpiresAt - EXPIRY_MARGIN_MS <= now()) {
        const renewed = await renew(fetchFn, store, grant, now(), origin);
        if (renewed === "signed-out") return stopped("signed-out");
        if (renewed === "retry") return stopped("unavailable");
        grant = renewed.grant;
        refreshed = true;
      }
      const batch = keys.slice(done, done + MAX_FORGET_KEYS);
      const answer = await forgetBatch(fetchFn, origin, grant.accessToken, batch, now());
      switch (answer.kind) {
        case "forgotten":
          forgotten(dataDir, session, batch);
          done += batch.length;
          taken += answer.taken;
          refreshed = false;
          continue;
        case "unauthorized": {
          // Refreshed once for this batch already: the sign-in is over.
          if (refreshed) return stopped("signed-out");
          const renewed = await renew(fetchFn, store, grant, now(), origin);
          if (renewed === "signed-out") return stopped("signed-out");
          if (renewed === "retry") return stopped("unavailable");
          grant = renewed.grant;
          refreshed = true;
          continue;
        }
        case "limited":
          return stopped("limited", answer.retryAfterMs);
        case "unavailable":
          return stopped("unavailable", answer.retryAfterMs);
        case "refused":
          return stopped("refused");
      }
    }
    return { forgotten: done - taken, taken, dropped, left: 0 };
  } finally {
    lock.release();
  }
}
