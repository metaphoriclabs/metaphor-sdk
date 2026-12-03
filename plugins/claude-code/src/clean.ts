// Cleaning a captured text before it is spooled (docs/auto-capture-design.md, section 1).
//
// 1. Strip what Claude Code or a hook put around the person's words: reminders, messages from
//    other sessions, teammates, channels and webhooks, command output, notices from background
//    tasks, and `<<name>>` sentinels such as `<<autonomous-loop>>`. A block is removed whole,
//    outermost first, so a block nested in another of its kind can't leak its tail. An unclosed
//    block is cut to the end of the text, so a wrapper can't leak by losing its close.
// 2. A slash command keeps only the line that was typed, such as `/review 412`. It is read after
//    step 1, so a command wrapper inside a reminder is never taken for the person's command.
// 3. A prompt that still starts with a tag a person doesn't usually type, or with a `<<`
//    sentinel, is skipped whole. Claude Code adds wrappers in new releases; an unknown one is
//    skipped, never kept.
// 4. A text that is mostly secret is dropped. What is left is masked with the developer rules.
// 5. A text with nothing left to say is skipped, and a long one is cut to the server's limit.
//
// The tags were taken from what Claude Code 2.1.335 emits (its binary) and its hooks reference
// (https://code.claude.com/docs/en/hooks.md). Every step runs in time linear in the text's
// length: each scan moves forward only.

import { mostlySecret, redactDeveloper, SECRET_MARK } from "@metaphoriclabs/secrets";
import type { Role } from "./keys.ts";

/** The longest text the server keeps for one turn, in characters (code points). */
export const MAX_TURN_TEXT = 32_000;

/** Blocks removed whole, with what they hold, from prompts and replies alike. */
const INJECTED: ReadonlySet<string> = new Set([
  "system-reminder",
  "system_reminder",
  "system-note",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "user-prompt-submit-hook",
  "task-notification",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "cross-session-message",
  "teammate-message",
  "agent-message",
  "non-user-message",
  "coordinator-task",
  "channel",
  "webhook-payload",
  "skill-watcher-idle-wake",
  "persisted-output",
  "truncated-output",
  "interrupted-output",
  "repl-output",
  "new-diagnostics",
  "ide_selection",
  "ide_opened_file",
  "mcp-resource",
  "mcp-server-note",
  "guidance-loaded",
]);

/** Claude Code's wrapper around a slash command, read for the typed line and then removed. */
const COMMAND_TAGS: ReadonlySet<string> = new Set([
  "command-name",
  "command-message",
  "command-args",
]);

/** Tags a person types at the start of a prompt, such as pasted HTML or XML. */
const TYPED_TAGS: ReadonlySet<string> = new Set([
  "!--",
  "!doctype",
  "?xml",
  "a",
  "body",
  "button",
  "code",
  "div",
  "form",
  "h1",
  "h2",
  "h3",
  "head",
  "html",
  "img",
  "input",
  "li",
  "p",
  "pre",
  "script",
  "section",
  "span",
  "style",
  "svg",
  "table",
  "template",
  "ul",
]);

/** The longest tag name read; a longer run of name characters is not a tag. */
const MAX_TAG_NAME = 64;

export type Cleaned =
  | { readonly kind: "keep"; readonly text: string; readonly truncated: boolean }
  | { readonly kind: "secret" }
  | { readonly kind: "injected" }
  | { readonly kind: "empty" };

interface Tag {
  /** The tag's name, lowercase. */
  readonly name: string;
  readonly close: boolean;
  readonly selfClosing: boolean;
  /** The index just past the tag's `>`, or -1 when the text has no `>` after it. */
  readonly end: number;
}

/**
 * Reads tags at increasing positions of one text. The search for each tag's `>` is shared, so
 * reading every tag of a text is linear in its length.
 */
class TagReader {
  private readonly text: string;
  /** Where the last `>` search ended: -2 before the first, -1 when there is none left. */
  private gt = -2;

  constructor(text: string) {
    this.text = text;
  }

  /** The tag starting at `at`, which holds `<`, or undefined when none starts there. */
  at(at: number): Tag | undefined {
    const text = this.text;
    let i = at + 1;
    const close = text[i] === "/";
    if (close) i += 1;
    const start = i;
    while (
      i < text.length &&
      i - start <= MAX_TAG_NAME &&
      /[A-Za-z0-9_:.!?-]/.test(text[i] ?? "")
    ) {
      i += 1;
    }
    if (i === start || i - start > MAX_TAG_NAME || !/[A-Za-z!?]/.test(text[start] ?? "")) {
      return undefined;
    }
    const next = text[i];
    if (next !== undefined && next !== ">" && next !== "/" && !/\s/.test(next)) return undefined;
    if (this.gt !== -1 && this.gt < i) this.gt = text.indexOf(">", i);
    const end = this.gt === -1 ? -1 : this.gt + 1;
    return {
      name: text.slice(start, i).toLowerCase(),
      close,
      selfClosing: end !== -1 && text[end - 2] === "/",
      end,
    };
  }
}

/**
 * `text` without any block whose tag is in `names`. Blocks are removed outermost first: inside
 * one, a nested block of the same name must close before the outer one does. A stray close tag
 * is removed, and an unclosed block runs to the end of the text.
 */
