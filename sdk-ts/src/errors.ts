// The errors a call can reject with. Each is a class, so a caller can tell them apart with
// `instanceof` and read typed fields instead of parsing a message.
//
// No error holds the API key, the acting user's ID, or a request or answer body: errors are
// logged, and what they hold is then out of the caller's hands.

import type { ErrorCode, Forget } from "@metaphoriclabs/contract";

/** Every error a call made through the client rejects with, apart from the caller's own abort. */
export class MetaphorError extends Error {
  override name = "MetaphorError";
}

/** What `MetaphorApiError` carries beyond its status, code and message. */
export interface ApiErrorDetails {
  readonly retryAfter: number | null;
  readonly freesAt: string | null;
  readonly limit: string | null;
  readonly forget: Forget | null;
}

/**
 * The API answered and refused the call. `code` is one of the contract's `ErrorCode`s, a code
 * added since, or `unknown` when the answer was not the API's own (as from a proxy in front of
 * it). Branch on `code` where you know it, and on `status` where you do not.
 */
export class MetaphorApiError extends MetaphorError {
  override name = "MetaphorApiError";
  readonly status: number;
  readonly code: ErrorCode | "unknown" | (string & {});
  /**
   * The seconds the API asked to wait before sending the call again, from `Retry-After`. The
   * client has already waited it out where it could; a wait it returns is over 60 seconds, or
   * the last of its retries.
   */
  readonly retryAfter: number | null;
  /** `open-forgets`: when the earliest open forget's undo window ends. */
  readonly freesAt: string | null;
  /** `rate-limited`: which limit was met, such as `forgets-per-hour`. Null for the per-minute ones. */
  readonly limit: string | null;
  /** `forget-undone`: the forget its idempotency key was first sent with, which was undone. */
  readonly forget: Forget | null;

  constructor(status: number, code: string, message: string, details: ApiErrorDetails) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = details.retryAfter;
    this.freesAt = details.freesAt;
    this.limit = details.limit;
    this.forget = details.forget;
  }
}

/**
 * No answer came: the network failed, the connection dropped, or the API did not answer within
 * `timeoutMs`. A write may still have been kept. The client sends a write again with its source
 * ID, and a forget with its idempotency key, so sending it again yourself the same way is safe.
 *
 * `cause` says what the fetch reported: each error's name, message and code, with the key taken
 * out. It is never the fetch's own error, which may hold the request and its headers.
 */
export class MetaphorConnectionError extends MetaphorError {
  override name = "MetaphorConnectionError";
  readonly timedOut: boolean;

  constructor(message: string, timedOut: boolean, cause: unknown) {
    super(message, { cause });
    this.timedOut = timedOut;
  }
}

/**
 * The API answered with success, but the answer was not the shape the contract gives. Nothing
 * of the answer is kept on the error.
 */
export class MetaphorResponseError extends MetaphorError {
  override name = "MetaphorResponseError";
  readonly status: number;

  constructor(status: number) {
    super(`The API answered ${status}, but not in the shape the contract gives.`);
    this.status = status;
  }
}
