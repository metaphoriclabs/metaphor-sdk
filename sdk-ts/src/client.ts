// The client: one typed method for each public route of the Metaphor API, each sent through
// one loop that waits out what the API asks and sends a call again only when that is safe.
//
// The API key is checked once, kept in this closure and sent only in the Authorization header.
// It is never a property of the client, never in an error, and never logged: nothing here logs.

import {
  ACTING_USER_HEADER,
  ApiError,
  type ApiKeyList,
  ApiKeyList as ApiKeyListSchema,
  type CreateApiKey,
  type Forget,
  type ForgetRequest,
  Forget as ForgetSchema,
  ForgetsPerHourError,
  ForgetUndoneError,
  type Health,
  Health as HealthSchema,
  IDEMPOTENCY_KEY_HEADER,
  type Memory,
  type MemoryList,
  MemoryList as MemoryListSchema,
  Memory as MemorySchema,
  type NewApiKey,
  NewApiKey as NewApiKeySchema,
  OpenForgetsError,
  type Recall,
  type RecallRequest,
  Recall as RecallSchema,
  SpaceId,
  UserId,
  type WriteMemory,
  type WrittenMemory,
  WrittenMemory as WrittenMemorySchema,
} from "@metaphoriclabs/contract";
import { MetaphorApiError, MetaphorConnectionError, MetaphorResponseError } from "./errors.ts";
import { backoffMs, nextAfter, retryAfterOf } from "./retry.ts";

/** The production API. */
export const DEFAULT_BASE_URL = "https://api.metaphorlabs.io";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_INTERVAL_MS = 1000;

/** What an API key and an idempotency key may hold: visible ASCII, as a header carries it. */
const VISIBLE = /^[\x21-\x7e]+$/;
const KEY_MAX = 1024;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/** The longest API message an error keeps, so a broken proxy cannot fill a log. */
const MESSAGE_MAX = 1000;
const CODE_MAX = 64;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ClientOptions {
  /** Your API key. It is sent only as `Authorization: Bearer <key>` and is never read from the environment. */
  apiKey: string;
  /** The API's address. Defaults to https://api.metaphorlabs.io. Plain `http` is taken only on this machine. */
  baseUrl?: string;
  /**
   * The user each space call acts for, sent as the `metaphor-user` header. A key of your own
   * server must name one; a key held to a user may leave it out. A call can name another.
   */
  user?: string;
  /** The space each space call reaches. Defaults to `personal`. A call can name another. */
  space?: string;
  /** How many times a call is sent again after the first, where that is safe. Defaults to 3; 0 to 10. */
  maxRetries?: number;
  /** How long one send waits for its whole answer, in milliseconds. Defaults to 60,000. */
  timeoutMs?: number;
  /** The `fetch` to send with. Defaults to the platform's. */
  fetch?: typeof fetch;
}

