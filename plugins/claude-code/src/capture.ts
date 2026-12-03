// What each hook does with its input (docs/auto-capture-design.md, sections 1 to 3).
//
// - UserPromptSubmit: clean the prompt and spool it. Never the network.
// - Stop: clean the final reply, spool it under the same turn, and start a send.
// - SubagentStop: count the skip; a subagent's reply is never captured.
// - SessionEnd: start a send.
//
// Capture off, or no one signed in, means nothing is written at all, not even a count, and any
// spool left from when it was on is deleted. The session ledger (ledger.ts) stays, so the
// person can still forget a session's turns; only their own off deletes it.

import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { clean } from "./clean.ts";
import { turnKey } from "./keys.ts";
import { record } from "./ledger.ts";
import type { HookInput } from "./payload.ts";
import { CONFIG_FILE, decide, readConfig, type Skip, signedIn } from "./policy.ts";
import { startSend } from "./send.ts";
import { type Count, count, deleteSpool, spool, writeAtomic } from "./spool.ts";

export interface Context {
  /** Claude Code's environment for the hook. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly now: number;
}

/** The plugin's data directory, which Claude Code names in CLAUDE_PLUGIN_DATA. */
export function dataDirOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const dir = env.CLAUDE_PLUGIN_DATA;
  return dir !== undefined && dir.length > 0 && isAbsolute(dir) ? dir : undefined;
}

const SKIP_COUNT: Record<Exclude<Skip, "off">, Count> = {
  headless: "skipped_headless",
  subagent: "skipped_subagent",
  paused: "skipped_paused",
  denied: "skipped_denied",
};

/** Runs one hook. Throws only on a file error, which the entry point counts. */
export function handle(input: HookInput, context: Context): void {
  const dataDir = dataDirOf(context.env);
  // Nowhere to read the controls from, so capture is off.
  if (dataDir === undefined) return;
  const config = readConfig(dataDir);
  // Signed out is off too: a turn spooled with no grant would go to whoever signs in next.
  if (!config.on || !signedIn(dataDir)) {
    // Removes the spool and every count, including counts left with no spool beside them.
    if (existsSync(dataDir)) deleteSpool(dataDir);
    return;
  }
  switch (input.kind) {
    case "subagent-reply":
      count(dataDir, "skipped_subagent");
      return;
    case "session-end":
      startSend(dataDir);
      return;
    case "prompt":
    case "reply": {
      const verdict = decide(input, config, context.env, context.home, context.now);
      if (!verdict.capture) {
        if (verdict.skip !== "off") count(dataDir, SKIP_COUNT[verdict.skip]);
        return;
      }
      if (input.turn === undefined) {
        count(dataDir, "skipped_no_turn");
        return;
      }
      const role = input.kind === "prompt" ? "user" : "assistant";
      const cleaned = clean(input.text, role);
      if (cleaned.kind === "secret") count(dataDir, "skipped_secret");
      if (cleaned.kind === "injected") count(dataDir, "skipped_injected");
      if (cleaned.kind !== "keep") return;
      if (cleaned.truncated) count(dataDir, "truncated");
      const key = turnKey(input.session, input.turn, role);
      spool(dataDir, { key, role, text: cleaned.text, at: context.now });
      // After the spool, so a key is in the ledger only once its turn could be sent.
      record(dataDir, input.session, key);
      if (input.kind === "reply") startSend(dataDir);
      return;
    }
  }
}

/**
 * Turns capture off: the controls say off and the spool and counts are gone. The off command
 * calls disconnectCapture (account.ts), which also revokes the grant and deletes it and the
 * session ledger.
 */
export function turnOff(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dataDir, CONFIG_FILE), `${JSON.stringify({ on: false })}\n`);
  deleteSpool(dataDir);
}
