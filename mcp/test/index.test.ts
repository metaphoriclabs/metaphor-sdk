// How each tool's answer reads to the model, and the rules its input is held to.

import { SHARED_SPACE_LABEL, undoForgetRoute } from "@metaphoriclabs/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BOUND_TOOLS, resultOf, TEAM_TOOLS, TOOLS } from "../src/index.ts";

/** `key` with only its group `group` (0 to 4) in uppercase, so each group's case is tested alone. */
const upperIn = (key: string, group: number) =>
  key
    .split("-")
    .map((part, at) => (at === group ? part.toUpperCase() : part))
    .join("-");

const ID = "0123456789abcdef0123456789abcdef";
const input = (tool: keyof typeof TOOLS) => z.object(TOOLS[tool].inputSchema);

describe("resultOf", () => {
  it("reads a memory written", () => {
    expect(resultOf("remember", 201, { id: ID, extra: 1 })).toEqual({
      text: `Remembered, as ${ID}.`,
      isError: false,
    });
  });

  it("reads what was recalled, one line an item, with the memories it came from", () => {
    const body = {
      items: [
        { text: "Prefers small PRs", heading: "Code review", occurred_at: null, memory_ids: [ID] },
        { text: "Moved to Lisbon", heading: null, occurred_at: "2026-03-01", memory_ids: [] },
      ],
    };
    expect(resultOf("recall", 200, body)).toEqual({
      text: `- Code review: Prefers small PRs [from ${ID}]\n- Moved to Lisbon (2026-03-01)`,
      isError: false,
    });
    // A line's relevance is not shown to the model, so the words are the same with it.
    const related = {
      items: body.items.map((item, n) => ({ ...item, relevance: n ? null : 0.8 })),
    };
    expect(resultOf("recall", 200, related)).toEqual(resultOf("recall", 200, body));
    expect(resultOf("recall", 200, { items: [] })).toEqual({
      text: "Nothing remembered bears on that.",
      isError: false,
    });
  });

  it("names each line's space, for a client bound to a project", () => {
    const body = {
      items: [
        {
          text: "Prefers small PRs",
          heading: null,
          occurred_at: null,
          memory_ids: [ID],
          from: "personal",
        },
        {
          text: "Uses pnpm",
          heading: null,
          occurred_at: null,
          memory_ids: [ID, ID],
          from: "project",
        },
        {
          text: "Moved to Lisbon",
          heading: null,
          occurred_at: null,
          memory_ids: [],
          from: "project",
        },
      ],
    };
    expect(resultOf("recall", 200, body).text).toBe(
      `- Prefers small PRs [from personal: ${ID}]\n- Uses pnpm [from project: ${ID}, ${ID}]\n- Moved to Lisbon [from project]`,
    );
    const elsewhere = { items: [{ ...body.items[0], from: "shared" }] };
    expect(resultOf("recall", 200, elsewhere).isError).toBe(true);
  });

  it("names a line from the project's shared space, for a client given it", () => {
    const body = {
      items: [
        {
          text: "Ships on Thursdays",
          heading: null,
          occurred_at: null,
          memory_ids: [ID],
          from: "team",
        },
      ],
    };
    expect(SHARED_SPACE_LABEL).toBe("team");
    expect(resultOf("recall", 200, body).text).toBe(`- Ships on Thursdays [from team: ${ID}]`);
  });

  it("reads a recall whose line has a relevance it can't be as a failure", () => {
    const line = { text: "x", heading: null, occurred_at: null, memory_ids: [] };
    for (const relevance of [1.5, -0.1, "0.5"]) {
      expect(resultOf("recall", 200, { items: [{ ...line, relevance }] }).isError).toBe(true);
    }
  });

  it("reads a forget, and until when it can be undone", () => {
    expect(resultOf("forget", 202, { id: "fgt_1", undo_until: "2026-11-28T00:00:00Z" })).toEqual({
      text: "Forgotten, as fgt_1. It can be undone until 2026-11-28T00:00:00Z.",
      isError: false,
    });
    expect(resultOf("forget", 202, { id: "fgt_1", undo_until: null }).text).toBe(
      "Forgotten, as fgt_1.",
    );
  });

  it("reads the API's error as an error, with its message and code", () => {
    const body = { error: { code: "not-found", message: "No such memory" } };
    for (const tool of ["remember", "recall", "forget"] as const) {
      expect(resultOf(tool, 404, body)).toEqual({
        text: "No such memory (not-found).",
        isError: true,
      });
      // A body that is not the API's error says only that something went wrong.
      for (const odd of [undefined, null, "text", [], { error: "x" }, { error: { code: 1 } }]) {
        expect(resultOf(tool, 500, odd)).toEqual({
          text: "Something went wrong. Try again.",
          isError: true,
        });
      }
    }
  });

  it("never reads a body of the wrong shape as success", () => {
    const odd: unknown[] = [undefined, null, {}, [], "ok", { id: 1 }, { items: [{ text: 1 }] }];
    for (const tool of ["remember", "recall", "forget"] as const) {
      for (const body of odd) expect(resultOf(tool, 200, body).isError).toBe(true);
    }
  });
});