/** What any call can take. */
export interface CallOptions {
  /** Stops the call, and any wait before a retry, at once. The call rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** What a call on a space can take. */
export interface SpaceCallOptions extends CallOptions {
  /** The space to reach, in place of the client's. */
  space?: string;
  /** The user to act for, in place of the client's. */
  user?: string;
}

export interface ForgetOptions extends SpaceCallOptions {
  /**
   * Makes the forget the same forget however often it is sent. Left out, the client makes a new
   * UUID for the call and sends it with every retry of that call.
   */
  idempotencyKey?: string;
}

export interface WaitOptions extends SpaceCallOptions {
  /** How long to keep asking, in milliseconds. Defaults to 60,000. */
  timeoutMs?: number;
  /** How long to wait between asks, in milliseconds. Defaults to 1,000. */
  intervalMs?: number;
}

/** A memory to write. Without a `source`, the client names one: `api`, with a new UUID. */
export type RememberInput = Omit<WriteMemory, "source"> & { source?: WriteMemory["source"] };

export interface ListMemoriesQuery {
  /** The `next` of the page before. */
  after?: string;
  /** 1 to 100. The API's default is 50. */
  limit?: number;
  /** Only this agent's memories, such as `claude-code`. */
  agent?: string;
}

export interface Client {
  /** Whether the API is up. Sends no key. */
  health(options?: CallOptions): Promise<Health>;
  /**
   * Keeps a memory. The API answers 202 once it holds it, before it is written: read it with
   * `memories.get` or `memories.waitUntilWritten` to know it was.
   */
  remember(input: string | RememberInput, options?: SpaceCallOptions): Promise<WrittenMemory>;
  /** The lines of context a question gets from the space. */
  recall(input: string | RecallRequest, options?: SpaceCallOptions): Promise<Recall>;
  /** Forgets memories, by ID or by source. It can be undone until the forget's `undo_until`. */
  forget(input: ForgetRequest, options?: ForgetOptions): Promise<Forget>;
  memories: {
    list(query?: ListMemoriesQuery, options?: SpaceCallOptions): Promise<MemoryList>;
    /**
     * Reads one memory. One the space has not written yet rejects with code `not-ready`; one
     * it could not write in 24 hours rejects with `not-saved`, and should be written again.
     */
    get(memoryId: string, options?: SpaceCallOptions): Promise<Memory>;
    /**
     * Reads a memory until it is written, for up to `timeoutMs`. Rejects with `not-saved` at
     * once. Nothing runs past the deadline: no send, and no wait the API asks for. At the
     * deadline it rejects with the last refusal, or a timed-out `MetaphorConnectionError`.
     */
    waitUntilWritten(memoryId: string, options?: WaitOptions): Promise<Memory>;
  };
  forgets: {
    get(forgetId: string, options?: SpaceCallOptions): Promise<Forget>;
    undo(forgetId: string, options?: SpaceCallOptions): Promise<Forget>;
  };
  keys: {
    /** Makes a key. It is never sent twice, since a second send would make a second key. */
    create(input: CreateApiKey, options?: CallOptions): Promise<NewApiKey>;
    list(options?: CallOptions): Promise<ApiKeyList>;
    revoke(keyId: string, options?: CallOptions): Promise<void>;
  };
}

/** How the client waits. Tests pass their own, so no test really sleeps. */
export interface Waits {
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  random(): number;
  now?(): number;
}

/** A contract schema, as far as the client reads one. */
interface Parser<T> {
  safeParse(
    data: unknown,
  ): { readonly success: true; readonly data: T } | { readonly success: false };
}

interface Call {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: URLSearchParams;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  /** Whether the route needs the API key. Only `/health` does not. */
  readonly keyed: boolean;
  /** Whether sending the call twice does what sending it once does. */
  readonly idempotent: boolean;
  readonly signal: AbortSignal | undefined;
  /** A time, by `now()`, past which no send runs and no wait ends: `waitUntilWritten`'s. */
  readonly deadline?: number;
}

function checkedKey(apiKey: unknown): string {
  // The key is never repeated: the message says what is wrong with it, not what it is.
  if (typeof apiKey !== "string" || apiKey.length > KEY_MAX || !VISIBLE.test(apiKey)) {
    throw new TypeError(
      "apiKey must be a Metaphor API key: 1 to 1,024 visible ASCII characters, with no spaces.",
    );
  }
  return apiKey;
}

/** The base URL's origin and path, with no trailing slash. */
function checkedBase(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError("baseUrl is not a URL.");
  }
  const local = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw new TypeError("baseUrl must use https, or http on this machine.");
  }
  if (url.username || url.password)
    throw new TypeError("baseUrl must not hold a user or password.");
  if (url.search || url.hash) throw new TypeError("baseUrl must not hold a query or fragment.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function checkedUser(user: string): string {
  // A user ID can be personal data, so it is not repeated either.
  if (!UserId.safeParse(user).success) {
    throw new TypeError(
      'user must be a user ID: 1 to 256 visible ASCII characters but " and \\, and not `metaphor:` alone.',
    );
  }
  return user;
}

function checkedSpace(space: string): string {
  if (!SpaceId.safeParse(space).success) {
    throw new TypeError(
      "space must be `personal` or a shared space's ID: lowercase letters, digits and hyphens.",
    );
  }
  return space;
}

function checkedCount(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Waits `ms`, or stops with the signal's reason when it aborts. */
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The platform's waits. */
export const realWaits: Waits = { sleep, random: Math.random, now: Date.now };

/** `text` with every copy of `secret` taken out, cut to `max` characters. */
function scrubbed(text: string, secret: string, max: number): string {
  return text.split(secret).join("[redacted]").slice(0, max);
}

function parseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/**
 * An ID as one part of a path. The URL reads "." and ".." as steps, which `encodeURIComponent`
 * leaves alone, and "" as no part: each would send the call to another route.
 */
function segment(value: string, name: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new TypeError(`${name} must not be empty, "." or "..".`);
  }
  return encodeURIComponent(value);
}

/**
 * What a failed fetch said, down a short chain of causes: each error's name, message and code,
 * with the key taken out. Never the error itself, since a fetch may hang what it was handed on
 * it, headers and all.
 */
function causeOf(error: unknown, apiKey: string, depth = 0): Error | undefined {
  if (!(error instanceof Error) || depth > 3) return undefined;
  const code = "code" in error && typeof error.code === "string" ? ` (${error.code})` : "";
  const text = scrubbed(`${error.name}: ${error.message}${code}`, apiKey, MESSAGE_MAX);
  const next = causeOf(error.cause, apiKey, depth + 1);
  return next ? new Error(text, { cause: next }) : new Error(text);
}

