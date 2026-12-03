import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { argsOf, type CommandContext, runCommand, USAGE } from "../src/command.ts";
import { FORGET_PATH, MAX_FORGET_KEYS } from "../src/forget.ts";
import { turnKey } from "../src/keys.ts";
import { countKeys, LEDGER_DIR } from "../src/ledger.ts";
import { hookInputOf, type SessionId, sessionIdOf } from "../src/payload.ts";
import { readConfig, signedIn } from "../src/policy.ts";
import { run } from "../src/run.ts";
import { runSender, SERVER_OFF_FILE, takeLock } from "../src/sender.ts";
import { spooled } from "../src/spool.ts";
import { GRANT_FILE, GrantStore } from "../src/token-store.ts";
import { browser, capture403, type FakeServer, fakeServer } from "./fake-server.ts";
import { ATTENDED, gitRepo, promptPayload, stopPayload } from "./fixtures.ts";

let root: string;
let dataDir: string;
let repo: string;
let server: FakeServer;
let store: GrantStore;
let clock: number;

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";

function session(id: string): SessionId {
  const value = sessionIdOf(id);
  if (value === undefined) throw new Error("not a session");
  return value;
}

const promptId = (n: number) => `0a1b2c3d-4e5f-4a6b-8c7d-${n.toString(16).padStart(12, "0")}`;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "capture-command-")));
  dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  repo = gitRepo(join(root, "repo"), "git@git.example.com:acme/app");
  server = await fakeServer();
  // The file store: tests never touch the machine's keychain.
  store = new GrantStore(dataDir, { system: undefined });
  clock = Date.UTC(2026, 11, 3);
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function context(extra: Partial<CommandContext> = {}): CommandContext {
  return {
    dataDir,
    session: session(ONE),
    store,
    origin: server.origin,
    open: browser(),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...extra,
  };
}

const command = (words: string[], extra: Partial<CommandContext> = {}) =>
  runCommand(words, context(extra));

/** One turn of `id`: the person's prompt and Claude's reply, through the real hooks. */
function turn(id: string, n: number): void {
  const env = { CLAUDE_PLUGIN_DATA: dataDir, ...ATTENDED };
  const extra = { session_id: id, prompt_id: promptId(n), cwd: repo };
  run(JSON.stringify(promptPayload(`Prompt ${n} of ${id}`, extra)), env);
  run(JSON.stringify(stopPayload(`Reply ${n} of ${id}`, extra)), env);
}

/** The two keys of turn `n` of `id`, as the hooks make them. */
function keysOf(id: string, n: number): string[] {
  const input = hookInputOf(promptPayload("x", { session_id: id, prompt_id: promptId(n) }));
  if (input?.kind !== "prompt" || input.turn === undefined) throw new Error("no turn");
  return [
    turnKey(input.session, input.turn, "user"),
    turnKey(input.session, input.turn, "assistant"),
  ];
}

const send = () =>
  runSender({
    origin: server.origin,
    dataDir,
    store,
    now: () => clock,
    sleep: async () => {},
    random: () => 0.5,
    log: () => {},
  });

async function allowed(): Promise<void> {
  expect(await command(["allow"])).toContain("Automatic capture is on.");
}

describe("on", () => {
  it("says what is sent and where, and changes nothing", async () => {
    const text = await command(["on"]);
    expect(text).toContain("What is sent");
    expect(text).toContain(new URL(server.origin).host);
    expect(text).toContain("/metaphor:capture allow");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(server.requests).toEqual([]);
  });
});

