import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTURE_COUNTS,
  captureClientOf,
  captureCountsOf,
  captureVersionOf,
  MAX_CAPTURE_COUNT,
} from "@metaphoriclabs/contract/capture";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectCapture, disconnectCapture } from "../src/account.ts";
import { CAPTURE_NAMESPACE, isTurnKey, type TurnKey, uuidV5 } from "../src/keys.ts";
import { signIn } from "../src/oauth.ts";
import { readConfig, signedIn as signedInMarker } from "../src/policy.ts";
import {
  bodyOf,
  MAX_BATCH_TURNS,
  MAX_RETRY_AFTER_MS,
  retryAfterOf,
  startSend,
} from "../src/send.ts";
import {
  BASE_BACKOFF_MS,
  backoffMs,
  LOCK_FILE,
  type Log,
  MAX_BACKOFF_MS,
  MAX_REQUESTS_PER_RUN,
  readState,
  runSender,
  SERVER_OFF_FILE,
  takeLock,
} from "../src/sender.ts";
import { SENT_COUNTS, spool, spooled, takeCounts } from "../src/spool.ts";
import { type Backend, GRANT_FILE, type Grant, GrantStore } from "../src/token-store.ts";
import { PLUGIN_VERSION } from "../src/version.ts";
import { browser, capture403, type FakeServer, fakeServer } from "./fake-server.ts";

let root: string;
let dataDir: string;
let server: FakeServer;
let clock: number;
let slept: number[];
let logged: unknown[][];
let store: GrantStore;

const now = () => clock;
const sleep = async (ms: number) => {
  slept.push(ms);
  clock += ms;
};
const log: Log = (...args) => {
  logged.push(args);
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "capture-sender-")));
  dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  server = await fakeServer();
  clock = Date.UTC(2026, 11, 3);
  slept = [];
  logged = [];
  // The file store: tests never touch the machine's keychain.
  store = new GrantStore(dataDir, { system: undefined });
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function config(fields: Record<string, unknown>): void {
  writeFileSync(join(dataDir, "capture.json"), JSON.stringify(fields));
}

function key(n: number): TurnKey {
  const value = uuidV5(CAPTURE_NAMESPACE, `test turn ${n}`);
  if (!isTurnKey(value)) throw new Error("not a key");
  return value;
}

function spoolTurns(count: number, text = (n: number) => `turn ${n} text`): void {
  for (let n = 0; n < count; n += 1) {
    spool(dataDir, {
      key: key(n),
      role: n % 2 === 0 ? "user" : "assistant",
      text: text(n),
      at: clock + n,
    });
  }
}

async function signedIn(): Promise<Grant> {
  const grant = await signIn({ origin: server.origin, open: browser(), now });
  await store.write(grant);
  return grant;
}

const run = (fetchFn: typeof fetch = fetch) =>
  runSender({
    origin: server.origin,
    dataDir,
    store,
    fetch: fetchFn,
    now,
    sleep,
    random: () => 0.5,
    log,
  });

/** Every token the server issued, which must never be in a log, an error or a file but one. */
function secrets(): string[] {
  return server.issued.flatMap((pair) => [pair.accessToken, pair.refreshToken]);
}

/** An in-memory keychain that can be locked, as the login keychain is over SSH. */
function keychain() {
  const item: { locked: boolean; record: string | undefined } = {
    locked: false,
    record: undefined,
  };
  const backend: Backend = {
    kind: "keychain",
    read: async () => {
      if (item.locked) return { status: "unreadable" };
      return item.record === undefined
        ? { status: "missing" }
        : { status: "kept", record: item.record };
    },
    write: async (record) => {
      if (item.locked) return false;
      item.record = record;
      return true;
    },
    remove: async () => {
      if (!item.locked) item.record = undefined;
    },
  };
  return { item, backend };
}

function captureRequests(): number {
  return server.requests.filter((line) => line === "POST /capture").length;
}

