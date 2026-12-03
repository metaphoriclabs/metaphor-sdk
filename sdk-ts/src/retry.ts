// When the client sends a call again, and how long it waits first.

/**
 * The longest the client sleeps on a `Retry-After`, as the contract's `ErrorCode` asks of an
 * SDK. Past it, the call returns its error with the wait, so the caller decides.
 */
export const MAX_RETRY_AFTER_SECONDS = 60;

/** The first wait after a failure that names none, and the longest such wait. */
const BACKOFF_FIRST_MS = 500;
const BACKOFF_MAX_MS = 8000;

const IMF_FIXDATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * The seconds a `Retry-After` header asks for: whole seconds, or an HTTP date counted from
 * `now`. Null for no header or one that is neither, so a broken header never means "now".
 */
export function retryAfterOf(header: string | null, now: number): number | null {
  if (header === null) return null;
  const text = header.trim();
  if (/^\d+$/.test(text)) {
    // Past what a number holds is still a wait, and longer than any the client sleeps on.
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : Number.MAX_SAFE_INTEGER;
  }
  // Only the one date form HTTP sends (IMF-fixdate, always GMT). Date.parse takes much else,
  // such as "Fri, 1" or a local time, and reads it as a time already past: "send now".
  if (!IMF_FIXDATE.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * The wait before send `attempt + 1` when the answer named none: it doubles from half a second
 * to 8, and each wait falls at random in the upper half of its step, so clients that failed
 * together do not all come back at once.
 */
export function backoffMs(attempt: number, random: () => number): number {
  const step = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** attempt);
  return Math.floor(step / 2 + random() * (step / 2));
}

/** Statuses a gateway in front of the API can answer with when the API was not reached. */
const GATEWAY = new Set([502, 504]);

/** How the client treats one answer that is not a success. */
export type Next =
  | { readonly kind: "stop" }
  | { readonly kind: "wait"; readonly ms: number }
  | { readonly kind: "back-off" };

/**
 * What to do after a refusal. A call is sent again only when it is safe to send twice: a read,
 * or a write the API knows again by its source ID or idempotency key (`idempotent`).
 *
 * - A 429 or 503 with `Retry-After` did nothing: wait that long, unless it is over 60 seconds.
 * - A 429 with no `Retry-After`, as `open-forgets`, will not clear soon: stop.
 * - A 500, a 503 with no wait, or a gateway's 502 or 504: back off and send again.
 * - Anything else will answer the same: stop.
 */
export function nextAfter(status: number, retryAfter: number | null, idempotent: boolean): Next {
  if (!idempotent) return { kind: "stop" };
  if ((status === 429 || status === 503) && retryAfter !== null) {
    return retryAfter > MAX_RETRY_AFTER_SECONDS
      ? { kind: "stop" }
      : { kind: "wait", ms: retryAfter * 1000 };
  }
  if (status === 500 || status === 503 || GATEWAY.has(status)) return { kind: "back-off" };
  return { kind: "stop" };
}
