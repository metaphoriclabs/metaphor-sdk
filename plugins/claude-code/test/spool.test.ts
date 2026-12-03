import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TurnKey, uuidV5 } from "../src/keys.ts";
import {
  COUNTS_FILE,
  count,
  deleteSpool,
  MAX_SPOOL_AGE_MS,
  MAX_SPOOL_BYTES,
  MAX_SPOOL_TURNS,
  SPOOL_DIR,
  type SpooledTurn,
  spool,
  spooled,
  takeCounts,
} from "../src/spool.ts";

let dataDir: string;
const NOW = Date.now();

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "capture-spool-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const keyOf = (n: number) => uuidV5("ac2bdbcb-4648-46d3-b3a9-13203c55fa9d", `t${n}`) as TurnKey;

const turn = (n: number, text = `turn ${n}`, at = NOW + n): SpooledTurn => ({
  key: keyOf(n),
  role: n % 2 === 0 ? "user" : "assistant",
  text,
  at,
});

const spoolFiles = () => readdirSync(join(dataDir, SPOOL_DIR));
const dropped = () => takeCounts(dataDir).spool_dropped ?? 0;

/** Writes `n` spooled turns straight to disk, each `modified` ms apart, oldest first. */
function fill(n: number, size: number, start = NOW - n): void {
  mkdirSync(join(dataDir, SPOOL_DIR), { recursive: true, mode: 0o700 });
  for (let i = 0; i < n; i += 1) {
    const value = turn(1_000_000 + i, "x".repeat(size), start + i);
    const path = join(dataDir, SPOOL_DIR, `${value.key}.json`);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    utimesSync(path, (start + i) / 1000, (start + i) / 1000);
  }
}

describe("the spool on disk", () => {
  it("writes each turn as a 0600 file in a 0700 directory", () => {
    spool(dataDir, turn(1));
    expect(statSync(join(dataDir, SPOOL_DIR)).mode & 0o777).toBe(0o700);
    for (const name of spoolFiles()) {
      expect(statSync(join(dataDir, SPOOL_DIR, name)).mode & 0o777).toBe(0o600);
    }
    count(dataDir, "skipped_paused");
    expect(statSync(join(dataDir, COUNTS_FILE)).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary file behind", () => {
    spool(dataDir, turn(1));
    spool(dataDir, turn(2));
    expect(spoolFiles().sort()).toEqual([`${keyOf(1)}.json`, `${keyOf(2)}.json`].sort());
  });

  it("keeps one file per key, the latest text winning", () => {
    spool(dataDir, turn(1, "first"));
    spool(dataDir, turn(1, "second"));
    expect(spooled(dataDir).map((t) => t.text)).toEqual(["second"]);
  });

  it("lists turns oldest first, a prompt before its reply", () => {
    spool(dataDir, { ...turn(3), at: NOW, role: "assistant" });
    spool(dataDir, { ...turn(2), at: NOW, role: "user" });
    spool(dataDir, { ...turn(1), at: NOW - 5 });
    expect(spooled(dataDir).map((t) => t.key)).toEqual([keyOf(1), keyOf(2), keyOf(3)]);
  });

  it("removes a file that is not a whole turn", () => {
    spool(dataDir, turn(1));
    writeFileSync(join(dataDir, SPOOL_DIR, `${keyOf(9)}.json`), '{"key": "trunc');
    expect(spooled(dataDir).map((t) => t.key)).toEqual([keyOf(1)]);
    expect(spoolFiles()).toEqual([`${keyOf(1)}.json`]);
  });
});

describe("the spool's caps", () => {
  it("holds at most MAX_SPOOL_TURNS turns, dropping the oldest and counting each", () => {
    fill(MAX_SPOOL_TURNS, 10);
    spool(dataDir, turn(1));
    expect(spoolFiles()).toHaveLength(MAX_SPOOL_TURNS);
    expect(spoolFiles()).toContain(`${keyOf(1)}.json`);
    expect(spoolFiles()).not.toContain(`${keyOf(1_000_000)}.json`);
    expect(dropped()).toBe(1);
  });

  it("holds at most MAX_SPOOL_BYTES", () => {
    const size = 1024 * 1024;
    fill(10, size);
    spool(dataDir, turn(1, "y".repeat(size)));
    const total = spoolFiles().reduce(
      (sum, name) => sum + statSync(join(dataDir, SPOOL_DIR, name)).size,
      0,
    );
    expect(total).toBeLessThanOrEqual(MAX_SPOOL_BYTES);
    expect(spoolFiles()).toContain(`${keyOf(1)}.json`);
    expect(dropped()).toBeGreaterThanOrEqual(1);
  });

  it("drops turns older than MAX_SPOOL_AGE_MS", () => {
    fill(3, 10, NOW - MAX_SPOOL_AGE_MS - 10_000);
    spool(dataDir, turn(1));
    expect(spoolFiles()).toEqual([`${keyOf(1)}.json`]);
    expect(dropped()).toBe(3);
  });

  it("clears a stale temporary file a killed run left", () => {
    mkdirSync(join(dataDir, SPOOL_DIR), { recursive: true });
    const temp = join(dataDir, SPOOL_DIR, ".deadbeef.tmp");
    writeFileSync(temp, '{"partial');
    utimesSync(temp, (NOW - 120_000) / 1000, (NOW - 120_000) / 1000);
    spool(dataDir, turn(1));
    expect(spoolFiles()).toEqual([`${keyOf(1)}.json`]);
  });
});

describe("counts", () => {
  it("adds up across hooks and sends that were never answered", () => {
    count(dataDir, "skipped_paused");
    count(dataDir, "skipped_paused");
    expect(takeCounts(dataDir)).toEqual({ skipped_paused: 2 });
    count(dataDir, "skipped_denied");
    expect(takeCounts(dataDir)).toEqual({ skipped_paused: 2, skipped_denied: 1 });
  });

  it("refuses a counts.log that is a symlink, and writes nothing through it", () => {
    const target = join(dataDir, "elsewhere.txt");
    writeFileSync(target, "");
    symlinkSync(target, join(dataDir, COUNTS_FILE));
    expect(() => count(dataDir, "skipped_paused")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("");
  });

  it("ignores a line it doesn't know", () => {
    writeFileSync(join(dataDir, COUNTS_FILE), "skipped_paused\nsomething else\n");
    expect(takeCounts(dataDir)).toEqual({ skipped_paused: 1 });
  });
});

describe("deleting", () => {
  it("removes the spool and every count", () => {
    spool(dataDir, turn(1));
    count(dataDir, "skipped_paused");
    takeCounts(dataDir);
    count(dataDir, "skipped_denied");
    deleteSpool(dataDir);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("is safe to run twice, and on a directory that doesn't exist", () => {
    deleteSpool(dataDir);
    deleteSpool(dataDir);
    deleteSpool(join(dataDir, "missing"));
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("keeps the controls file", () => {
    writeFileSync(join(dataDir, "capture.json"), '{"on": false}');
    spool(dataDir, turn(1));
    deleteSpool(dataDir);
    expect(readdirSync(dataDir)).toEqual(["capture.json"]);
    expect(readFileSync(join(dataDir, "capture.json"), "utf8")).toBe('{"on": false}');
  });
});