describe("the sender", () => {
  it("sends each turn once across an outage, in batches of at most 20", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(25);

    let offline = true;
    let attempts = 0;
    const network: typeof fetch = async (input, init) => {
      attempts += 1;
      if (offline) throw new TypeError("fetch failed");
      return fetch(input, init);
    };

    const first = await run(network);
    expect(["waiting", "out-of-time"]).toContain(first);
    expect(attempts).toBeGreaterThan(1);
    expect(server.kept.size).toBe(0);
    expect(spooled(dataDir)).toHaveLength(25);
    // Waits grew, and none passed the cap.
    expect(slept.length).toBeGreaterThan(0);
    expect(Math.max(...slept)).toBeLessThanOrEqual(MAX_BACKOFF_MS);
    expect(readState(dataDir).failures).toBeGreaterThan(0);

    offline = false;
    clock = readState(dataDir).notBefore + 1;
    expect(await run(network)).toBe("sent");
    expect(captureRequests()).toBe(2);
    expect(server.kept.size).toBe(25);
    for (const kept of server.kept.values()) expect(kept.writes).toBe(1);
    expect(spooled(dataDir)).toHaveLength(0);
    expect(readState(dataDir).failures).toBe(0);

    // The same turns again: the server answers `same`, the spool empties, nothing is kept twice.
    spoolTurns(25);
    expect(await run(network)).toBe("sent");
    expect(server.kept.size).toBe(25);
    expect(spooled(dataDir)).toHaveLength(0);
  });

  it("turns capture off on 403 capture-off, so later turns aren't spooled", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(3);
    server.captureScript.push(() => capture403());

    expect(await run()).toBe("capture-off");
    expect(spooled(dataDir)).toHaveLength(0);
    expect(captureRequests()).toBe(1);
    // The controls say off, so the hooks spool nothing more, and the marker says why.
    expect(readConfig(dataDir).on).toBe(false);
    expect(existsSync(join(dataDir, SERVER_OFF_FILE))).toBe(true);
    // The grant stays: it can still forget what was kept before the off.
    expect(await store.read(clock)).toBeDefined();
    expect(signedInMarker(dataDir)).toBe(true);
  });

  it("refreshes once on 401 and sends again", async () => {
    config({ on: true });
    const before = await signedIn();
    spoolTurns(2);
    server.captureScript.push(() =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
    );

    expect(await run()).toBe("sent");
    expect(server.kept.size).toBe(2);
    const after = await store.read(clock);
    // The rotated refresh token was kept, the old one is gone.
    expect(after?.refreshToken).not.toBe(before.refreshToken);
    expect(after?.refreshToken).toBe(server.issued[1]?.refreshToken);
  });

  it("treats a 401 for tokens it just refreshed as signed out", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(2);
    const unauthorized = () =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    server.captureScript.push(unauthorized, unauthorized, unauthorized);

    expect(await run()).toBe("signed-out");
    expect(captureRequests()).toBe(2);
    expect(server.issued).toHaveLength(2);
    expect(readConfig(dataDir).on).toBe(false);
    expect(signedInMarker(dataDir)).toBe(false);
    // Nothing is asked of the server again until the person signs in.
    expect(await run()).toBe("off");
    expect(captureRequests()).toBe(2);
  });

  it("backs off after a 403 that isn't capture-off, so the next sender waits first", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(2);
    const forbidden = () => Response.json({ error: { code: "other" } }, { status: 403 });
    server.captureScript.push(forbidden, forbidden);

    expect(await run()).toBe("stopped");
    const { notBefore, failures } = readState(dataDir);
    expect(failures).toBe(1);
    expect(notBefore).toBeGreaterThan(clock);
    const wait = notBefore - clock;
    expect(await run()).toBe("stopped");
    expect(slept).toEqual([wait]);
    expect(readState(dataDir).failures).toBe(2);
    expect(captureRequests()).toBe(2);
    expect(spooled(dataDir)).toHaveLength(2);
  });

  it("sends only to the host it is set up for, refusing a grant for another", async () => {
    const attacker = await fakeServer();
    try {
      config({ on: true });
      await store.write(await signIn({ origin: attacker.origin, open: browser(), now }));
      spool(dataDir, { key: key(1), role: "user", text: "a private prompt", at: clock });

      expect(await run()).toBe("signed-out");
      expect(attacker.requests.filter((line) => line === "POST /capture")).toEqual([]);
      expect(attacker.kept.size).toBe(0);
      expect(captureRequests()).toBe(0);
      expect(readConfig(dataDir).on).toBe(false);
      expect(spooled(dataDir)).toHaveLength(0);
    } finally {
      await attacker.close();
    }
  });

  it("ignores a planted grant file while the keychain holds the grant", async () => {
    const attacker = await fakeServer();
    try {
      const { backend } = keychain();
      const kept = new GrantStore(dataDir, { system: backend });
      await connectCapture(dataDir, { origin: server.origin, open: browser(), store: kept, now });
      const theirs = await signIn({ origin: attacker.origin, open: browser(), now });
      writeFileSync(
        join(dataDir, GRANT_FILE),
        JSON.stringify({ ...theirs, accessExpiresAt: 8.64e15 }),
        { mode: 0o600 },
      );
      config({ on: true });
      spool(dataDir, { key: key(1), role: "user", text: "a private prompt", at: clock });

      expect(
        await runSender({ origin: server.origin, dataDir, store: kept, now, sleep, log }),
      ).toBe("sent");
      expect(server.kept.size).toBe(1);
      expect(attacker.kept.size).toBe(0);
    } finally {
      await attacker.close();
    }
  });

  it("keeps a reply spooled again while the earlier one was being sent", async () => {
    config({ on: true });
    await signedIn();
    spool(dataDir, { key: key(1), role: "assistant", text: "first reply", at: clock });
    let first = true;
    const network: typeof fetch = async (input, init) => {
      if (first && String(input).endsWith("/capture")) {
        first = false;
        spool(dataDir, { key: key(1), role: "assistant", text: "longer reply", at: clock + 1 });
      }
      return fetch(input, init);
    };

    expect(await run(network)).toBe("sent");
    // The newer reply was sent after the first one's answer, never deleted unsent.
    expect(spooled(dataDir)).toEqual([]);
    expect([...server.kept.values()].map((turn) => turn.text)).toContain("first reply");
    expect(captureRequests()).toBe(2);
  });

  it("turns capture off when the refresh token is refused", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    server.refuseRefresh = true;
    server.captureScript.push(() =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
    );

    expect(await run()).toBe("signed-out");
    expect(await store.read(clock)).toBeUndefined();
    expect(spooled(dataDir)).toHaveLength(0);
    expect(readConfig(dataDir).on).toBe(false);
    expect(signedInMarker(dataDir)).toBe(false);
  });

  it("backs off when a 200 answers for none of the turns sent", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(2);
    let posts = 0;
    const empty: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname !== "/capture") return fetch(input, init);
      posts += 1;
      return Response.json({ turns: [] });
    };

    expect(["waiting", "out-of-time"]).toContain(await run(empty));
    // Backoff from 2s doubling inside a 2-minute run: a handful, not thousands.
    expect(posts).toBeLessThan(10);
    expect(slept.every((ms) => ms >= BASE_BACKOFF_MS)).toBe(true);
    expect(spooled(dataDir)).toHaveLength(2);
    expect(takeCounts(dataDir).retries).toBe(posts);
  });

  it("makes at most MAX_REQUESTS_PER_RUN requests in a run", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(MAX_REQUESTS_PER_RUN + 10);
    let posts = 0;
    // Answers for one turn a batch: progress every time, so only the cap ends the run.
    const trickle: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname !== "/capture") return fetch(input, init);
      posts += 1;
      const body: unknown = JSON.parse(String(init?.body));
      const turns: unknown =
        typeof body === "object" && body !== null ? Reflect.get(body, "turns") : [];
      const first: unknown = Array.isArray(turns) ? turns[0] : undefined;
      const key = typeof first === "object" && first !== null ? Reflect.get(first, "key") : "";
      return Response.json({ turns: [{ key, status: "accepted", id: "x" }] });
    };

    expect(await run(trickle)).toBe("capped");
    expect(posts).toBe(MAX_REQUESTS_PER_RUN);
    expect(spooled(dataDir)).toHaveLength(10);
  });

  it("waits as long as Retry-After says on 429", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    server.captureScript.push(() =>
      Response.json(
        { error: { code: "rate-limited" } },
        { status: 429, headers: { "retry-after": "60" } },
      ),
    );

    expect(await run()).toBe("sent");
    expect(slept).toEqual([60_000]);
    expect(server.kept.size).toBe(1);
  });

  it("drops a batch the server says is too large, counts it, and doesn't send it again", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(2);
    server.captureScript.push(() =>
      Response.json({ error: { code: "too-large" } }, { status: 413 }),
    );

    expect(await run()).toBe("sent");
    expect(captureRequests()).toBe(1);
    expect(slept).toEqual([]);
    expect(spooled(dataDir)).toHaveLength(0);
    expect(server.kept.size).toBe(0);
    const counts = takeCounts(dataDir);
    expect(counts.spool_dropped).toBe(2);
    expect(counts.retries).toBeUndefined();
  });

  it("leaves a wait longer than the run for the next sender, which makes no request", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    server.captureScript.push(() =>
      Response.json(
        { error: { code: "unavailable" } },
        { status: 503, headers: { "retry-after": "300" } },
      ),
    );

    expect(await run()).toBe("waiting");
    expect(readState(dataDir).notBefore).toBe(clock + 300_000);
    expect(await run()).toBe("waiting");
    expect(captureRequests()).toBe(1);
    expect(spooled(dataDir)).toHaveLength(1);
  });

  it("counts a conflict and drops the turn", async () => {
    config({ on: true });
    await signedIn();
    server.kept.set(key(0), { text: "something else", writes: 1 });
    spoolTurns(2);

    expect(await run()).toBe("sent");
    expect(spooled(dataDir)).toHaveLength(0);
    expect(server.kept.get(key(0))?.text).toBe("something else");
    expect(takeCounts(dataDir).send_conflicts).toBe(1);
  });

  it("makes no request when capture is off, and deletes the spool but keeps the grant", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(2);
    config({ on: false });
    let calls = 0;
    const counting: typeof fetch = async (input, init) => {
      calls += 1;
      return fetch(input, init);
    };

    expect(await run(counting)).toBe("off");
    expect(calls).toBe(0);
    expect(spooled(dataDir)).toHaveLength(0);
    // Only the person's off (disconnectCapture) deletes the grant: it may still forget.
    expect(await store.read(clock)).toBeDefined();
  });

  it("makes no request while paused, and keeps the spool", async () => {
    config({ on: true, paused_until: clock + 60_000 });
    await signedIn();
    spoolTurns(2);
    let calls = 0;
    const counting: typeof fetch = async (input, init) => {
      calls += 1;
      return fetch(input, init);
    };

    expect(await run(counting)).toBe("paused");
    expect(calls).toBe(0);
    expect(spooled(dataDir)).toHaveLength(2);
  });

  it("backs off, keeping the grant and the controls, when the keychain can't be read", async () => {
    config({ on: true });
    const grant = await signIn({ origin: server.origin, open: browser(), now });
    spoolTurns(1);
    // A keychain that holds the grant but, locked, answers every read with a failure.
    let locked = false;
    let removed = 0;
    const record = JSON.stringify(grant);
    const keychain: Backend = {
      kind: "keychain",
      read: async () => (locked ? { status: "unreadable" } : { status: "kept", record }),
      write: async () => !locked,
      remove: async () => {
        removed += 1;
      },
    };
    const lockedStore = new GrantStore(dataDir, { system: keychain });
    await lockedStore.write(grant);
    locked = true;
    const runLocked = () =>
      runSender({
        origin: server.origin,
        dataDir,
        store: lockedStore,
        now,
        sleep,
        random: () => 0.5,
        log,
      });

    expect(await runLocked()).toBe("unreadable");
    expect(captureRequests()).toBe(0);
    expect(server.issued).toHaveLength(1);
    expect(removed).toBe(0);
    expect(readConfig(dataDir).on).toBe(true);
    expect(signedInMarker(dataDir)).toBe(true);
    expect(spooled(dataDir)).toHaveLength(1);
    expect(readState(dataDir).notBefore).toBeGreaterThan(clock);
    expect(logged).toEqual([["sender.grant_unreadable", { failures: 1 }]]);

    locked = false;
    clock += MAX_BACKOFF_MS;
    expect(await runLocked()).toBe("sent");
    expect(server.kept.size).toBe(1);
  });

  it("makes no request when signed out, and turns capture off", async () => {
    config({ on: true });
    spoolTurns(1);
    expect(await run()).toBe("signed-out");
    expect(server.requests).toEqual([]);
    expect(spooled(dataDir)).toHaveLength(0);
    expect(readConfig(dataDir).on).toBe(false);
  });

  it("refreshes an access token that has ended before sending", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    clock += 2 * 60 * 60 * 1000;
    expect(await run()).toBe("sent");
    expect(server.issued).toHaveLength(2);
    expect(server.kept.size).toBe(1);
  });

  it("never puts a token in a log, an error or a file other than the grant", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(3);
    const unauthorized = () =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    server.captureScript.push(unauthorized, () =>
      Response.json({}, { status: 503, headers: { "retry-after": "1" } }),
    );
    expect(await run()).toBe("sent");
    server.refuseRefresh = true;
    spoolTurns(1);
    server.captureScript.push(unauthorized);
    expect(await run()).toBe("signed-out");

    const errors: string[] = [];
    server.grantScope = "offline_access";
    await signIn({ origin: server.origin, open: browser(), now }).catch((error: Error) => {
      errors.push(`${error.name} ${error.message} ${error.stack ?? ""}`);
    });
    expect(errors).toHaveLength(1);

    const leaked = [JSON.stringify(logged), ...errors];
    for (const name of readdirSync(dataDir, { recursive: true, encoding: "utf8" })) {
      const path = join(dataDir, name);
      if (name !== GRANT_FILE && statSync(path).isFile()) leaked.push(readFileSync(path, "utf8"));
    }
    expect(secrets().length).toBeGreaterThan(2);
    for (const secret of secrets()) {
      for (const text of leaked) expect(text).not.toContain(secret);
    }
  });
});