describe("allow", () => {
  it("signs in through the browser and turns capture on", async () => {
    const text = await command(["allow"]);
    expect(text).toContain("Signed in, kept in a file only you can read");
    expect(readConfig(dataDir).on).toBe(true);
    expect(signedIn(dataDir)).toBe(true);
    expect(server.authorizeUrls).toHaveLength(1);
  });

  it("doesn't sign in again when a grant for the host is kept", async () => {
    await allowed();
    await command(["off"]);
    await allowed();
    expect(server.authorizeUrls).toHaveLength(2);
    await command(["allow"]);
    expect(server.authorizeUrls).toHaveLength(2);
  });

  it("stays off when the sign-in fails", async () => {
    const text = await command(["allow"], {
      open: async () => {
        throw new Error("no browser");
      },
    });
    expect(text).toMatch(/stays off|didn't finish/);
    expect(readConfig(dataDir).on).toBe(false);
    expect(signedIn(dataDir)).toBe(false);
  });

  it("clears Metaphor's off, and says the console may still be off", async () => {
    await allowed();
    turn(ONE, 1);
    server.captureScript.push(() => capture403());
    expect(await send()).toBe("capture-off");
    expect(await command(["status"])).toContain("Metaphor turned capture off");

    const text = await command(["allow"]);
    expect(text).toContain("still off in the console");
    expect(existsSync(join(dataDir, SERVER_OFF_FILE))).toBe(false);
    expect(readConfig(dataDir).on).toBe(true);
    // The grant was kept through the off, so no second sign-in.
    expect(server.authorizeUrls).toHaveLength(1);
  });
});

describe("off", () => {
  it("revokes and deletes the grant, and deletes the spool and the session ledger", async () => {
    await allowed();
    turn(ONE, 1);
    turn(TWO, 1);
    expect(spooled(dataDir)).toHaveLength(4);
    expect(countKeys(dataDir, session(ONE))).toBe(2);
    const refresh = server.issued[0]?.refreshToken;

    const text = await command(["off"]);
    expect(text).toContain("Automatic capture is off.");
    expect(text).not.toContain("couldn't confirm");
    expect(server.revoked).toEqual([refresh]);
    expect(await store.read(clock)).toBeUndefined();
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
    expect(signedIn(dataDir)).toBe(false);
    expect(spooled(dataDir)).toHaveLength(0);
    expect(existsSync(join(dataDir, LEDGER_DIR))).toBe(false);
    expect(readConfig(dataDir).on).toBe(false);
    // Nothing waiting was sent on the way out.
    expect(server.kept.size).toBe(0);
  });

  it("spools nothing after it", async () => {
    await allowed();
    await command(["off"]);
    turn(ONE, 1);
    expect(spooled(dataDir)).toHaveLength(0);
    expect(existsSync(join(dataDir, LEDGER_DIR))).toBe(false);
  });

  it("revokes and deletes the grant even when the ledger can't be deleted", async () => {
    await allowed();
    turn(ONE, 1);
    const stuck = join(dataDir, LEDGER_DIR, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "turn"), "");
    chmodSync(stuck, 0o000);
    try {
      await expect(command(["off"])).rejects.toThrow();
    } finally {
      chmodSync(stuck, 0o700);
    }
    expect(server.revoked).toHaveLength(1);
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
    expect(signedIn(dataDir)).toBe(false);
    expect(readConfig(dataDir).on).toBe(false);
  });

  it("deletes the server's off", async () => {
    await allowed();
    turn(ONE, 1);
    server.captureScript.push(() => capture403());
    await send();
    await command(["off"]);
    expect(existsSync(join(dataDir, SERVER_OFF_FILE))).toBe(false);
  });
});