function stripBlocks(text: string, names: ReadonlySet<string>): string {
  const tags = new TagReader(text);
  let out = "";
  let from = 0;
  let open: { name: string; depth: number } | undefined;
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", at + 1)) {
    const tag = tags.at(at);
    if (tag === undefined || !names.has(tag.name)) continue;
    if (open === undefined) {
      out += text.slice(from, at);
      if (tag.end === -1) return out;
      from = tag.end;
      if (!tag.close && !tag.selfClosing) open = { name: tag.name, depth: 1 };
    } else if (tag.name === open.name) {
      if (tag.end === -1) return out;
      if (tag.selfClosing) continue;
      open.depth += tag.close ? -1 : 1;
      if (open.depth === 0) {
        open = undefined;
        from = tag.end;
      }
    }
  }
  return open === undefined ? out + text.slice(from) : out;
}

/** `text` without `<<name>>` sentinels, which Claude Code sends as prompts of its own. */
function stripSentinels(text: string): string {
  return text.replace(/<<[A-Za-z][A-Za-z0-9_-]{0,63}>>/g, "");
}

/**
 * `text` without the marker lines Claude Code puts around pasted text. The pasted text is the
 * person's own and stays.
 */
function stripPasteMarkers(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^<\/?pasted_content(?: [^\n>]*)?>\s*$/.test(line))
    .join("\n");
}

/** The inner text of the first `<name>` block, or undefined. */
function blockText(text: string, name: string): string | undefined {
  const tags = new TagReader(text);
  for (let at = text.indexOf(`<${name}`); at !== -1; at = text.indexOf(`<${name}`, at + 1)) {
    const tag = tags.at(at);
    if (tag === undefined || tag.name !== name || tag.close || tag.end === -1) continue;
    const end = text.indexOf(`</${name}>`, tag.end);
    return end === -1 ? undefined : text.slice(tag.end, end);
  }
  return undefined;
}

/** A command name as Claude Code writes one: a slash, then letters, digits and `:._-`. */
const COMMAND_NAME = /^\/?[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/**
 * The line a person typed as a slash command, rebuilt from Claude Code's command wrapper in
 * `text`, which injected blocks were already stripped from. Undefined when there is no wrapper,
 * and "bad" when the wrapper doesn't hold a command name.
 */
function typedCommand(text: string): string | "bad" | undefined {
  const raw = blockText(text, "command-name");
  if (raw === undefined) return undefined;
  const name = raw.trim();
  if (!COMMAND_NAME.test(name)) return "bad";
  const command = name.startsWith("/") ? name : `/${name}`;
  const args = stripPasteMarkers(stripBlocks(blockText(text, "command-args") ?? "", COMMAND_TAGS))
    .replace(/\s+/g, " ")
    .trim();
  return args.length > 0 ? `${command} ${args}` : command;
}

/**
 * `text` with every injected block and sentinel removed and a slash command cut to its typed
 * line. Undefined when what is left is not the person's words.
 */
export function stripInjected(text: string): string | undefined {
  const stripped = stripSentinels(stripBlocks(text, INJECTED));
  const command = typedCommand(stripped);
  if (command === "bad") return undefined;
  if (command !== undefined) return command;
  return stripPasteMarkers(stripBlocks(stripped, COMMAND_TAGS)).trim();
}

/**
 * Whether a prompt starts with something a person doesn't type: a `<<` sentinel or a tag not
 * in TYPED_TAGS. Claude Code wraps the turns it makes itself in such tags.
 */
export function wrapped(text: string): boolean {
  const start = text.trimStart();
  if (start.startsWith("<<")) return true;
  if (!start.startsWith("<")) return false;
  const tag = new TagReader(start).at(0);
  return tag !== undefined && !TYPED_TAGS.has(tag.name);
}

/**
 * `text` cut to MAX_TURN_TEXT characters, at the last paragraph break before the limit when
 * there is one. Characters are code points, as the server counts them.
 */
export function truncate(text: string): { text: string; truncated: boolean } {
  const points = Array.from(text);
  if (points.length <= MAX_TURN_TEXT) return { text, truncated: false };
  const head = points.slice(0, MAX_TURN_TEXT).join("");
  const breakAt = head.lastIndexOf("\n\n");
  return { text: (breakAt > 0 ? head.slice(0, breakAt) : head).trimEnd(), truncated: true };
}

/** Whether `text` says nothing: no letter or digit in any script. */
function trivial(text: string): boolean {
  return !/[\p{L}\p{N}]/u.test(text);
}

/** Cleans one side of a turn: what to spool, or why it is skipped. */
export function clean(text: string, role: Role = "user"): Cleaned {
  const stripped = stripInjected(text);
  if (stripped === undefined) return { kind: "injected" };
  // Known blocks are gone from `stripped`, so a tag still at its start is an unknown wrapper.
  if (role === "user" && (text.trimStart().startsWith("<<") || wrapped(stripped))) {
    return { kind: "injected" };
  }
  if (mostlySecret(stripped)) return { kind: "secret" };
  const masked = redactDeveloper(stripped).trim();
  if (trivial(masked.replaceAll(SECRET_MARK, ""))) return { kind: "empty" };
  const cut = truncate(masked);
  return { kind: "keep", text: cut.text, truncated: cut.truncated };
}