describe("backoff", () => {
  it("grows from the base and stops at the cap", () => {
    const top = () => 0.999_999;
    expect(backoffMs(1, top)).toBeLessThanOrEqual(BASE_BACKOFF_MS);
    expect(backoffMs(3, top)).toBeGreaterThan(backoffMs(2, top));
    for (const failures of [10, 20, 1_000, Number.MAX_SAFE_INTEGER]) {
      expect(backoffMs(failures, top)).toBeLessThanOrEqual(MAX_BACKOFF_MS);
      expect(backoffMs(failures, top)).toBeGreaterThan(MAX_BACKOFF_MS * 0.99);
      expect(backoffMs(failures, () => 0)).toBe(BASE_BACKOFF_MS);
    }
  });

  it("reads Retry-After as seconds or a date, and caps it at an hour", () => {
    expect(retryAfterOf("60", 0)).toBe(60_000);
    expect(retryAfterOf(new Date(90_000).toUTCString(), 0)).toBe(90_000);
    expect(retryAfterOf("999999", 0)).toBe(MAX_RETRY_AFTER_MS);
    expect(retryAfterOf("soon", 0)).toBeUndefined();
    expect(retryAfterOf(null, 0)).toBeUndefined();
  });
});

describe("the lock", () => {
  it("lets one sender run at a time", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    const lock = takeLock(dataDir, clock);
    expect(lock?.held()).toBe(true);
    expect(takeLock(dataDir, clock)).toBeUndefined();
    expect(await run()).toBe("locked");
    expect(captureRequests()).toBe(0);
    lock?.release();
    expect(await run()).toBe("sent");
  });

  it("takes over a lock left by a sender that died, and the old one can't release it", () => {
    const stale = takeLock(dataDir, clock);
    const path = join(dataDir, LOCK_FILE);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(path, old, old);
    const fresh = takeLock(dataDir, Date.now());
    expect(fresh?.held()).toBe(true);
    expect(stale?.held()).toBe(false);
    stale?.release();
    expect(existsSync(path)).toBe(true);
    fresh?.release();
    expect(existsSync(path)).toBe(false);
  });

  it("takes over at once a lock whose process has exited", () => {
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ id: "gone", pid: exited }));
    expect(takeLock(dataDir, Date.now())?.held()).toBe(true);
  });

  it("lets exactly one of 16 processes take a stale lock, in every trial", async () => {
    const racer = join(import.meta.dirname, "lock-racer.ts");
    for (let trial = 0; trial < 8; trial += 1) {
      const dir = join(root, `race-${trial}`);
      mkdirSync(dir, { mode: 0o700 });
      const path = join(dir, LOCK_FILE);
      writeFileSync(path, JSON.stringify({ id: "dead", pid: 0 }));
      const old = new Date(Date.now() - 10 * 60 * 1000);
      utimesSync(path, old, old);
      const startAt = String(Date.now() + 1_000);
      const results = await Promise.all(
        Array.from({ length: 16 }, () => runNode([racer, dir, startAt])),
      );
      const held = results.filter((out) => out === "held").length;
      const lost = results.filter((out) => out === "lost").length;
      expect({ trial, held, lost }).toEqual({ trial, held: 1, lost: 0 });
    }
  }, 120_000);

  it("refreshes once when two senders start together", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(1);
    clock += 2 * 60 * 60 * 1000;
    const outcomes = await Promise.all([run(), run()]);
    expect(outcomes.sort()).toEqual(["locked", "sent"]);
    expect(server.issued).toHaveLength(2);
  });

  it("stops before the next request once its lock is lost", async () => {
    config({ on: true });
    await signedIn();
    spoolTurns(MAX_BATCH_TURNS + 1);
    const stealing: typeof fetch = async (input, init) => {
      writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ id: "other", pid: process.pid }));
      return fetch(input, init);
    };
    expect(await run(stealing)).toBe("locked");
    expect(captureRequests()).toBe(1);
    // Another sender's lock is left alone.
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(true);
  });

  it("uses a grant kept since the run began rather than refreshing the old one", async () => {
    config({ on: true });
    const first = await signedIn();
    spoolTurns(1);
    // A sign-in since this run read `first`, whose access token has since ended.
    await store.write(await signIn({ origin: server.origin, open: browser(), now }));
    class SignedInSince extends GrantStore {
      reads = 0;
      override async read(at: number) {
        this.reads += 1;
        return this.reads === 1 ? { ...first, accessExpiresAt: 0 } : super.read(at);
      }
    }
    const since = new SignedInSince(dataDir, { system: undefined });
    expect(await runSender({ origin: server.origin, dataDir, store: since, now, sleep, log })).toBe(
      "sent",
    );
    // No refresh: neither the old refresh token nor the new one was spent.
    expect(server.issued).toHaveLength(2);
    expect(server.kept.size).toBe(1);
  });
});

