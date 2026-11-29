// The person's rules, word for word, and which tool's description carries which. The MCP
// server's instructions and the console's prompt test their own copies (apps/mcp,
// apps/console); each takes the text from here.

import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/index.ts";
import {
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
