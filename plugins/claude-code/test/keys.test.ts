import { describe, expect, it } from "vitest";
import { CAPTURE_NAMESPACE, isTurnKey, turnKey, uuidV5 } from "../src/keys.ts";
import { hookInputOf } from "../src/payload.ts";
import { PROMPT_ID, promptPayload, SESSION } from "./fixtures.ts";

function ids(session = SESSION, prompt = PROMPT_ID) {
  const input = hookInputOf(promptPayload("x", { session_id: session, prompt_id: prompt }));
  if (input === undefined || input.kind !== "prompt" || input.turn === undefined) {
    throw new Error("fixture did not parse");
  }
  return { session: input.session, turn: input.turn };
}

describe("turn keys", () => {
  it("computes RFC 9562's UUIDv5 test vector", () => {
    // RFC 9562, appendix A.4: the DNS namespace and www.example.com.
    expect(uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
  });

  it("is a lowercase UUID the server accepts", () => {
    const { session, turn } = ids();
    const key = turnKey(session, turn, "user");
    expect(isTurnKey(key)).toBe(true);
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("is the same every time for one turn and role", () => {
    const { session, turn } = ids();
    expect(turnKey(session, turn, "assistant")).toBe(turnKey(session, turn, "assistant"));
    expect(turnKey(session, turn, "assistant")).toBe(
      uuidV5(CAPTURE_NAMESPACE, `${SESSION}\n${PROMPT_ID}\nassistant`),
    );
  });

  it("differs by role, turn and session", () => {
    const a = ids();
    const b = ids(SESSION, "1a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d");
    const c = ids("7f1c2d3e-4a5b-4c6d-8e7f-9a0b1c2d3e4f");
    const keys = new Set([
      turnKey(a.session, a.turn, "user"),
      turnKey(a.session, a.turn, "assistant"),
      turnKey(b.session, b.turn, "user"),
      turnKey(c.session, c.turn, "user"),
    ]);
    expect(keys.size).toBe(4);
  });
});

describe("hook input", () => {
  it("refuses an ID that could reach a path or carry text", () => {
    expect(
      hookInputOf(promptPayload("x", { session_id: ["..", "..", "etc"].join("/") })),
    ).toBeUndefined();
    const input = hookInputOf(promptPayload("x", { prompt_id: "a\nb" }));
    expect(input?.kind === "prompt" && input.turn).toBeUndefined();
  });

  it("refuses an event it does not know and a payload that is not an object", () => {
    expect(hookInputOf({ ...promptPayload("x"), hook_event_name: "PreToolUse" })).toBeUndefined();
    expect(hookInputOf([promptPayload("x")])).toBeUndefined();
    expect(hookInputOf(null)).toBeUndefined();
  });

  it("marks a hook fired inside a subagent", () => {
    const input = hookInputOf(promptPayload("x", { agent_id: "def456", agent_type: "Explore" }));
    expect(input?.kind === "prompt" && input.subagent).toBe(true);
  });
});