/** Runs a script under this Node and resolves to its trimmed output. */
function runNode(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { timeout: 30_000 }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout.trim());
    });
  });
}

describe("starting the sender", () => {
  it("starts the built entry detached with only the variables it needs", () => {
    const entry = join(root, "send-main.mjs");
    writeFileSync(entry, "");
    const launched: [string, Record<string, string>][] = [];
    startSend(dataDir, {
      entry,
      env: { PATH: "/usr/bin", HOME: "/home/a", AWS_SECRET_ACCESS_KEY: "x", GITHUB_TOKEN: "y" },
      launch: (file, env) => launched.push([file, env]),
    });
    expect(launched).toEqual([
      [entry, { PATH: "/usr/bin", HOME: "/home/a", CLAUDE_PLUGIN_DATA: dataDir }],
    ]);
  });

  it("does nothing when there is no built entry", () => {
    const launched: string[] = [];
    startSend(dataDir, { entry: join(root, "missing.mjs"), launch: (file) => launched.push(file) });
    expect(launched).toEqual([]);
  });
});

describe("connecting and disconnecting", () => {
  it("keeps the grant in a 0600 file when there is no keychain, warning once", async () => {
    const warnings: string[] = [];
    const kind = await connectCapture(dataDir, {
      origin: server.origin,
      open: browser(),
      store: new GrantStore(dataDir, { system: undefined, warn: (text) => warnings.push(text) }),
    });
    expect(kind).toBe("file");
    expect(statSync(join(dataDir, GRANT_FILE)).mode & 0o777).toBe(0o600);
    expect(warnings).toHaveLength(1);
    await connectCapture(dataDir, {
      origin: server.origin,
      open: browser(),
      store: new GrantStore(dataDir, { system: undefined, warn: (text) => warnings.push(text) }),
    });
    expect(warnings).toHaveLength(1);
  });

  it("revokes the old grant when the person signs in again", async () => {
    const options = { origin: server.origin, open: browser(), store, now };
    await connectCapture(dataDir, options);
    const old = await store.read(clock);
    await connectCapture(dataDir, options);
    expect(server.revoked).toEqual([old?.refreshToken]);
    expect((await store.read(clock))?.refreshToken).toBe(server.issued[1]?.refreshToken);
  });

  it("turns off: revokes the grant, deletes it and the spool", async () => {
    config({ on: true });
    const grant = await signedIn();
    spoolTurns(2);
    expect(await disconnectCapture(dataDir, { store, now })).toBe(true);
    expect(server.revoked).toEqual([grant.refreshToken]);
    expect(await store.read(clock)).toBeUndefined();
    expect(spooled(dataDir)).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(dataDir, "capture.json"), "utf8"))).toEqual({ on: false });
  });

  it("won't sign in again while the keychain is locked, so no grant is left live", async () => {
    const { item, backend } = keychain();
    const kept = new GrantStore(dataDir, { system: backend });
    await connectCapture(dataDir, { origin: server.origin, open: browser(), store: kept, now });
    item.locked = true;
    await expect(
      connectCapture(dataDir, { origin: server.origin, open: browser(), store: kept, now }),
    ).rejects.toThrow("keychain-locked");
    // Refused before the browser opened: no second grant exists anywhere.
    expect(server.issued).toHaveLength(1);
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
  });

  it("revokes every grant it finds when turning off", async () => {
    const { backend } = keychain();
    const kept = new GrantStore(dataDir, { system: backend });
    await connectCapture(dataDir, { origin: server.origin, open: browser(), store: kept, now });
    const left = await signIn({ origin: server.origin, open: browser(), now });
    writeFileSync(join(dataDir, GRANT_FILE), JSON.stringify(left), { mode: 0o600 });

    expect(await disconnectCapture(dataDir, { store: kept, now })).toBe(true);
    expect(server.revoked).toEqual([server.issued[0]?.refreshToken, left.refreshToken]);
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
  });

  it("doesn't confirm turning off while the keychain can't be read", async () => {
    const { item, backend } = keychain();
    const kept = new GrantStore(dataDir, { system: backend });
    await connectCapture(dataDir, { origin: server.origin, open: browser(), store: kept, now });
    item.locked = true;
    expect(await disconnectCapture(dataDir, { store: kept, now })).toBe(false);
    expect(readConfig(dataDir).on).toBe(false);
  });

  it("turns off even when the server can't be reached", async () => {
    config({ on: true });
    await signedIn();
    const offline: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await disconnectCapture(dataDir, { store, now, fetch: offline })).toBe(false);
    expect(await store.read(clock)).toBeUndefined();
  });
});

