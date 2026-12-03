// `/metaphor:capture`, the person's controls for automatic capture (docs/auto-capture-design.md,
// section 4). skills/capture/SKILL.md runs the built program, `dist/command-main.mjs`, before the
// model sees anything, and shows what it prints. Only the person can run it: the skill sets
// `disable-model-invocation`, so Claude can't turn capture on.
//
// - `status`, or nothing: whether capture is on, who is signed in and what waits to be sent.
// - `on`: what capture sends and where, and how to allow it. It changes nothing.
// - `allow`: signs in through the browser, if no one is, and turns capture on.
// - `off`: turns capture off, revokes and deletes the sign-in, and deletes the spool and the
//   session ledger.
// - `forget-session [id]`: forgets this session's captured turns, or the named session's.
//
// It reads only these fixed words, so nothing the person types reaches a path or a request. The
// skill puts the person's words in single quotes; only the person can run it, and they could run
// the same shell themselves. It prints plain text and always exits 0: a failed command would
// abort the whole skill.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { connectCapture, disconnectCapture } from "./account.ts";
import { dataDirOf } from "./capture.ts";
import { type ForgetResult, forgetSession } from "./forget.ts";
import { CaptureError, type Fetch } from "./http.ts";
import { countKeys } from "./ledger.ts";
import type { listenLoopback, Opener } from "./loopback.ts";
import { originOf, PRODUCTION_ORIGIN } from "./oauth.ts";
import { type SessionId, sessionIdOf } from "./payload.ts";
import { CONFIG_FILE, readConfig, signedIn } from "./policy.ts";
import { readGrant, readState, SERVER_OFF_FILE } from "./sender.ts";
import { SPOOL_DIR, spooled, writeAtomic } from "./spool.ts";
import type { GrantStore } from "./token-store.ts";

/**
 * How long `allow` waits for the browser. The skill's command has two minutes in all, and one
 * that runs out aborts the skill with nothing said.
 */
export const ALLOW_TIMEOUT_MS = 100_000;

export interface CommandContext {
  readonly dataDir: string;
  /** The session the command was run in. */
  readonly session: SessionId | undefined;
  readonly store: GrantStore;
  readonly fetch?: Fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly origin?: string;
  readonly open?: Opener;
  readonly listen?: typeof listenLoopback;
}

export const USAGE = [
  "Usage: /metaphor:capture [status | on | allow | off | forget-session]",
  "",
  "  status          Whether capture is on, and what waits to be sent.",
  "  on              What capture sends, and how to allow it.",
  "  allow           Sign in if needed, and turn capture on.",
  "  off             Turn capture off, sign this machine out and delete what waits here.",
  "  forget-session  Forget what this session captured.",
].join("\n");

const WHERE: Record<GrantStore["kind"], string> = {
  keychain: "in the macOS keychain",
  "secret-service": "in your system keychain",
  file: "in a file only you can read, as this machine has no keychain",
};

const SERVER_OFF =
  "Metaphor turned capture off: you turned it off in the console, or your business's owner turned it off for everyone. Turn it on in the console's Agents & MCP page, then run /metaphor:capture allow.";

