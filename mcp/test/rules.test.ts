// The person's rules, word for word, and which tool's description carries which. The MCP
// server's instructions and the console's prompt test their own copies (apps/mcp,
// apps/console); each takes the text from here.

import { describe, expect, it } from "vitest";
import { BOUND_TOOLS, TOOLS } from "../src/index.ts";
import {
  ABOUT_EXAMPLES,
  ABOUT_RULE,
  BOUND_RULE_LIST,
  BOUND_RULES,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  RULE_LIST,
  RULES,
  STARTING_RULE,
} from "../src/rules.ts";

describe("the rules", () => {
  it("are the words the operator approved, in order", () => {
    expect(RULES).toEqual([
      "Recall at the start of a task, and before answering anything about me, my people, my preferences or my work, or anything an earlier decision could change.",
      'Remember when I say to, or when we settle something: a decision and why, a preference, a fact about me, my people or my work. One fact per call, in plain words that stand alone: name the person or thing, never "he" or "it".',
      "Don't remember questions, small talk, guesses, what recall just gave you, or any secret, key or password.",
      "Forget only when I ask, and tell me what you forgot. When a memory is wrong, remember the right one and tell me which memory looks wrong.",
      "If a call says the space is starting, wait the time it gives and try once more.",
    ]);
  });

  it("read as a Markdown list, one line a rule", () => {
    expect(RULE_LIST.split("\n")).toEqual(RULES.map((rule) => `- ${rule}`));
  });
});

describe("each tool's description", () => {
  const own = {
    remember: [REMEMBER_RULE, DONT_REMEMBER_RULE, STARTING_RULE],
    recall: [RECALL_RULE, STARTING_RULE],
    forget: [FORGET_RULE, STARTING_RULE],
  } as const;

  it("ends with its own rules, and the rule on a space that is starting", () => {
    for (const [name, rules] of Object.entries(own)) {
      expect(TOOLS[name as keyof typeof own].description.endsWith(rules.join(" "))).toBe(true);
    }
  });

  it("carries no other tool's rule", () => {
    for (const [name, rules] of Object.entries(own)) {
      const { description } = TOOLS[name as keyof typeof own];
      const others: readonly string[] = RULES.filter(
        (rule) => !(rules as readonly string[]).includes(rule),
      );
      for (const rule of others) expect(description).not.toContain(rule);
    }
  });

  it("keeps what each tool does and answers", () => {
    expect(TOOLS.remember.description).toMatch(
      /^Keep something to recall in later conversations\. Answers with the memory's ID\. /,
    );
    expect(TOOLS.recall.description).toContain(
      "Answers with lines of context, each with the IDs of the memories it came from.",
    );
    expect(TOOLS.forget.description).toContain("After that, nothing of them can be read again.");
  });
});

describe("the rule for a client bound to a project", () => {
  it("adds which space a memory goes in after the rule to remember, and changes no other", () => {
    expect(BOUND_RULES).toEqual([
      RECALL_RULE,
      REMEMBER_RULE,
      ABOUT_RULE,
      DONT_REMEMBER_RULE,
      FORGET_RULE,
      STARTING_RULE,
    ]);
    expect(BOUND_RULE_LIST.split("\n")).toEqual(BOUND_RULES.map((rule) => `- ${rule}`));
    expect(RULE_LIST).not.toContain(ABOUT_RULE);
  });

  it("keeps the person's own facts out of the project, and picks the person when unsure", () => {
    expect(ABOUT_RULE).toContain('A fact about me, my people or my preferences is about "person"');
    expect(ABOUT_RULE).toContain("the project's owner can read it");
    expect(ABOUT_RULE.endsWith('When it isn\'t clear, choose "person".')).toBe(true);
  });

  // The clear cases the agent is shown: a person's preference and their people go to their own
  // space, a repo's rule and a decision for the project to the project's.
  it("shows clear examples of each, and the remember tool carries them all", () => {
    expect(ABOUT_EXAMPLES).toEqual([
      { content: "Ana prefers short answers with no preamble", about: "person" },
      { content: "Ana's manager is Sam Okafor", about: "person" },
      { content: "The billing repo runs its tests with pnpm test", about: "project" },
      {
        content: "The team chose Postgres over MySQL for the ledger, for row locks",
        about: "project",
      },
    ]);
    const field = BOUND_TOOLS.remember.inputSchema.about.description ?? "";
    for (const { content, about } of ABOUT_EXAMPLES) {
      expect(field).toContain(`"${content}" is about "${about}"`);
    }
    expect(field).toContain('When it isn\'t clear, choose "person".');
  });

  it("is carried by the bound remember alone, before the rule on what not to remember", () => {
    expect(
      BOUND_TOOLS.remember.description.endsWith(
        [REMEMBER_RULE, ABOUT_RULE, DONT_REMEMBER_RULE, STARTING_RULE].join(" "),
      ),
    ).toBe(true);
    for (const tool of [BOUND_TOOLS.recall, BOUND_TOOLS.forget, ...Object.values(TOOLS)]) {
      expect(tool.description).not.toContain(ABOUT_RULE);
    }
  });
});
