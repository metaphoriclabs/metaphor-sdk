import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAPTURE_NAMESPACE, isTurnKey, type TurnKey, uuidV5 } from "../src/keys.ts";
import {
  countKeys,
  deleteLedgers,
  forgotten,
  LEDGER_DIR,
  LEDGER_MAX_AGE_MS,
  pruneLedgers,
  record,
  takeKeys,
} from "../src/ledger.ts";
import { type SessionId, sessionIdOf } from "../src/payload.ts";

let root: string;
let dataDir: string;

const A = sessionIdOf("session-a") as SessionId;
const B = sessionIdOf("session-b") as SessionId;

function key(n: number): TurnKey {
  const value = uuidV5(CAPTURE_NAMESPACE, `ledger turn ${n}`);
  if (!isTurnKey(value)) throw new Error("not a key");
  return value;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "capture-ledger-")));
  dataDir = join(root, "data");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the session ledger", () => {
  it("keeps each session's keys apart, each once, in files only the person can read", () => {
    record(dataDir, A, key(1));
    record(dataDir, A, key(1));
    record(dataDir, A, key(2));
    record(dataDir, B, key(3));
    expect(countKeys(dataDir, A)).toBe(2);
    expect(countKeys(dataDir, B)).toBe(1);
    const dir = join(dataDir, LEDGER_DIR);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(dir)) {
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
      // Named by a hash, never by the session ID.
      expect(name).toMatch(/^[0-9a-f]{64}\.log$/);
    }
  });

  it("keeps a key recorded while a forget is under way, and takes again what wasn't forgotten", () => {
    record(dataDir, A, key(1));
    record(dataDir, A, key(2));
    expect(takeKeys(dataDir, A)).toEqual([key(1), key(2)]);
    // A hook spools while the forget runs.
    record(dataDir, A, key(3));
    forgotten(dataDir, A, [key(1)]);
    expect(countKeys(dataDir, A)).toBe(2);
    expect(takeKeys(dataDir, A).sort()).toEqual([key(2), key(3)].sort());
    forgotten(dataDir, A, [key(2), key(3)]);
    expect(countKeys(dataDir, A)).toBe(0);
    expect(readdirSync(join(dataDir, LEDGER_DIR))).toEqual([]);
  });

  it("ignores lines that aren't keys", () => {
    record(dataDir, A, key(1));
    const [name] = readdirSync(join(dataDir, LEDGER_DIR));
    writeFileSync(join(dataDir, LEDGER_DIR, name ?? ""), `${key(1)}\nnot a key\n../x\n`);
    expect(takeKeys(dataDir, A)).toEqual([key(1)]);
  });

  it("refuses a ledger that is a symlink", () => {
    record(dataDir, A, key(1));
    const [name] = readdirSync(join(dataDir, LEDGER_DIR));
    const path = join(dataDir, LEDGER_DIR, name ?? "");
    rmSync(path);
    const elsewhere = join(root, "elsewhere");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, path);
    expect(() => record(dataDir, A, key(2))).toThrow();
  });

  it("deletes a ledger not written for 30 days, and keeps a newer one", () => {
    record(dataDir, A, key(1));
    record(dataDir, B, key(2));
    const dir = join(dataDir, LEDGER_DIR);
    const now = Date.now();
    const old = new Date(now - LEDGER_MAX_AGE_MS - 1000);
    const [first] = readdirSync(dir);
    utimesSync(join(dir, first ?? ""), old, old);
    pruneLedgers(dataDir, now);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("deletes every ledger on off", () => {
    record(dataDir, A, key(1));
    takeKeys(dataDir, A);
    record(dataDir, B, key(2));
    deleteLedgers(dataDir);
    expect(countKeys(dataDir, A)).toBe(0);
    expect(countKeys(dataDir, B)).toBe(0);
  });
});
