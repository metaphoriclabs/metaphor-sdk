import { SECRET_MARK } from "@metaphoriclabs/secrets";
import { describe, expect, it } from "vitest";
import { clean, MAX_TURN_TEXT, stripInjected, truncate } from "../src/clean.ts";
import { GITHUB_TOKEN, j, PEM } from "./fixtures.ts";

const kept = (text: string) => {
  const cleaned = clean(text);
  if (cleaned.kind !== "keep") throw new Error(`expected keep, got ${cleaned.kind}`);
  return cleaned.text;
};

describe("injected blocks", () => {
  it("strips a system reminder and keeps what the person typed", () => {
    const text = j(
      "<system-reminder>\nThe user's files changed.\n</system-reminder>\n",
      "Why does the build fail on main?",
    );
    expect(kept(text)).toBe("Why does the build fail on main?");
  });

  it("strips several kinds of block, wherever they sit", () => {
    const text = [
      "Fix the flaky test.",
      "<local-command-stdout>npm ERR! one</local-command-stdout>",
      '<system-reminder kind="todo">old todos</system-reminder>',
      "<user-prompt-submit-hook>Injected by a hook</user-prompt-submit-hook>",
      "<task-notification><task-id>a1</task-id>done</task-notification>",
      "Then rerun it.",
    ].join("\n");
    expect(kept(text)).toBe("Fix the flaky test.\n\n\n\n\nThen rerun it.");
  });

  it("cuts an unclosed block to the end, so its text can't leak", () => {
    expect(kept("Keep this.\n<system-reminder>secret context with no close")).toBe("Keep this.");
  });

  it("leaves a tag whose name only starts the same", () => {
    expect(kept("Is <system-reminders> a made-up tag?")).toBe(
      "Is <system-reminders> a made-up tag?",
    );
  });

  it("skips a prompt that is nothing but a notice from a background task", () => {
    expect(clean("<task-notification>\nsummary\n</task-notification>").kind).toBe("empty");
  });

  it("keeps pasted text and drops its marker lines", () => {
    const text =
      'Look at this:\n<pasted_content id="1">\nline one\nline two\n</pasted_content id="1">';
    expect(kept(text)).toBe("Look at this:\nline one\nline two");
  });
});

describe("text Claude Code adds", () => {
  const wrappers = [
    "cross-session-message",
    "teammate-message",
    "channel",
    "webhook-payload",
    "system_reminder",
    "agent-message",
  ];

  it.each(wrappers)("strips a <%s> block and keeps the person's words beside it", (name) => {
    expect(kept(`<${name} from="x">Injected words.</${name}>\nWhat changed?`)).toBe(
      "What changed?",
    );
  });

  it.each(wrappers)("skips a prompt that is only a <%s> block", (name) => {
    expect(clean(`<${name}>\nInjected words.\n</${name}>`).kind).toBe("empty");
  });

  it("strips the idle wake, which has no close", () => {
    expect(clean("<skill-watcher-idle-wake>").kind).toBe("empty");
  });

  it("skips a sentinel prompt such as <<autonomous-loop>>", () => {
    expect(clean("<<autonomous-loop>>").kind).toBe("injected");
    expect(clean("<<autonomous-loop-dynamic>>\nResume the loop.").kind).toBe("injected");
    expect(clean("  <<some-future-sentinel>> go").kind).toBe("injected");
  });

  it("skips a prompt that starts with a wrapper it doesn't know, rather than keep it", () => {
    expect(clean("<some-new-wrapper>Made by Claude Code.</some-new-wrapper>").kind).toBe(
      "injected",
    );
    expect(clean("<some-new-wrapper kind='x'>Words\nThen more.").kind).toBe("injected");
    expect(
      clean("<system-reminder>a</system-reminder>\n<some-new-wrapper>b</some-new-wrapper>").kind,
    ).toBe("injected");
  });

  it("keeps a prompt that starts with a tag a person types", () => {
    expect(kept('<div class="card">Why is this not centered?</div>')).toContain("centered");
    expect(kept("<!DOCTYPE html> is missing from my page")).toContain("missing");
  });

  it("keeps a tag in the middle of the person's words", () => {
    expect(kept("Why does <Suspense> flash here?")).toBe("Why does <Suspense> flash here?");
  });

  it("strips persisted output from a reply, and never skips a reply for a tag", () => {
    const reply = "The build passed.\n<persisted-output>\nFull log saved.\n</persisted-output>";
    expect(clean(reply, "assistant")).toEqual({
      kind: "keep",
      text: "The build passed.",
      truncated: false,
    });
    expect(clean("<Suspense> wraps the list now.", "assistant").kind).toBe("keep");
  });
});

describe("nesting", () => {
  it("strips a reminder nested in a reminder, tail and all", () => {
    const text = [
      "<system-reminder>outer",
      "<system-reminder>inner</system-reminder>",
      "outer tail that must not leak",
      "</system-reminder>",
      "The person's question?",
    ].join("\n");
    expect(kept(text)).toBe("The person's question?");
  });

  it("strips other blocks inside a block with it", () => {
    const text =
      "<cross-session-message><system-reminder>x</system-reminder>tail</cross-session-message>Hi there";
    expect(kept(text)).toBe("Hi there");
  });

  it("cuts to the end when a nested block leaves the outer one open", () => {
    expect(
      clean("Keep this.\n<system-reminder>a<system-reminder>b</system-reminder>leaked?"),
    ).toEqual({ kind: "keep", text: "Keep this.", truncated: false });
  });

  it("drops a stray close tag", () => {
    expect(kept("</system-reminder>Words.")).toBe("Words.");
  });
});