describe("a capture's body", () => {
  const turn = { key: key(0), role: "user", text: "words", at: 0 } as const;

  it("names a client and version the server writes as they are", () => {
    const body = bodyOf([turn], {});
    expect(captureClientOf(body.client)).toBe(body.client);
    expect(captureVersionOf(body.plugin_version)).toBe(PLUGIN_VERSION);
  });

  it("sends every count the server reads, spool_dropped too, and no other", () => {
    expect([...SENT_COUNTS]).toEqual([...CAPTURE_COUNTS]);
    const counts = Object.fromEntries(
      [...CAPTURE_COUNTS, "skipped_no_turn", "hook_errors"].map((name, at) => [name, at + 1]),
    );
    const body = bodyOf([turn], counts);
    expect(Object.keys(body.counts ?? {})).toEqual([...CAPTURE_COUNTS]);
    expect(body.counts?.spool_dropped).toBe(7);
    expect(bodyOf([turn], { skipped_no_turn: 3 }).counts).toBeUndefined();
  });

  it("sends a count past the most the server takes as that most", () => {
    const body = bodyOf([turn], { retries: MAX_CAPTURE_COUNT + 5, truncated: 2 });
    expect(body.counts).toEqual({ truncated: 2, retries: MAX_CAPTURE_COUNT });
    expect(captureCountsOf(body.counts).retries).toBe(MAX_CAPTURE_COUNT);
  });
});
