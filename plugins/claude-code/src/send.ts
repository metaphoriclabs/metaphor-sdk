// Sending spooled turns to POST {MCP_ORIGIN}/capture (apps/api/src/mcp-capture.ts).
//
// This slice holds no network code. A Sender is the seam the sign-in and sender (slice 4 of
// docs/auto-capture-design.md) fills in; `flush` is what any sender's answer does to the spool:
//
// - a 200 lists every turn it was sent, as accepted, same or conflict, and each leaves the
//   spool. A conflict is dropped: the key already names other text.
// - 403 `capture-off` deletes the spool and the counts at once.
// - a refusal worth trying again (429, 503, a network failure) keeps everything, counted as a
//   retry. Backoff and Retry-After are the sender's.
// - any other refusal drops the batch, counted, since sending it again gets the same answer.
//
// A run killed during a send leaves the spool as it was, so the next flush sends the same turns
// under the same keys, and the server answers `same` for any it had already kept.

import { MAX_TURN_TEXT } from "./clean.ts";
import type { Role, TurnKey } from "./keys.ts";
import {
  clearSentCounts,
  count,
  deleteSpool,
  SENT_COUNTS,
  type SpooledTurn,
  spooled,
  takeCounts,
  unspool,
} from "./spool.ts";
import { PLUGIN_VERSION } from "./version.ts";

/** The most turns and bytes one request may carry (apps/api/src/mcp-capture.ts). */
export const MAX_BATCH_TURNS = 20;
export const MAX_BATCH_BYTES = 256 * 1024;

export interface CaptureBody {
  readonly client: "claude-code";
  readonly plugin_version: string;
  readonly turns: readonly { readonly key: TurnKey; readonly role: Role; readonly text: string }[];
  readonly counts?: Partial<Record<(typeof SENT_COUNTS)[number], number>>;
}

export type SendAnswer =
  | {
      readonly kind: "answered";
      readonly turns: readonly {
        readonly key: TurnKey;
        readonly status: "accepted" | "same" | "conflict";
      }[];
    }
  | { readonly kind: "capture-off" }
  | { readonly kind: "retry" }
  | { readonly kind: "refused" };

export interface Sender {
  send(body: CaptureBody): Promise<SendAnswer>;
}

/** The request body for `turns`, with the counts the server reads. */
export function bodyOf(
  turns: readonly SpooledTurn[],
  counts: Partial<Record<string, number>>,
): CaptureBody {
  const sent: Partial<Record<(typeof SENT_COUNTS)[number], number>> = {};
  for (const name of SENT_COUNTS) {
    const value = counts[name];
    if (value !== undefined && value > 0) sent[name] = value;
  }
  return {
    client: "claude-code",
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
 * so a sender can decide whether to send the next batch now.
 */
export async function flush(
  dataDir: string,
  sender: Sender,
): Promise<SendAnswer["kind"] | "empty"> {
  const all = spooled(dataDir);
  const bad = all.filter((turn) => !sendable(turn));
  unspool(
    dataDir,
    bad.map((turn) => turn.key),
  );
  const batch = nextBatch(all.filter(sendable));
  if (batch.length === 0) return "empty";
  const counts = takeCounts(dataDir);
  const answer = await sender.send(bodyOf(batch, counts));
  switch (answer.kind) {
    case "answered": {
      const sent = new Set(batch.map((turn) => turn.key));
      unspool(
        dataDir,
        answer.turns.map((turn) => turn.key).filter((key) => sent.has(key)),
      );
      clearSentCounts(dataDir);
      return answer.kind;
    }
    case "capture-off":
      deleteSpool(dataDir);
      return answer.kind;
    case "retry":
      count(dataDir, "retries");
      return answer.kind;
    case "refused":
      unspool(
        dataDir,
        batch.map((turn) => turn.key),
      );
      for (const _ of batch) count(dataDir, "spool_dropped");
      return answer.kind;
  }
}

/**
 * Starts sending the spool in the background. Slice 4 starts a detached sender here; until then
 * turns stay spooled.
 */
export function startSend(_dataDir: string): void {}
