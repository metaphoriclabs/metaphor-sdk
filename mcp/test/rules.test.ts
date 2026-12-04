// The person's rules, word for word, and which tool's description carries which. The MCP
// server's instructions and the console's prompt test their own copies (apps/mcp,
// apps/console); each takes the text from here.

import { describe, expect, it } from "vitest";
import { BOUND_TOOLS, TEAM_TOOLS, TOOLS } from "../src/index.ts";
import {
  ABOUT_EXAMPLES,
  ABOUT_RULE,
  BOUND_RULE_LIST,
  BOUND_RULES,
  CHECK_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  MEMORY_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  RULE_LIST,
  RULES,
  STARTING_RULE,
  TEAM_ABOUT_EXAMPLES,
  TEAM_ABOUT_RULE,
  TEAM_RULE_LIST,
  TEAM_RULES,
} from "../src/rules.ts";

describe("the rules", () => {
  it("are the words the operator approved, in order", () => {
    expect(RULES).toEqual([
      "You have Metaphor as memory. If you also keep another memory or record, such as a project log, notes or your own memory, keep using it for what it holds, and use Metaphor for facts about me, my people, my team, my company and my projects, and the decisions we make. If you have none, Metaphor is your memory: follow these rules for everything worth keeping.",
      "Recall when the answer could depend on something said before: about me, my people, my preferences, my team, my company, my projects, or a decision. Skip it when the task stands on its own.",
      'Remember when I say to, or as soon as we settle something, not at the end: a decision and why, a preference, a fact about me, my people, my team, my company or my projects. One fact per call, in plain words that stand alone: name the person or thing, never "he" or "it".',
      "Before your final answer, check whether we settled anything you haven't remembered yet, and remember it first.",
      "Don't remember questions, small talk, guesses, what recall just gave you, or any secret, key or password.",
      "Forget only when I ask, and tell me what you forgot. When a memory is wrong, remember the right one and tell me which memory looks wrong.",
      "If a call says the space is starting, wait the time it gives and try once more.",
    ]);
  });

  // D40: an agent that keeps another memory or record (a project log, notes, its own memory)
  // goes on using it, and Metaphor holds the person's facts and decisions beside it.
  it("say Metaphor is the agent's memory first, and how it sits beside another one", () => {
    expect(RULES[0]).toBe(MEMORY_RULE);
    expect(MEMORY_RULE).toMatch(/^You have Metaphor as memory\. /);
    expect(MEMORY_RULE).toContain("keep using it for what it holds");
    expect(MEMORY_RULE).toContain("If you have none, Metaphor is your memory");
  });

  // D40: recalling on every session adds calls that find nothing the task needs.
  it("recall only when the answer could depend on something said before", () => {
    expect(RECALL_RULE).not.toContain("start of a task");
    expect(RECALL_RULE).toContain("Skip it when the task stands on its own.");
  });

  it("remember a settled fact at once, and check once more before the final answer", () => {
    expect(REMEMBER_RULE).toContain("as soon as we settle something, not at the end");
    expect(RULES.indexOf(CHECK_RULE)).toBe(RULES.indexOf(REMEMBER_RULE) + 1);
  });

  it("read as a Markdown list, one line a rule", () => {
    expect(RULE_LIST.split("\n")).toEqual(RULES.map((rule) => `- ${rule}`));
  });
});

describe("each tool's description", () => {
  const own = {
    remember: [REMEMBER_RULE, CHECK_RULE, DONT_REMEMBER_RULE, STARTING_RULE],
    recall: [RECALL_RULE, STARTING_RULE],
    forget: [FORGET_RULE, STARTING_RULE],
  } as const;

  // The rule on another memory is the server's instructions' and the prompt's, not a tool's:
  // it says what Metaphor is for, and each tool's own rules already name what it holds.
  it("leaves the rule on another memory to the instructions", () => {
    for (const tool of [...Object.values(TOOLS), ...Object.values(BOUND_TOOLS)]) {
      expect(tool.description).not.toContain(MEMORY_RULE);
    }
  });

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
      MEMORY_RULE,
      RECALL_RULE,
      REMEMBER_RULE,
      ABOUT_RULE,
      CHECK_RULE,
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
        [REMEMBER_RULE, ABOUT_RULE, CHECK_RULE, DONT_REMEMBER_RULE, STARTING_RULE].join(" "),
      ),
    ).toBe(true);
    for (const tool of [BOUND_TOOLS.recall, BOUND_TOOLS.forget, ...Object.values(TOOLS)]) {
      expect(tool.description).not.toContain(ABOUT_RULE);
    }
  });
});

describe("the rule for a client given its project's shared space", () => {
  it("puts the team's rule where the bound one goes, and changes no other", () => {
    expect(TEAM_RULES).toEqual(
      BOUND_RULES.map((rule) => (rule === ABOUT_RULE ? TEAM_ABOUT_RULE : rule)),
    );
    expect(TEAM_RULE_LIST.split("\n")).toEqual(TEAM_RULES.map((rule) => `- ${rule}`));
    expect(BOUND_RULE_LIST).not.toContain(TEAM_ABOUT_RULE);
  });

  it("keeps the person's own facts out of both shared spaces, and picks the person when unsure", () => {
    const person = ABOUT_RULE.slice(0, ABOUT_RULE.indexOf(" and stays mine.") + 16);
    expect(TEAM_ABOUT_RULE.startsWith(person)).toBe(true);
    // With shared spaces the project's export leaves the person's space in it out, so the
    // agent is never told the owner reads what it keeps there.
    expect(TEAM_ABOUT_RULE).toContain('is about "project", and stays mine.');
    expect(TEAM_ABOUT_RULE).not.toContain("owner");
    expect(TEAM_ABOUT_RULE).toContain('is about "team", and everyone in the project reads it');
    expect(TEAM_ABOUT_RULE.endsWith('When it isn\'t clear, choose "person".')).toBe(true);
  });

  // A decision the team made together is the team's to read; a repo's rule stays the project's.
  it("shows clear examples of each space, and the remember tool carries them all", () => {
    expect(TEAM_ABOUT_EXAMPLES).toEqual([
      { content: "Ana prefers short answers with no preamble", about: "person" },
      { content: "Ana's manager is Sam Okafor", about: "person" },
      { content: "The billing repo runs its tests with pnpm test", about: "project" },
      {
        content: "The team chose Postgres over MySQL for the ledger, for row locks",
        about: "team",
      },
    ]);
    const field = TEAM_TOOLS.remember.inputSchema.about.description ?? "";
    for (const { content, about } of TEAM_ABOUT_EXAMPLES) {
      expect(field).toContain(`"${content}" is about "${about}"`);
    }
    expect(field).toContain('When it isn\'t clear, choose "person".');
  });

  it("is carried by the team's remember alone, where the bound remember carries its own", () => {
    expect(
      TEAM_TOOLS.remember.description.endsWith(
        [REMEMBER_RULE, TEAM_ABOUT_RULE, CHECK_RULE, DONT_REMEMBER_RULE, STARTING_RULE].join(" "),
      ),
    ).toBe(true);
    for (const tool of [TEAM_TOOLS.recall, TEAM_TOOLS.forget, ...Object.values(BOUND_TOOLS)]) {
      expect(tool.description).not.toContain(TEAM_ABOUT_RULE);
    }
    expect(TEAM_TOOLS.forget.description.endsWith([FORGET_RULE, STARTING_RULE].join(" "))).toBe(
      true,
    );
    expect(TEAM_TOOLS.recall.description.endsWith([RECALL_RULE, STARTING_RULE].join(" "))).toBe(
      true,
    );
  });
});