describe("forget-session", () => {
  it("forgets exactly this session's captured turns, and none of another's", async () => {
    await allowed();
    for (let n = 0; n < 30; n += 1) turn(ONE, n);
    for (let n = 0; n < 3; n += 1) turn(TWO, n);
    expect(await send()).toBe("sent");
    expect(server.kept.size).toBe(66);

    const text = await command(["forget-session"]);
    expect(text).toContain("Forgot 60 turns this session captured.");
    const mine = Array.from({ length: 30 }, (_, n) => keysOf(ONE, n)).flat();
    const theirs = Array.from({ length: 3 }, (_, n) => keysOf(TWO, n)).flat();
    // In batches of at most 50, each key once.
    expect(server.forgets.map((keys) => keys.length)).toEqual([MAX_FORGET_KEYS, 10]);
    expect(server.forgets.flat().sort()).toEqual([...mine].sort());
    expect([...server.kept.keys()].sort()).toEqual([...theirs].sort());
    expect(countKeys(dataDir, session(ONE))).toBe(0);
    expect(countKeys(dataDir, session(TWO))).toBe(6);
    // A second forget has nothing left to send.
    expect(await command(["forget-session"])).toBe("This session has no captured turns to forget.");
    expect(server.forgets).toHaveLength(2);
  });

  it("deletes this session's unsent turns here, and leaves another's to be sent", async () => {
    await allowed();
    turn(ONE, 1);
    turn(TWO, 1);
    const text = await command(["forget-session"]);
    expect(text).toContain("2 turns had not been sent yet, and were deleted here.");
    expect(
      spooled(dataDir)
        .map((entry) => entry.key)
        .sort(),
    ).toEqual(keysOf(TWO, 1).sort());
    expect(await send()).toBe("sent");
    expect([...server.kept.keys()].sort()).toEqual(keysOf(TWO, 1).sort());
  });

  it("says which turns were taken back before they were saved, and clears them all", async () => {
    await allowed();
    for (let n = 0; n < 3; n += 1) turn(ONE, n);
    expect(await send()).toBe("sent");
    for (const key of keysOf(ONE, 2)) server.waiting.add(key);

    const text = await command(["forget-session"]);
    expect(text).toContain("Forgot 4 turns this session captured.");
    expect(text).toContain("2 turns were still waiting to be saved, and never will be.");
    expect(countKeys(dataDir, session(ONE))).toBe(0);
  });

  it("counts as forgotten what an answer names that it was not sent", async () => {
    await allowed();
    turn(ONE, 1);
    await send();
    const [first] = keysOf(ONE, 1);
    server.forgetScript.push(() =>
      Response.json(
        { id: "f1", state: "pending", dropped: [first, first, "other", 7] },
        { status: 202 },
      ),
    );
    const text = await command(["forget-session"]);
    expect(text).toContain("Forgot 1 turn this session captured.");
    expect(text).toContain("1 turn was still waiting to be saved, and never will be.");
  });

  it("forgets a session named by its ID", async () => {
    await allowed();
    turn(TWO, 1);
    await send();
    expect(await command(["forget-session", TWO])).toContain("Forgot 2 turns");
    expect(server.kept.size).toBe(0);
  });

  it("refuses a session ID that isn't one, and sends nothing", async () => {
    await allowed();
    // Built from parts, as the package-edges check reads a literal one as an import.
    const climb = ["..", "..", "etc"].join("/");
    expect(await command(["forget-session", climb])).toBe("That is not a session ID.");
    expect(server.requests.filter((r) => r.endsWith(FORGET_PATH))).toEqual([]);
  });

  it("still forgets after Metaphor turned capture off", async () => {
    await allowed();
    turn(ONE, 1);
    await send();
    turn(ONE, 2);
    server.captureScript.push(() => capture403());
    expect(await send()).toBe("capture-off");

    const text = await command(["forget-session"]);
    expect(text).toContain("Forgot 4 turns");
    expect(server.forgets.flat().sort()).toEqual([...keysOf(ONE, 1), ...keysOf(ONE, 2)].sort());
  });

  it("keeps what is left when the server limits forgets, and finishes later", async () => {
    await allowed();
    for (let n = 0; n < 30; n += 1) turn(ONE, n);
    await send();
    server.forgetScript.push(
      () => undefined,
      () =>
        Response.json(
          { error: { code: "rate-limited" } },
          { status: 429, headers: { "retry-after": "120" } },
        ),
    );

    const first = await command(["forget-session"]);
    expect(first).toContain("Forgot 50 turns");
    expect(first).toContain("10 turns are left to forget");
    expect(first).toContain("try again in 2 minutes");
    expect(countKeys(dataDir, session(ONE))).toBe(10);

    const second = await command(["forget-session"]);
    expect(second).toContain("Forgot 10 turns");
    expect(countKeys(dataDir, session(ONE))).toBe(0);
    expect(server.kept.size).toBe(0);
  });

  it("refreshes once on 401 and forgets", async () => {
    await allowed();
    turn(ONE, 1);
    await send();
    server.forgetScript.push(() =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
    );
    expect(await command(["forget-session"])).toContain("Forgot 2 turns");
    expect(server.issued).toHaveLength(2);
  });

  it("keeps the keys and says so when the sign-in is over", async () => {
    await allowed();
    turn(ONE, 1);
    await send();
    server.refuseRefresh = true;
    server.forgetScript.push(() =>
      Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
    );
    const text = await command(["forget-session"]);
    expect(text).toContain("isn't signed in");
    expect(countKeys(dataDir, session(ONE))).toBe(2);
  });

  it("waits for a send under way, and says so when it doesn't finish", async () => {
    await allowed();
    turn(ONE, 1);
    const lock = takeLock(dataDir, clock);
    expect(lock).toBeDefined();
    expect(await command(["forget-session"])).toContain("Capture is sending just now");
    // Nothing was taken while the send held the lock.
    expect(spooled(dataDir)).toHaveLength(2);
    lock?.release();
  });
});

describe("status", () => {
  it("says off, and how to see what capture sends", async () => {
    const text = await command([]);
    expect(text).toContain("Automatic capture is off.");
    expect(text).toContain("not signed in");
    expect(text).toContain("/metaphor:capture on");
    // Status only reads.
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("says on, what waits and what this session captured", async () => {
    await allowed();
    turn(ONE, 1);
    const text = await command(["status"]);
    expect(text).toContain("Automatic capture is on.");
    expect(text).toContain("2 turns waiting to be sent.");
    expect(text).toContain("This session captured 2 turns.");
  });
});

describe("the words it reads", () => {
  it("answers anything else with how to use it", async () => {
    for (const words of [["start"], ["on", "now"], ["forget-session", ONE, TWO], ["--help"]]) {
      expect(await command(words)).toBe(USAGE);
    }
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("takes the data folder and session from its flags, and only an absolute folder", () => {
    expect(argsOf(["--data", "/d", "--session", ONE, "--", "off", ""], {})).toEqual({
      dataDir: "/d",
      session: ONE,
      words: ["off", ""],
    });
    expect(argsOf(["--data", "rel", "--", "status"], {}).dataDir).toBeUndefined();
    expect(argsOf(["--data", "", "--"], { CLAUDE_PLUGIN_DATA: "/env" }).dataDir).toBe("/env");
    expect(argsOf(["--session", "a b", "--"], {}).session).toBeUndefined();
  });
});
