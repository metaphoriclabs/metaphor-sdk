// What every capture hook's command (src/hook.ts) does with the hook's JSON on stdin.
//
// A hook must never block, slow or change the person's session. So this writes nothing to
// stdout or stderr, whatever happens: Claude Code reads a hook's stdout as instructions, and its
// stderr can reach the person or the model. It always exits 0. An error is counted as
// `hook_errors` and the turn is skipped, so a failure stops capture rather than the session.
// No turn text is ever printed.

import { homedir } from "node:os";
import { dataDirOf, handle } from "./capture.ts";
import { hookInputOf } from "./payload.ts";
import { count } from "./spool.ts";

/** The most stdin a hook reads. More is not a hook input this plugin captures from. */
const MAX_STDIN_BYTES = 8 * 1024 * 1024;

async function readStdin(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > MAX_STDIN_BYTES) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Runs the hook on `stdin`. Never throws. */
export function run(
  stdin: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): void {
  try {
    if (stdin === undefined) return;
    let raw: unknown;
    try {
      raw = JSON.parse(stdin);
    } catch {
      return;
    }
    const input = hookInputOf(raw);
    if (input === undefined) return;
    handle(input, { env, home: homedir(), now: Date.now() });
  } catch {
    // The turn is lost; the count says so. The error itself may hold a path or text, so it is
    // not written anywhere.
    const dataDir = dataDirOf(env);
    try {
      if (dataDir !== undefined) count(dataDir, "hook_errors");
    } catch {
      // Nothing more can be done without printing, which a hook must not.
    }
  }
}

/** Reads the hook's input and runs it. Never rejects. */
export async function main(): Promise<void> {
  let stdin: string | undefined;
  try {
    stdin = await readStdin();
  } catch {
    stdin = undefined;
  }
  run(stdin, process.env);
  process.exitCode = 0;
}
