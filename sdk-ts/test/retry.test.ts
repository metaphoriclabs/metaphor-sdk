// How long the client waits before it sends a call again.

import { describe, expect, it } from "vitest";
import { backoffMs, MAX_RETRY_AFTER_SECONDS, retryAfterOf } from "../src/retry.ts";

const NOW = Date.parse("2027-01-31T09:30:00Z");

describe("retryAfterOf", () => {
  it.each([
    ["0", 0],
    ["30", 30],
    ["  7 ", 7],
    ["86400", 86_400],
  ])("reads seconds: %j", (header, seconds) => {
    expect(retryAfterOf(header, NOW)).toBe(seconds);
  });

  it("reads seconds past what a number holds as the longest wait, not as none", () => {
    expect(retryAfterOf("99999999999999999999", NOW)).toBe(Number.MAX_SAFE_INTEGER);
    expect(retryAfterOf("9".repeat(400), NOW)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("reads a date, rounding up", () => {
    expect(retryAfterOf("Sun, 31 Jan 2027 09:30:10 GMT", NOW)).toBe(10);
    expect(retryAfterOf("Sun, 31 Jan 2027 09:29:00 GMT", NOW)).toBe(0);
  });

  it.each([
    null,
    "",
    "-1",
    "1.5",
    "soon",
    "1e3",
    "Mon, 2026",
    "Fri, 1",
    "Sun, 31 Jan 2027 09:30:10",
    "Sun, 31 Jan 2027 09:30:10 +0100",
    "Sun, 01/31/2027 09:30:10",
  ])("reads no wait from %j", (header) => {
    expect(retryAfterOf(header, NOW)).toBeNull();
  });
});

describe("backoffMs", () => {
  it("doubles from half a second to at most 8, with jitter in its upper half", () => {
    expect([0, 1, 2, 3, 4, 10].map((attempt) => backoffMs(attempt, () => 0))).toEqual([
      250, 500, 1000, 2000, 4000, 4000,
    ]);
    expect([0, 1, 4, 10].map((attempt) => backoffMs(attempt, () => 0.999_999))).toEqual([
      499, 999, 7999, 7999,
    ]);
  });

  it("never sleeps past the contract's 60 seconds", () => {
    expect(MAX_RETRY_AFTER_SECONDS).toBe(60);
  });
});
