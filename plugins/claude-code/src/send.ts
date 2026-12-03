// Sending spooled turns to POST {MCP_ORIGIN}/capture (apps/api/src/mcp-capture.ts).
//
// `flush` sends one batch through a Sender and applies the answer to the spool:
//
// - a 200 lists every turn it was sent, as accepted, same or conflict, and each leaves the
//   spool. A conflict is dropped and counted: the key already names other text.
// - 403 `capture-off` deletes the spool and the counts at once.
// - a refusal worth trying again (408, 429, 5xx, a network failure) keeps everything, counted
//   as a retry. Backoff and Retry-After are the run loop's (src/sender.ts).
// - 401 keeps everything: the run loop refreshes the token once and sends again.
// - any other 403 keeps everything and stops, since it may be about the token, not the turns.
// - any other refusal drops the batch, counted, since sending it again gets the same answer.
//
// A run killed during a send leaves the spool as it was, so the next flush sends the same turns
// under the same keys, and the server answers `same` for any it had already kept.
//
// `startSend` starts the run loop (src/send-main.ts) as a detached process, so the Stop hook never waits on it.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type CaptureClient, MAX_CAPTURE_COUNT } from "@metaphoriclabs/contract/capture";
import { MAX_TURN_TEXT } from "./clean.ts";
import { type Fetch, fieldOf, request, safeUrl } from "./http.ts";
import { isTurnKey, type Role, type TurnKey } from "./keys.ts";
import {
  clearSentCounts,
  count,
  deleteSpool,
  SENT_COUNTS,
  type SpooledTurn,
  spooled,
  takeCounts,
  unspoolSent,
} from "./spool.ts";
import { PLUGIN_VERSION } from "./version.ts";

/** The client this plugin names in each capture, from the list the server takes. */
const CLIENT = "claude-code" satisfies CaptureClient;

/** The most turns and bytes one request may carry (apps/api/src/mcp-capture.ts). */
export const MAX_BATCH_TURNS = 20;
export const MAX_BATCH_BYTES = 256 * 1024;

export interface CaptureBody {
  readonly client: CaptureClient;
  readonly plugin_version: string;
  readonly turns: readonly { readonly key: TurnKey; readonly role: Role; readonly text: string }[];
  readonly counts?: Partial<Record<(typeof SENT_COUNTS)[number], number>>;
}

export type TurnStatus = "accepted" | "same" | "conflict";

export type SendAnswer =
  | {
      readonly kind: "answered";
      readonly turns: readonly { readonly key: TurnKey; readonly status: TurnStatus }[];
    }
  | { readonly kind: "capture-off" }
  /** Try again later: after `retryAfterMs` when the server said when. */
  | { readonly kind: "retry"; readonly retryAfterMs?: number }
  /** The access token was refused. */
  | { readonly kind: "unauthorized" }
  /** A refusal that may be about the sign-in rather than the turns: keep them, and stop. */
  | { readonly kind: "stop" }
  | { readonly kind: "refused" };

export interface Sender {
  send(body: CaptureBody): Promise<SendAnswer>;
}

/**
 * The request body for `turns`, with the counts the server reads. A count is sent as at most
 * MAX_CAPTURE_COUNT, which the server takes; the rest of it is lost once the server answers.
 */
