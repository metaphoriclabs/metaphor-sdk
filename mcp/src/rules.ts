// The rules an agent follows with Metaphor's tools, in the person's words. The same text is
// the MCP server's instructions (apps/mcp), each tool's description (./index.ts) and Step 4
// of the prompt the console has the person paste into their agent (apps/console). Each place
// takes it from here, so the three can't drift apart.
//
// This file imports nothing, so the console's browser bundle takes these strings alone.

/**
 * What Metaphor is to the agent, and how it sits beside another memory the agent keeps, such as
 * a project log or its own memory (stage-6-launch D40). The other one goes on holding what it
 * holds; Metaphor holds the person's facts and decisions. It is the instructions' and the
 * prompt's, not a tool's: each tool's own rules already say what it holds.
 */
export const MEMORY_RULE =
  "You have Metaphor as memory. If you also keep another memory or record, such as a project log, notes or your own memory, keep using it for what it holds, and use Metaphor for facts about me, my people, my team, my company and my projects, and the decisions we make. If you have none, Metaphor is your memory: follow these rules for everything worth keeping.";

/**
 * The line the setup prompt adds beside another memory's instructions (apps/console, Step 4),
 * so the agent keeps both: the other memory for what it holds, Metaphor for the person's facts
 * and decisions. It is MEMORY_RULE in one line that fits beside someone else's rules.
 */
export const POINTER_LINE =
  "Metaphor also holds facts about me, my people, my team, my company and my projects, and the decisions we make: follow the Metaphor rules for them.";

/** When to recall: only when the answer could depend on what was said before (D40). */
export const RECALL_RULE =
  "Recall when the answer could depend on something said before: about me, my people, my preferences, my team, my company, my projects, or a decision. Skip it when the task stands on its own.";

/** When to remember, and how to write a memory. */
export const REMEMBER_RULE =
  'Remember when I say to, or as soon as we settle something, not at the end: a decision and why, a preference, a fact about me, my people, my team, my company or my projects. One fact per call, in plain words that stand alone: name the person or thing, never "he" or "it".';

/**
 * The check before the final answer, for what was settled and not yet remembered (D40). Where
 * automatic capture runs it still holds, since an explicit memory outranks a captured one
 * (docs/auto-capture-design.md, section 4).
 */
export const CHECK_RULE =
  "Before your final answer, check whether we settled anything you haven't remembered yet, and remember it first.";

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
  MEMORY_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  CHECK_RULE,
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
  MEMORY_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  ABOUT_RULE,
  CHECK_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  STARTING_RULE,
] as const;

/** BOUND_RULES as a Markdown list, one line a rule. */
export const BOUND_RULE_LIST = BOUND_RULES.map((rule) => `- ${rule}`).join("\n");

/**
 * Which space a memory goes in, for a client also given its project's shared space (TEAM_RULES):
 * "person", "project", and "team" for what everyone in the project should read. With shared
 * spaces, the person's space in the project is theirs alone: the project's export leaves it
 * out. A wrong "team" shows the person's words to every member, so when it isn't clear the rule
 * still picks "person". The operator's wording replaces this draft when it is given.
 */
export const TEAM_ABOUT_RULE =
  'Say what each memory is about. A fact about me, my people or my preferences is about "person", and stays mine. A fact about the project that is for my own work, such as my notes on its code, is about "project", and stays mine. Something everyone in the project should know, such as a decision the team made together or how the team works, is about "team", and everyone in the project reads it. When it isn\'t clear, choose "person".';

/** Clear cases of TEAM_ABOUT_RULE, as the team's remember tool shows them to the agent. */
export const TEAM_ABOUT_EXAMPLES = [
  { content: "Ana prefers short answers with no preamble", about: "person" },
  { content: "Ana's manager is Sam Okafor", about: "person" },
  { content: "The billing repo runs its tests with pnpm test", about: "project" },
  { content: "The team chose Postgres over MySQL for the ledger, for row locks", about: "team" },
] as const;

/**
 * The rules for a client given its project's shared space: BOUND_RULES, with TEAM_ABOUT_RULE in
 * the place of ABOUT_RULE.
 */
export const TEAM_RULES = [
  MEMORY_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  TEAM_ABOUT_RULE,
  CHECK_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  STARTING_RULE,
] as const;

/** TEAM_RULES as a Markdown list, one line a rule. */
export const TEAM_RULE_LIST = TEAM_RULES.map((rule) => `- ${rule}`).join("\n");