export function makeClient(options: ClientOptions, waits: Waits): Client {
  const apiKey = checkedKey(options?.apiKey);
  const base = checkedBase(options.baseUrl ?? DEFAULT_BASE_URL);
  const defaultUser = options.user === undefined ? undefined : checkedUser(options.user);
  const defaultSpace = checkedSpace(options.space ?? "personal");
  const maxRetries = checkedCount(options.maxRetries ?? DEFAULT_MAX_RETRIES, "maxRetries", 0, 10);
  const timeoutMs = checkedCount(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs", 1, 600_000);
  // Read at each send, so a fetch the platform patches later is the one used.
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = waits.now ?? Date.now;

  /** Sends `call` until it succeeds or may not be sent again, and returns the answer's text. */
  async function exchange(call: Call): Promise<{ status: number; text: string }> {
    const url = `${base}${call.path}${call.query?.size ? `?${call.query}` : ""}`;
    const headers: Record<string, string> = { accept: "application/json", ...call.headers };
    if (call.keyed) headers.authorization = `Bearer ${apiKey}`;
    if (call.body !== undefined) headers["content-type"] = "application/json";
    const body = call.body === undefined ? null : JSON.stringify(call.body);

    /** Whether a wait of `ms` from now would end past the call's deadline. */
    const pastDeadline = (ms: number) => call.deadline !== undefined && now() + ms > call.deadline;

    for (let attempt = 0; ; attempt++) {
      call.signal?.throwIfAborted();
      const sendMs =
        call.deadline === undefined
          ? timeoutMs
          : Math.max(1, Math.min(timeoutMs, Math.ceil(call.deadline - now())));
      const timeout = AbortSignal.timeout(sendMs);
      const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
      let status: number;
      let text: string;
      let retryAfterHeader: string | null;
      try {
        const response = await send(url, {
          method: call.method,
          headers,
          body,
          signal,
          // The API never redirects. A redirect is someone else's answer, and must not get the key.
          redirect: "error",
        });
        status = response.status;
        retryAfterHeader = response.headers.get("retry-after");
        text = await response.text();
      } catch (error) {
        if (call.signal?.aborted) throw call.signal.reason;
        const timedOut = timeout.aborted;
        const failure = new MetaphorConnectionError(
          timedOut
            ? `The Metaphor API did not answer within ${sendMs} ms.`
            : "Could not reach the Metaphor API.",
          timedOut,
          causeOf(error, apiKey),
        );
        const backoff = backoffMs(attempt, waits.random);
        if (!call.idempotent || attempt >= maxRetries || pastDeadline(backoff)) throw failure;
        await waits.sleep(backoff, call.signal);
        continue;
      }

      if (status >= 200 && status < 300) return { status, text };

      const retryAfter = retryAfterOf(retryAfterHeader, now());
      const refusal = refusalOf(status, text, retryAfter);
      const next = nextAfter(status, retryAfter, call.idempotent);
      if (next.kind === "stop" || attempt >= maxRetries) throw refusal;
      const ms = next.kind === "wait" ? next.ms : backoffMs(attempt, waits.random);
      if (pastDeadline(ms)) throw refusal;
      await waits.sleep(ms, call.signal);
    }
  }

  function refusalOf(status: number, text: string, retryAfter: number | null): MetaphorApiError {
    const parsed = parseJson(text);
    const body = parsed.ok ? parsed.value : undefined;
    const known = ApiError.safeParse(body);
    const code = known.success ? scrubbed(known.data.error.code, apiKey, CODE_MAX) : "unknown";
    const message = known.success
      ? scrubbed(known.data.error.message, apiKey, MESSAGE_MAX)
      : `The API answered ${status}.`;
    const opened = OpenForgetsError.safeParse(body);
    const hourly = ForgetsPerHourError.safeParse(body);
    const undone = ForgetUndoneError.safeParse(body);
    return new MetaphorApiError(status, code, message, {
      retryAfter,
      freesAt: opened.success ? opened.data.frees_at : null,
      limit: hourly.success ? scrubbed(hourly.data.limit, apiKey, CODE_MAX) : null,
      // The forget is the API's own record, so one that holds the key is not the API's.
      forget:
        undone.success && !JSON.stringify(undone.data.forget).includes(apiKey)
          ? undone.data.forget
          : null,
    });
  }

  async function request<T>(call: Call, parser: Parser<T>): Promise<T> {
    const { status, text } = await exchange(call);
    const parsed = parseJson(text);
    if (!parsed.ok) throw new MetaphorResponseError(status);
    const answer = parser.safeParse(parsed.value);
    if (!answer.success) throw new MetaphorResponseError(status);
    return answer.data;
  }

  /** The path of a space route, and the acting user's header. */
  function inSpace(rest: string, options: SpaceCallOptions | undefined) {
    const space = options?.space === undefined ? defaultSpace : checkedSpace(options.space);
    const user = options?.user === undefined ? defaultUser : checkedUser(options.user);
    return {
      path: `/v1/spaces/${segment(space, "space")}${rest}`,
      headers: user === undefined ? {} : { [ACTING_USER_HEADER]: user },
      signal: options?.signal,
    };
  }

  async function getMemory(
    memoryId: string,
    options?: SpaceCallOptions,
    deadline?: number,
  ): Promise<Memory> {
    return request(
      {
        method: "GET",
        ...inSpace(`/memories/${segment(memoryId, "memoryId")}`, options),
        keyed: true,
        idempotent: true,
        ...(deadline === undefined ? {} : { deadline }),
      },
      MemorySchema,
    );
  }

  const client: Client = {
    health: async (options) =>
      request(
        { method: "GET", path: "/health", keyed: false, idempotent: true, signal: options?.signal },
        HealthSchema,
      ),

    remember: async (input, options) => {
      const memory = typeof input === "string" ? { content: input } : input;
      // The source ID is fixed before the first send, so every retry names the same memory and
      // the API keeps one.
      const body: WriteMemory = {
        ...memory,
        source: memory.source ?? { name: "api", id: crypto.randomUUID() },
      };
      return request(
        { method: "POST", ...inSpace("/memories", options), body, keyed: true, idempotent: true },
        WrittenMemorySchema,
      );
    },

    recall: async (input, options) => {
      const body: RecallRequest = typeof input === "string" ? { question: input } : input;
      return request(
        { method: "POST", ...inSpace("/recall", options), body, keyed: true, idempotent: true },
        RecallSchema,
      );
    },

    forget: async (input, options) => {
      const key = options?.idempotencyKey ?? crypto.randomUUID();
      if (!IDEMPOTENCY_KEY.test(key)) {
        throw new TypeError("idempotencyKey must be 1 to 255 visible ASCII characters.");
      }
      const target = inSpace("/forget", options);
      return request(
        {
          method: "POST",
          ...target,
          headers: { ...target.headers, [IDEMPOTENCY_KEY_HEADER]: key },
          body: input,
          keyed: true,
          idempotent: true,
        },
        ForgetSchema,
      );
    },

    memories: {
      list: async (query = {}, options) => {
        const params = new URLSearchParams();
        if (query.after !== undefined) params.set("after", query.after);
        if (query.limit !== undefined) params.set("limit", String(query.limit));
        if (query.agent !== undefined) params.set("agent", query.agent);
        return request(
          {
            method: "GET",
            ...inSpace("/memories", options),
            query: params,
            keyed: true,
            idempotent: true,
          },
          MemoryListSchema,
        );
      },

      get: (memoryId, options) => getMemory(memoryId, options),

      waitUntilWritten: async (memoryId, options = {}) => {
        const {
          timeoutMs: waitMs = DEFAULT_WAIT_TIMEOUT_MS,
          intervalMs = DEFAULT_WAIT_INTERVAL_MS,
        } = options;
        checkedCount(waitMs, "timeoutMs", 0, 86_400_000);
        checkedCount(intervalMs, "intervalMs", 1, 600_000);
        const deadline = now() + waitMs;
        for (;;) {
          try {
            return await getMemory(memoryId, options, deadline);
          } catch (error) {
            const waiting = error instanceof MetaphorApiError && error.code === "not-ready";
            if (!waiting || now() + intervalMs >= deadline) throw error;
          }
          await waits.sleep(intervalMs, options.signal);
        }
      },
    },

    forgets: {
      get: async (forgetId, options) =>
        request(
          {
            method: "GET",
            ...inSpace(`/forgets/${segment(forgetId, "forgetId")}`, options),
            keyed: true,
            idempotent: true,
          },
          ForgetSchema,
        ),
      // An undo sent again changes nothing and answers where the forget stands.
      undo: async (forgetId, options) =>
        request(
          {
            method: "POST",
            ...inSpace(`/forgets/${segment(forgetId, "forgetId")}/undo`, options),
            keyed: true,
            idempotent: true,
          },
          ForgetSchema,
        ),
    },

    keys: {
      create: async (input, options) =>
        request(
          {
            method: "POST",
            path: "/v1/keys",
            body: input,
            keyed: true,
            idempotent: false,
            signal: options?.signal,
          },
          NewApiKeySchema,
        ),
      list: async (options) =>
        request(
          {
            method: "GET",
            path: "/v1/keys",
            keyed: true,
            idempotent: true,
            signal: options?.signal,
          },
          ApiKeyListSchema,
        ),
      // Revoking a revoked key changes nothing, so a revoke may be sent again.
      revoke: async (keyId, options) => {
        await exchange({
          method: "DELETE",
          path: `/v1/keys/${segment(keyId, "keyId")}`,
          keyed: true,
          idempotent: true,
          signal: options?.signal,
        });
      },
    },
  };
  return Object.freeze(client);
}