const turns = (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`;

function serverOff(dataDir: string): boolean {
  return existsSync(join(dataDir, SERVER_OFF_FILE));
}

function status(context: CommandContext, origin: URL): string {
  const { dataDir } = context;
  const on = readConfig(dataDir).on;
  const lines = [`Automatic capture is ${on ? "on" : "off"}.`];
  lines.push(
    signedIn(dataDir)
      ? `Signed in to ${origin.host}, kept ${WHERE[context.store.kind]}.`
      : "This machine is not signed in to capture.",
  );
  // Only reads: spooled() would make the spool folder.
  const waiting = existsSync(join(dataDir, SPOOL_DIR)) ? spooled(dataDir).length : 0;
  if (waiting > 0) lines.push(`${turns(waiting)} waiting to be sent.`);
  const failures = readState(dataDir).failures;
  if (failures > 0) lines.push(`The last ${failures} tries to send failed. Capture tries again.`);
  if (serverOff(dataDir)) lines.push(SERVER_OFF);
  if (context.session !== undefined) {
    const left = countKeys(dataDir, context.session);
    if (left > 0) {
      lines.push(
        `This session captured ${turns(left)}. /metaphor:capture forget-session forgets them.`,
      );
    }
  }
  if (!on && !serverOff(dataDir)) {
    lines.push("", "/metaphor:capture on shows what capture sends, and how to allow it.");
  }
  return lines.join("\n");
}

function notice(context: CommandContext, origin: URL): string {
  if (readConfig(context.dataDir).on && signedIn(context.dataDir)) {
    return "Automatic capture is on already. /metaphor:capture status says what waits to be sent.";
  }
  return [
    "Automatic capture keeps what you and Claude say in your Metaphor memory, so your other agents can recall it.",
    "",
    "What is sent: each message you type, and Claude's last reply of each turn. Keys, tokens and other secrets are masked first, and a message that is mostly a secret is not sent.",
    `Where: your own space in Metaphor, at ${origin.host}. It is kept until you forget it.`,
    "Never sent: tool calls and their output, files, subagents, sessions with no one at the keyboard, and folders that hold a .metaphor/no-capture file.",
    "",
    "/metaphor:capture off turns it off, deletes anything waiting here and signs this machine out.",
    "/metaphor:capture forget-session forgets what a session captured.",
    "",
    "To allow it, run /metaphor:capture allow. Your browser opens to sign in.",
  ].join("\n");
}

/** Turns the controls on, keeping any lists, and clears the server's off. */
function turnOn(dataDir: string): void {
  if (!readConfig(dataDir).on)
    writeAtomic(join(dataDir, CONFIG_FILE), `${JSON.stringify({ on: true })}\n`);
  rmSync(join(dataDir, SERVER_OFF_FILE), { force: true });
}

const SIGN_IN_FAILED: Record<string, string> = {
  "sign-in-timed-out": "The sign-in didn't finish in time. Run /metaphor:capture allow again.",
  "sign-in-closed": "The sign-in didn't finish. Run /metaphor:capture allow again.",
  "consent-refused": "You said no in the browser, so capture stays off.",
  "capture-not-granted": "The sign-in didn't allow capture, so it stays off.",
  "keychain-locked": "Your keychain is locked. Unlock it, then run /metaphor:capture allow again.",
  "keychain-refused": "Your keychain didn't keep the sign-in, so capture stays off.",
  network: "Metaphor couldn't be reached. Try again later.",
  "metadata-unavailable": "Metaphor couldn't be reached. Try again later.",
};

async function allow(context: CommandContext, origin: URL): Promise<string> {
  const { dataDir, store } = context;
  const now = context.now ?? Date.now;
  const wasOff = serverOff(dataDir);
  const kept = await readGrant(store, now());
  if (kept === "unreadable") {
    return "Your keychain is locked. Unlock it, then run /metaphor:capture allow again.";
  }
  const lines: string[] = [];
  if (kept === undefined || kept.origin !== origin.origin) {
    try {
      await connectCapture(dataDir, {
        store,
        origin: origin.origin,
        timeoutMs: ALLOW_TIMEOUT_MS,
        ...(context.fetch ? { fetch: context.fetch } : {}),
        ...(context.now ? { now: context.now } : {}),
        ...(context.open ? { open: context.open } : {}),
        ...(context.listen ? { listen: context.listen } : {}),
      });
    } catch (error) {
      if (error instanceof CaptureError) {
        return (
          SIGN_IN_FAILED[error.code] ?? `The sign-in failed (${error.code}), so capture stays off.`
        );
      }
      return "The sign-in failed, so capture stays off.";
    }
    lines.push(`Signed in, kept ${WHERE[store.kind]}.`);
  }
  turnOn(dataDir);
  lines.push(
    "Automatic capture is on. What you type and Claude's replies are kept in your Metaphor memory from your next message.",
  );
  if (wasOff) {
    lines.push(
      "Metaphor had turned capture off. If it is still off in the console's Agents & MCP page, turn it on there, or nothing is kept.",
    );
  }
  lines.push("/metaphor:capture off turns it off.");
  return lines.join("\n");
}

async function off(context: CommandContext): Promise<string> {
  const hadGrant = signedIn(context.dataDir);
  const confirmed = await disconnectCapture(context.dataDir, {
    store: context.store,
    ...(context.fetch ? { fetch: context.fetch } : {}),
    ...(context.now ? { now: context.now } : {}),
  });
  const lines = [
    "Automatic capture is off. Nothing waiting here was sent, and this machine is signed out.",
  ];
  if (hadGrant && !confirmed) {
    lines.push(
      "Metaphor couldn't confirm it ended the sign-in. It is deleted here; you can end it in the console's Agents & MCP page.",
    );
  }
  lines.push("What was kept before stays in your memory. You can forget it in the console.");
  return lines.join("\n");
}

function forgetText(result: ForgetResult): string {
  const { forgotten, taken, dropped, left } = result;
  const lines: string[] = [];
  if (forgotten === 0 && taken === 0 && left === 0 && result.stop === undefined) {
    return dropped > 0
      ? `Deleted ${turns(dropped)} of this session that had not been sent.`
      : "This session has no captured turns to forget.";
  }
  if (forgotten > 0) lines.push(`Forgot ${turns(forgotten)} this session captured.`);
  if (taken > 0) {
    lines.push(
      `${turns(taken)} ${taken === 1 ? "was" : "were"} still waiting to be saved, and never will be.`,
    );
  }
  if (dropped > 0) lines.push(`${turns(dropped)} had not been sent yet, and were deleted here.`);
  const rest = `${turns(left)} ${left === 1 ? "is" : "are"} left to forget`;
  switch (result.stop) {
    case undefined:
      break;
    case "busy":
      lines.push("Capture is sending just now. Try again in a minute.");
      break;
    case "signed-out":
      lines.push(
        `${rest}, but this machine isn't signed in. Run /metaphor:capture allow, then try again, or forget them in the console.`,
      );
      break;
    case "unreadable":
      lines.push(`${rest}. Your keychain is locked: unlock it, then try again.`);
      break;
    case "limited": {
      const minutes = Math.max(1, Math.ceil((result.retryAfterMs ?? 60_000) / 60_000));
      lines.push(
        `${rest}. Your space has made as many forgets as it may for now: try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
      );
      break;
    }
    case "unavailable":
      lines.push(`${rest}. Metaphor couldn't be reached: try again later.`);
      break;
    case "refused":
      lines.push(`${rest}. Metaphor refused the forget: forget them in the console.`);
      break;
  }
  return lines.join("\n");
}

