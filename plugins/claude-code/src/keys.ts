// A captured turn's key (docs/auto-capture-design.md, section 2): a lowercase UUIDv5 of the
// session, the turn and the role, under one fixed namespace. The server names the memory
// `{ name: "capture", id: key }` (apps/api/src/mcp-capture.ts), so the key alone is the turn's
// identity. The client is not part of it, and neither is any of the text: a source ID outlives
// its memory, so it must carry nothing of the content (D29).
//
// The same turn always gets the same key, so a turn spooled twice, or sent again after a run
// that stopped halfway, is one memory.

import { createHash } from "node:crypto";
import type { PromptId, SessionId } from "./payload.ts";

/** The namespace of every capture key. Never change it: every key already sent would change. */
export const CAPTURE_NAMESPACE = "ac2bdbcb-4648-46d3-b3a9-13203c55fa9d";

export type Role = "user" | "assistant";

/** A turn's key: a lowercase UUID, as the server checks it. */
export type TurnKey = string & { readonly __brand: "TurnKey" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isTurnKey(value: unknown): value is TurnKey {
  return typeof value === "string" && UUID.test(value);
}

/** A UUIDv5 (RFC 9562, section 5.5) of `name` under `namespace`, in lowercase. */
export function uuidV5(namespace: string, name: string): string {
  const space = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const hash = createHash("sha1").update(space).update(name, "utf8").digest();
  const bytes = hash.subarray(0, 16);
  bytes.writeUInt8(((bytes.readUInt8(6) & 0x0f) | 0x50) >>> 0, 6);
  bytes.writeUInt8(((bytes.readUInt8(8) & 0x3f) | 0x80) >>> 0, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The key of one side of one turn. IDs hold no newline (payload.ts), so the name is unambiguous. */
export function turnKey(session: SessionId, turn: PromptId, role: Role): TurnKey {
  const key = uuidV5(CAPTURE_NAMESPACE, `${session}\n${turn}\n${role}`);
  if (!isTurnKey(key)) throw new Error("A UUIDv5 did not have the UUID shape");
  return key;
}
