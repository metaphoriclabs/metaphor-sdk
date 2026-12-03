// What Claude Code hands a hook on stdin, read as untrusted input.
//
// Confirmed against the hooks reference, https://code.claude.com/docs/en/hooks.md, on
// 2026-12-03:
//
// - Every event carries `session_id`, `transcript_path`, `cwd` and `hook_event_name`.
//   `prompt_id` is "UUID identifying the user prompt currently being processed ... Absent until
//   the first user input". It is a common field, so Stop carries the prompt_id of the turn it
//   ends, which is how a reply pairs with its prompt.
// - UserPromptSubmit adds `prompt`, the text as typed: a slash command arrives as typed, not
//   expanded (expansions are a separate UserPromptExpansion event). Pasted text arrives expanded,
//   between `<pasted_content id="…">` and `</pasted_content id="…">` lines.
// - UserPromptSubmit also fires on turns the person didn't type: a scheduled task or /loop, a
//   background subagent reporting back, a message from another session. No field tells them
//   apart. Cleaning (clean.ts) strips the wrappers it knows; the rest is a known gap.
// - Stop adds `stop_hook_active` and `last_assistant_message`, "the text content of Claude's
//   final response". Stop runs "when the main Claude Code agent has finished responding".
// - SubagentStop adds `agent_id`, `agent_type` and its own `last_assistant_message`. `agent_id`
//   and `agent_type` also appear on other events fired inside a subagent, or in a session run
//   with `--agent`. Either one present skips the turn, so a `--agent` session is not captured.
// - SessionEnd adds `reason`.
//
// `transcript_path` is never read: the docs call its format internal and changing.

/** A Claude Code session ID. */
export type SessionId = string & { readonly __brand: "SessionId" };

/** Claude Code's prompt_id: one turn of a session. */
export type PromptId = string & { readonly __brand: "PromptId" };

export type HookInput =
  | {
      readonly kind: "prompt";
      readonly session: SessionId;
      readonly turn: PromptId | undefined;
      readonly cwd: string | undefined;
      readonly subagent: boolean;
      readonly text: string;
    }
  | {
      readonly kind: "reply";
      readonly session: SessionId;
      readonly turn: PromptId | undefined;
      readonly cwd: string | undefined;
      readonly subagent: boolean;
      readonly text: string;
    }
  | { readonly kind: "subagent-reply" }
  | { readonly kind: "session-end"; readonly session: SessionId };

/**
 * An ID the plugin keys or names a file by. Claude Code's are UUIDs; anything outside this
 * shape is refused, so an ID can't reach a path or carry text.
 */
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The longest text a hook reads. A longer one is not a turn worth keeping whole. */
export const MAX_HOOK_TEXT = 1_000_000;

function field(input: object, name: string): unknown {
  return Object.hasOwn(input, name) ? Reflect.get(input, name) : undefined;
}

function isSessionId(value: unknown): value is SessionId {
  return typeof value === "string" && ID.test(value);
}

/** `value` as a session ID, or undefined when it is not one. */
export function sessionIdOf(value: unknown): SessionId | undefined {
  return isSessionId(value) ? value : undefined;
}

function isPromptId(value: unknown): value is PromptId {
  return typeof value === "string" && ID.test(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_HOOK_TEXT ? value : undefined;
}

/** The hook input `raw` holds, or undefined when it is not one this plugin captures from. */
export function hookInputOf(raw: unknown): HookInput | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const event = field(raw, "hook_event_name");
  const session = field(raw, "session_id");
  if (!isSessionId(session)) return undefined;
  const promptId = field(raw, "prompt_id");
  const turn = isPromptId(promptId) ? promptId : undefined;
  const cwdValue = field(raw, "cwd");
  const cwd = typeof cwdValue === "string" && cwdValue.length > 0 ? cwdValue : undefined;
  const subagent = field(raw, "agent_id") !== undefined || field(raw, "agent_type") !== undefined;
  switch (event) {
    case "UserPromptSubmit": {
      const prompt = text(field(raw, "prompt"));
      return prompt === undefined
        ? undefined
        : { kind: "prompt", session, turn, cwd, subagent, text: prompt };
    }
    case "Stop": {
      const reply = text(field(raw, "last_assistant_message"));
      return reply === undefined
        ? undefined
        : { kind: "reply", session, turn, cwd, subagent, text: reply };
    }
    case "SubagentStop":
      return { kind: "subagent-reply" };
    case "SessionEnd":
      return { kind: "session-end", session };
    default:
      return undefined;
  }
}