describe("TOOLS", () => {
  it("are remember, recall and forget, and only recall reads without changing anything", () => {
    expect(Object.keys(TOOLS)).toEqual(["remember", "recall", "forget"]);
    expect(TOOLS.recall.annotations.readOnlyHint).toBe(true);
    expect(TOOLS.remember.annotations.readOnlyHint).toBe(false);
    expect(TOOLS.forget.annotations.destructiveHint).toBe(true);
    for (const tool of Object.values(TOOLS)) expect(tool.annotations.openWorldHint).toBe(false);
  });

  it("promises the agent no undo, and names the person's way", () => {
    const { description } = TOOLS.forget;
    const path = undoForgetRoute.path.replace("{space_id}", "personal");
    expect(Object.keys(TOOLS)).toEqual(["remember", "recall", "forget"]);
    expect(description).toContain("You can't undo it. The person can,");
    expect(description).toContain(`with their own API key that may forget: POST ${path},`);
    expect(description).not.toMatch(/console/i);
  });

  it("hold input to the API's own rules", () => {
    expect(input("remember").safeParse({ content: "Prefers tea" }).success).toBe(true);
    for (const content of ["", "   ", "x".repeat(32_001)]) {
      expect(input("remember").safeParse({ content }).success).toBe(false);
    }
    const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(
      input("remember").safeParse({ content: "Prefers tea", idempotency_key: key }).success,
    ).toBe(true);
    // A key is a lowercase UUID, so it can't carry the person's words (REMEMBER_KEY).
    for (const idempotency_key of [
      key.toUpperCase(),
      ...[0, 1, 2, 3, 4].map((group) => upperIn(key, group)),
      `${key}0`,
      key.replaceAll("-", ""),
      ` ${key}`,
      "prefers-tea",
      "",
      null,
    ]) {
      expect(
        input("remember").safeParse({ content: "Prefers tea", idempotency_key }).success,
        String(idempotency_key),
      ).toBe(false);
    }
    expect(input("recall").parse({ question: "What tea?" }).budget).toBe(2000);
    for (const asked of [
      { question: "" },
      { question: "q", budget: 99 },
      { question: "q", budget: 1.5 },
    ]) {
      expect(input("recall").safeParse(asked).success).toBe(false);
    }
    expect(input("forget").safeParse({ memory_ids: [ID] }).success).toBe(true);
    for (const memory_ids of [[], ["not an id"], Array(101).fill(ID)]) {
      expect(input("forget").safeParse({ memory_ids }).success).toBe(false);
    }
  });
});