export function bodyOf(
  turns: readonly SpooledTurn[],
  counts: Partial<Record<string, number>>,
): CaptureBody {
  const sent: Partial<Record<(typeof SENT_COUNTS)[number], number>> = {};
  for (const name of SENT_COUNTS) {
    const value = counts[name];
    if (value !== undefined && value > 0) sent[name] = Math.min(value, MAX_CAPTURE_COUNT);
  }
  return {
    client: CLIENT,
    plugin_version: PLUGIN_VERSION,
    turns: turns.map(({ key, role, text }) => ({ key, role, text })),
    ...(Object.keys(sent).length > 0 ? { counts: sent } : {}),
  };
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** The oldest turns that fit one request. A turn is at most MAX_TURN_TEXT, so one always fits. */
export function nextBatch(turns: readonly SpooledTurn[]): SpooledTurn[] {
  const batch: SpooledTurn[] = [];
  for (const turn of turns) {
    if (batch.length === MAX_BATCH_TURNS) break;
    // Room for the envelope and the counts: a few hundred bytes.
    if (bytes(bodyOf([...batch, turn], {})) > MAX_BATCH_BYTES - 1024) break;
    batch.push(turn);
  }
  return batch;
}

/** Whether a spooled text still meets the server's rules. Spooled text was cleaned, so it does. */
function sendable(turn: SpooledTurn): boolean {
  return /\S/.test(turn.text) && Array.from(turn.text).length <= MAX_TURN_TEXT;
}

/**
 * Sends one batch of the spool through `sender` and applies the answer. Returns what happened,
 * so the run loop can decide whether to send the next batch now.
 */
export async function flush(
  dataDir: string,
  sender: Sender,
): Promise<SendAnswer["kind"] | "empty"> {
  const all = spooled(dataDir);
  const bad = all.filter((turn) => !sendable(turn));
  unspoolSent(dataDir, bad);
  const batch = nextBatch(all.filter(sendable));
  if (batch.length === 0) return "empty";
  const counts = takeCounts(dataDir);
  const answer = await sender.send(bodyOf(batch, counts));
  switch (answer.kind) {
    case "answered": {
      const sent = new Set(batch.map((turn) => turn.key));
      const answered = answer.turns.filter((turn) => sent.has(turn.key));
      // An answer for none of the turns sent is no progress: sending again at once would loop.
      if (answered.length === 0) {
        count(dataDir, "retries");
        return "retry";
      }
      const keys = new Set(answered.map((turn) => turn.key));
      // Exactly the versions sent: one spooled again meanwhile goes next time.
      unspoolSent(
        dataDir,
        batch.filter((turn) => keys.has(turn.key)),
      );
      // Counted, never logged: the key and text stay on the machine.
      for (const turn of answered) {
        if (turn.status === "conflict") count(dataDir, "send_conflicts");
      }
      clearSentCounts(dataDir);
      return answer.kind;
    }
    case "capture-off":
      deleteSpool(dataDir);
      return answer.kind;
    case "retry":
      count(dataDir, "retries");
      return answer.kind;
    case "unauthorized":
    case "stop":
      return answer.kind;
    case "refused":
      unspoolSent(dataDir, batch);
      for (const _ of batch) count(dataDir, "spool_dropped");
      return answer.kind;
  }
}

/** Where the server answers captures, under the MCP host. */
export const CAPTURE_PATH = "/capture";

/** The longest wait a Retry-After is taken at. Longer is cut to this. */
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

/** Retry-After as milliseconds (RFC 9110: seconds or an HTTP date), capped, or undefined. */
export function retryAfterOf(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  const wait = /^\d{1,10}$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  if (!Number.isFinite(wait) || wait < 0) return undefined;
  return Math.min(wait, MAX_RETRY_AFTER_MS);
}

/** The per-turn statuses of a 200, or undefined when the body is not that. */
function turnsOf(json: unknown): { key: TurnKey; status: TurnStatus }[] | undefined {
  const turns = fieldOf(json, "turns");
  if (!Array.isArray(turns)) return undefined;
  const read: { key: TurnKey; status: TurnStatus }[] = [];
  for (const turn of turns) {
    const key = fieldOf(turn, "key");
    const status = fieldOf(turn, "status");
    if (!isTurnKey(key)) return undefined;
    if (status !== "accepted" && status !== "same" && status !== "conflict") return undefined;
    read.push({ key, status });
  }
  return read;
}

/** What the server's answer to a capture means for the spool. */
export function answerOf(
  status: number,
  json: unknown,
  retryAfter: string | null,
  now: number,
): SendAnswer {
  if (status === 200) {
    const turns = turnsOf(json);
    // A 200 the plugin can't read may still have kept the turns; sent again they are `same`.
    return turns === undefined ? { kind: "retry" } : { kind: "answered", turns };
  }
  if (status === 401) return { kind: "unauthorized" };
  if (status === 403) {
    return fieldOf(fieldOf(json, "error"), "code") === "capture-off"
      ? { kind: "capture-off" }
      : { kind: "stop" };
  }
  if (status === 408 || status === 429 || status >= 500) {
    const wait = retryAfterOf(retryAfter, now);
    return wait === undefined ? { kind: "retry" } : { kind: "retry", retryAfterMs: wait };
  }
  return { kind: "refused" };
}

/** Sends captures to the MCP host `origin` with `accessToken`. */
export function httpSender(options: {
  origin: string;
  accessToken: string;
  fetch?: Fetch;
  now?: () => number;
}): Sender {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const origin = safeUrl(options.origin);
  return {
    async send(body) {
      if (origin === undefined) return { kind: "stop" };
      let answer: Awaited<ReturnType<typeof request>>;
      try {
        answer = await request(fetchFn, new URL(CAPTURE_PATH, origin), {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
      } catch {
        // A network failure, a time-out or a redirect: nothing is known to be kept.
        return { kind: "retry" };
      }
      return answerOf(answer.status, answer.json, answer.headers.get("retry-after"), now());
    },
  };
}

/** The built run loop, beside the built hook (package.json `build`). */
export const SENDER_ENTRY = "send-main.mjs";

/** The variables the detached sender keeps: what Node, the keychain and the network need. */
const SENDER_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SystemRoot",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
] as const;

/** Starts `node <entry>` as a detached process with `env`. */
export type Launcher = (entry: string, env: Record<string, string>) => void;

const launchDetached: Launcher = (entry, env) => {
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: "ignore",
    env,
    shell: false,
    windowsHide: true,
  });
  child.on("error", () => {
    // Nothing to tell: a hook prints nothing, and the next Stop starts another sender.
  });
  child.unref();
};

/**
 * Starts sending the spool in the background, as a detached `node send-main.mjs` that outlives the
 * hook, and returns at once. The run loop decides whether to send at all: capture off or
 * paused, no sign-in, a backoff not yet over, or another sender running each end it without a
 * request.
 */
export function startSend(
  dataDir: string,
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    launch?: Launcher;
    entry?: string;
  } = {},
): void {
  const entry = options.entry ?? fileURLToPath(new URL(`./${SENDER_ENTRY}`, import.meta.url));
  // Run from source, as in tests, there is no built sender to start.
  if (!existsSync(entry)) return;
  const from = options.env ?? process.env;
  const env: Record<string, string> = {};
  for (const name of SENDER_ENV) {
    const value = from[name];
    if (value !== undefined) env[name] = value;
  }
  env.CLAUDE_PLUGIN_DATA = dataDir;
  (options.launch ?? launchDetached)(entry, env);
}
