// The rules an agent follows with Metaphor's tools, in the person's words. The same text is
// the MCP server's instructions (apps/mcp), each tool's description (./index.ts) and Step 4
// of the prompt the console has the person paste into their agent (apps/console). Each place
// takes it from here, so the three can't drift apart.
//
// This file imports nothing, so the console's browser bundle takes these strings alone.

/** When to recall. */
export const RECALL_RULE =
  "Recall at the start of a task, and before answering anything about me, my people, my preferences or my work, or anything an earlier decision could change.";

/** When to remember, and how to write a memory. */
export const REMEMBER_RULE =
  'Remember when I say to, or when we settle something: a decision and why, a preference, a fact about me, my people or my work. One fact per call, in plain words that stand alone: name the person or thing, never "he" or "it".';

/** What never to remember. */
export const DONT_REMEMBER_RULE =
  "Don't remember questions, small talk, guesses, what recall just gave you, or any secret, key or password.";

/** When to forget. */
export const FORGET_RULE =
  "Forget only when I ask, and tell me what you forgot. When a memory is wrong, remember the right one and tell me which memory looks wrong.";

/**
 * What to do when a space is starting. Remember, recall and forget can each be answered that
 * way: the API's `warming` answer (apps/api/src/caller.ts), which names the wait.
 */
export const STARTING_RULE =
  "If a call says the space is starting, wait the time it gives and try once more.";

/** Every rule, in the order the person reads them. */
export const RULES = [
  RECALL_RULE,
  REMEMBER_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  STARTING_RULE,
] as const;

/** Every rule as a Markdown list, one line a rule. */
export const RULE_LIST = RULES.map((rule) => `- ${rule}`).join("\n");
