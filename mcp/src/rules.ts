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

/**
 * Which space a memory goes in, for a client bound to a project (BOUND_RULES). A wrong
 * "project" puts the person's own words where the business's owner can read them, so when it
 * isn't clear the rule picks "person".
 */
export const ABOUT_RULE =
  'Say what each memory is about. A fact about me, my people or my preferences is about "person", and stays mine. A fact about the project, such as its code, a repo rule or a decision for the project, is about "project", and the project\'s owner can read it. When it isn\'t clear, choose "person".';

/**
 * Clear cases of ABOUT_RULE, as the remember tool's `about` field shows them to the agent:
 * each memory, and the space it belongs in.
 */
export const ABOUT_EXAMPLES = [
  { content: "Ana prefers short answers with no preamble", about: "person" },
  { content: "Ana's manager is Sam Okafor", about: "person" },
  { content: "The billing repo runs its tests with pnpm test", about: "project" },
  { content: "The team chose Postgres over MySQL for the ledger, for row locks", about: "project" },
] as const;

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

/**
 * The rules for a client bound to a project, which also chooses where each memory goes
 * (ABOUT_RULE). RULES stays as it is for the clients bound to none.
 */
export const BOUND_RULES = [
  RECALL_RULE,
  REMEMBER_RULE,
  ABOUT_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  STARTING_RULE,
] as const;

/** BOUND_RULES as a Markdown list, one line a rule. */
export const BOUND_RULE_LIST = BOUND_RULES.map((rule) => `- ${rule}`).join("\n");