async function forget(context: CommandContext, origin: URL, named: string | undefined) {
  const session = named === undefined ? context.session : sessionIdOf(named);
  if (session === undefined) {
    return named === undefined
      ? "No session to forget: run this inside a Claude Code session."
      : "That is not a session ID.";
  }
  const result = await forgetSession({
    dataDir: context.dataDir,
    session,
    store: context.store,
    origin: origin.origin,
    ...(context.fetch ? { fetch: context.fetch } : {}),
    ...(context.now ? { now: context.now } : {}),
    ...(context.sleep ? { sleep: context.sleep } : {}),
  });
  return forgetText(result);
}

/** What the command prints for `args`, the words the person typed after it. */
export async function runCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<string> {
  const origin = originOf(context.origin ?? PRODUCTION_ORIGIN);
  const words = args.filter((word) => word.length > 0);
  const [verb = "status", ...rest] = words;
  switch (verb.toLowerCase()) {
    case "status":
      if (rest.length > 0) break;
      return status(context, origin);
    case "on":
      if (rest.length > 0) break;
      return notice(context, origin);
    case "allow":
      if (rest.length > 0) break;
      return allow(context, origin);
    case "off":
      if (rest.length > 0) break;
      return off(context);
    case "forget-session":
      if (rest.length > 1) break;
      return forget(context, origin, rest[0]);
  }
  return USAGE;
}

/** Reads `--data`, `--session` and the person's words after `--` from the command line. */
export function argsOf(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { dataDir: string | undefined; session: SessionId | undefined; words: string[] } {
  let data: string | undefined;
  let session: string | undefined;
  let i = 0;
  for (; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      i += 1;
      break;
    }
    if (arg === "--data") data = argv[++i];
    else if (arg === "--session") session = argv[++i];
  }
  // Claude Code names the data folder in the skill's text; a hook's environment is the fallback.
  const fromArg = data === undefined ? undefined : dataDirOf({ CLAUDE_PLUGIN_DATA: data });
  return {
    dataDir: fromArg ?? dataDirOf(env),
    session: sessionIdOf(session),
    words: argv.slice(i),
  };
}
