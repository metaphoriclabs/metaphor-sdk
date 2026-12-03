import { describe, expect, it } from "vitest";
import {
  CAPTURE_BLOBS,
  CAPTURE_CLIENTS,
  CAPTURE_COUNTS,
  CAPTURE_DOUBLES,
  CAPTURE_LAYOUT,
  CAPTURE_OUTCOMES,
  captureClientOf,
  captureCountOf,
  captureCountsOf,
  captureEdgePoint,
  captureVersionOf,
  MAX_CAPTURE_COUNT,
} from "../src/capture.ts";

describe("what a capture's body names, as telemetry reads it", () => {
  it("takes each client on the list, and nothing else", () => {
    for (const client of CAPTURE_CLIENTS) expect(captureClientOf(client)).toBe(client);
    for (const other of ["Claude-Code", "claude-code ", "windsurf", "", 1, null, undefined, {}]) {
      expect(captureClientOf(other)).toBe("unknown");
    }
  });

  it("takes a version of three numbers with at most an alpha, beta or rc tag", () => {
    for (const version of ["0.0.0", "1.2.3", "10.20.30", "1.0.0-rc", "1.0.0-beta.2", "9999.0.1"]) {
      expect(captureVersionOf(version)).toBe(version);
    }
    for (const other of [
      "latest",
      "1.2",
      "v1.2.3",
      "1.2.3-myname",
      "1.2.3-rc.1.2",
      "1.2.3+build",
      "10000.0.0",
      "1.2.3\n",
      " 1.2.3",
      "1.2.3-beta.12345",
      1.2,
      null,
    ]) {
      expect(captureVersionOf(other)).toBe("unknown");
    }
  });

  it("takes a count that is a whole number from 0 to the most, else 0", () => {
    for (const count of [0, 1, 7, MAX_CAPTURE_COUNT]) expect(captureCountOf(count)).toBe(count);
    for (const other of [
      -1,
      1.5,
      MAX_CAPTURE_COUNT + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "3",
      true,
      null,
    ]) {
      expect(captureCountOf(other)).toBe(0);
    }
  });

  it("reads every count by name, ignoring names it doesn't know", () => {
    const counts = captureCountsOf({
      retries: 2,
      spool_dropped: 3,
      truncated: -4,
      skipped_secret: "5",
      someone_elses: 6,
    });
    expect(counts).toEqual({
      skipped_headless: 0,
      skipped_subagent: 0,
      skipped_denied: 0,
      skipped_paused: 0,
      skipped_secret: 0,
      truncated: 0,
      spool_dropped: 3,
      retries: 2,
    });
    expect(Object.keys(counts)).toEqual([...CAPTURE_COUNTS]);
    for (const nothing of [undefined, null, "retries", [1, 2], 5]) {
      expect(Object.values(captureCountsOf(nothing))).toEqual(CAPTURE_COUNTS.map(() => 0));
    }
  });

  it("reads no count from a body's prototype", () => {
    const counts = captureCountsOf(JSON.parse('{"__proto__": {"retries": 9}}'));
    expect(counts.retries).toBe(0);
  });
});

describe("a capture's telemetry point", () => {
  it("holds nothing of who sent a capture refused before its token was checked", () => {
    for (const outcome of CAPTURE_OUTCOMES) {
      const point = captureEdgePoint(outcome);
      expect(point.indexes).toEqual([""]);
      expect(Object.fromEntries(CAPTURE_BLOBS.map((name, at) => [name, point.blobs[at]]))).toEqual({
        layout: CAPTURE_LAYOUT,
        tenant: "",
        space: "",
        client: "unknown",
        version: "unknown",
        outcome,
      });
      expect(point.doubles).toEqual(CAPTURE_DOUBLES.map((name) => (name === "count" ? 1 : 0)));
    }
  });

  it("ends its doubles with the plugin's counts, in their order", () => {
    expect(CAPTURE_DOUBLES.slice(-CAPTURE_COUNTS.length)).toEqual([...CAPTURE_COUNTS]);
  });
});