describe("BOUND_TOOLS", () => {
  const bound = (tool: keyof typeof BOUND_TOOLS) => z.object(BOUND_TOOLS[tool].inputSchema);

  it("are TOOLS' three, by the same names and with the same hints", () => {
    expect(Object.keys(BOUND_TOOLS)).toEqual(Object.keys(TOOLS));
    for (const name of ["remember", "recall", "forget"] as const) {
      expect(BOUND_TOOLS[name].annotations).toEqual(TOOLS[name].annotations);
    }
  });

  it("leave TOOLS as they were, so a client bound to no project sees no change", () => {
    expect(Object.keys(TOOLS.remember.inputSchema)).toEqual(["content", "idempotency_key"]);
    expect(Object.keys(TOOLS.forget.inputSchema)).toEqual(["memory_ids"]);
    // "My projects" is what a memory may be about (D40); a project's space is a bound client's.
    for (const tool of Object.values(TOOLS)) {
      expect(tool.description).not.toMatch(
        /"project"|the project's|project's space|in the project/,
      );
    }
  });

  it("ask what each memory is about, and take only the two spaces", () => {
    expect(bound("remember").safeParse({ content: "Prefers tea" }).success).toBe(false);
    for (const about of ["person", "project"]) {
      expect(bound("remember").safeParse({ content: "Prefers tea", about }).success).toBe(true);
    }
    for (const about of ["personal", "shared", "", null]) {
      expect(bound("remember").safeParse({ content: "x", about }).success, String(about)).toBe(
        false,
      );
    }
  });

  it("forget in the person's own space unless told the project's", () => {
    expect(bound("forget").safeParse({ memory_ids: [ID] }).success).toBe(true);
    for (const from of ["personal", "project"]) {
      expect(bound("forget").safeParse({ memory_ids: [ID], from }).success).toBe(true);
    }
    expect(bound("forget").safeParse({ memory_ids: [ID], from: "person" }).success).toBe(false);
    expect(BOUND_TOOLS.forget.description).toContain(
      "A forget in the project's space can't be undone.",
    );
  });

  it("tell the agent the project's owner can read what is kept about the project", () => {
    expect(BOUND_TOOLS.remember.inputSchema.about.description).toContain(
      `"project" keeps it in the project's space, which the project's owner can read.`,
    );
  });
});

describe("TEAM_TOOLS", () => {
  const team = (tool: keyof typeof TEAM_TOOLS) => z.object(TEAM_TOOLS[tool].inputSchema);

  it("are TOOLS' three, by the same names and with the same hints", () => {
    expect(Object.keys(TEAM_TOOLS)).toEqual(Object.keys(TOOLS));
    for (const name of ["remember", "recall", "forget"] as const) {
      expect(TEAM_TOOLS[name].annotations).toEqual(TOOLS[name].annotations);
    }
  });

  it("leave BOUND_TOOLS as they were, so a client not given the shared space sees no change", () => {
    for (const about of ["person", "project"]) {
      expect(
        z.object(BOUND_TOOLS.remember.inputSchema).safeParse({ content: "x", about }).success,
      ).toBe(true);
    }
    expect(
      z.object(BOUND_TOOLS.remember.inputSchema).safeParse({ content: "x", about: "team" }).success,
    ).toBe(false);
    expect(
      z.object(BOUND_TOOLS.forget.inputSchema).safeParse({ memory_ids: [ID], from: "team" })
        .success,
    ).toBe(false);
    for (const tool of [...Object.values(BOUND_TOOLS), ...Object.values(TOOLS)]) {
      expect(tool.description).not.toContain('"team"');
    }
  });

  it("ask what each memory is about, and take the three spaces", () => {
    expect(team("remember").safeParse({ content: "Prefers tea" }).success).toBe(false);
    for (const about of ["person", "project", "team"]) {
      expect(team("remember").safeParse({ content: "Prefers tea", about }).success).toBe(true);
    }
    for (const about of ["personal", "shared", "Team", "", null]) {
      expect(team("remember").safeParse({ content: "x", about }).success, String(about)).toBe(
        false,
      );
    }
    expect(team("forget").safeParse({ memory_ids: [ID] }).success).toBe(true);
    for (const from of ["personal", "project", "team"]) {
      expect(team("forget").safeParse({ memory_ids: [ID], from }).success).toBe(true);
    }
    expect(team("forget").safeParse({ memory_ids: [ID], from: "shared" }).success).toBe(false);
  });

  it("tell the agent who reads the team's space, and that a forget there takes only the person's own", () => {
    expect(TEAM_TOOLS.remember.inputSchema.about.description).toContain(
      `"team" keeps it in the project's shared space, which everyone in the project reads.`,
    );
    expect(TEAM_TOOLS.remember.inputSchema.about.description).toContain(
      `"project" keeps it in the person's own space in the project, which only they read.`,
    );
    expect(TEAM_TOOLS.remember.inputSchema.about.description).not.toContain("owner");
    expect(TEAM_TOOLS.recall.description).toContain("the team's");
    expect(TEAM_TOOLS.forget.description).toContain(
      "A forget in the project's or the team's space can't be undone.",
    );
    expect(TEAM_TOOLS.forget.description).toContain(
      "In the team's space, only memories the person kept are forgotten.",
    );
  });
});