describe("slash commands", () => {
  it("never takes a command wrapper inside a reminder for the person's command", () => {
    const text = [
      "<system-reminder><command-name>/deploy</command-name>",
      "<command-args>prod</command-args></system-reminder>",
      "What does this function do?",
    ].join("\n");
    expect(kept(text)).toBe("What does this function do?");
  });

  it("cleans a command's arguments", () => {
    const text =
      "<command-name>/review</command-name><command-args>412 <system-reminder>hidden</system-reminder>\n now</command-args>";
    expect(stripInjected(text)).toBe("/review 412 now");
  });

  it("skips a wrapper whose command name is not a name", () => {
    expect(
      clean("<command-name>not a <b>name</b></command-name><command-args>x</command-args>").kind,
    ).toBe("injected");
  });

  it("keeps a typed command as typed", () => {
    expect(kept("/review 412")).toBe("/review 412");
  });

  it("rebuilds the typed line from Claude Code's command wrapper and drops the expansion", () => {
    const text = [
      "<command-message>review is running…</command-message>",
      "<command-name>/review</command-name>",
      "<command-args>412</command-args>",
      "Review pull request 412. Check the diff for bugs. (expanded skill text)",
    ].join("\n");
    expect(stripInjected(text)).toBe("/review 412");
  });

  it("keeps a command with no arguments", () => {
    expect(stripInjected("<command-name>/clear</command-name><command-args></command-args>")).toBe(
      "/clear",
    );
  });
});

describe("secrets", () => {
  it("masks a token in an ordinary prompt", () => {
    const text = kept(`Use ${GITHUB_TOKEN} to call the API and tell me why it 401s.`);
    expect(text).toContain(SECRET_MARK);
    expect(text).not.toContain(GITHUB_TOKEN);
  });

  it("masks a private key block", () => {
    const question = [
      "This key fails to load when the deploy script starts the worker on the staging box.",
      "It worked last week, before we rotated the keys and moved the service to the new host.",
      "The error says the format is wrong. What is wrong with it, and how should I check?",
    ].join("\n");
    const text = kept(`${question}\n${PEM}\n${question}`);
    expect(text).not.toContain("MIIEow");
  });

  it("drops a turn that is mostly secret", () => {
    const env = Array.from(
      { length: 8 },
      (_, i) => `API_${i}_SECRET=${j("sk_", "live_", "Zx9", "Ab3dE6gH9jK2mN5pQ8sT1")}`,
    ).join("\n");
    expect(clean(env).kind).toBe("secret");
  });

  it("never returns a secret that sat inside a stripped block's neighbour", () => {
    const text = `<system-reminder>x</system-reminder>${GITHUB_TOKEN} broke the deploy`;
    expect(kept(text)).not.toContain(GITHUB_TOKEN);
  });
});

describe("empty and long turns", () => {
  it("skips a text that is empty after cleaning", () => {
    expect(clean("   \n").kind).toBe("empty");
    expect(clean("<system-reminder>only this</system-reminder>").kind).toBe("empty");
    expect(clean("…").kind).toBe("empty");
  });

  it("keeps a turn in any script", () => {
    expect(kept("ビルドが失敗する理由は？")).toBe("ビルドが失敗する理由は？");
  });

  it("cuts a long text at the last paragraph break before the limit", () => {
    const paragraph = `${"word ".repeat(1_000).trim()}\n\n`;
    const text = paragraph.repeat(10);
    const cut = truncate(text);
    expect(cut.truncated).toBe(true);
    expect(Array.from(cut.text).length).toBeLessThanOrEqual(MAX_TURN_TEXT);
    expect(cut.text.endsWith("word")).toBe(true);
  });

  it("counts characters as code points, as the server does", () => {
    const text = "😀".repeat(MAX_TURN_TEXT);
    expect(truncate(text).truncated).toBe(false);
    const cut = truncate(`${text}😀`);
    expect(Array.from(cut.text).length).toBe(MAX_TURN_TEXT);
  });

  it("marks a cut turn as truncated", () => {
    const cleaned = clean("a".repeat(MAX_TURN_TEXT + 10));
    expect(cleaned.kind === "keep" && cleaned.truncated).toBe(true);
  });
});

describe("time", () => {
  it("strips in linear time on input built to defeat it", () => {
    const opens = "<system-reminder>".repeat(20_000);
    const halves = "<system-remind ".repeat(50_000);
    const start = performance.now();
    stripInjected(opens);
    stripInjected(halves);
    stripInjected("<command-name>".repeat(20_000));
    stripInjected(`<system-reminder>${"<system-reminder>x</system-reminder>".repeat(20_000)}`);
    stripInjected(`${"<".repeat(200_000)}${"a".repeat(200_000)}`);
    clean(`${"<abc ".repeat(50_000)}`);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
