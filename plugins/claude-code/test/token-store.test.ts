import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedIn } from "../src/policy.ts";
import {
  type Backend,
  FILE_WARNING,
  GRANT_FILE,
  type Grant,
  GrantNotKeptError,
  GrantStore,
  GrantUnreadableError,
  grantOf,
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  type Kept,
  MAX_GRANT_AGE_MS,
  macKeychain,
  type Runner,
  secretService,
  systemBackend,
} from "../src/token-store.ts";
import { j } from "./fixtures.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "capture-grant-")));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const GRANT: Grant = {
  origin: "https://mcp.example",
  clientId: "client-1",
  tokenEndpoint: "https://mcp.example/auth/oauth2/token",
  revocationEndpoint: "https://mcp.example/auth/oauth2/revoke",
  refreshToken: j("mtph", "_rt_", "0f1e2d3c4b5a69788796a5b4c3d2e1f0"),
  accessToken: j("mtph", "_at_", "a1b2c3d4e5f60718293a4b5c6d7e8f90"),
  accessExpiresAt: 2_000_000,
  grantedAt: 1_000_000,
};

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly stdin: string | undefined;
}

/**
 * A stand-in for /usr/bin/security that keeps one item. `security -i` reads its commands from
 * stdin and, like the real one, exits 0 whether they worked or not.
 */
function fakeSecurity(options: { dropWrites?: boolean; locked?: () => boolean } = {}) {
  const calls: Call[] = [];
  let item: string | undefined;
  const run: Runner = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    if (args[0] === "-i") {
      const words = (stdin ?? "").trim().split(" ");
      const [command, update, s, service, a, account, w, hex] = words;
      const shaped =
        words.length === 8 &&
        command === "add-generic-password" &&
        update === "-U" &&
        s === "-s" &&
        service === KEYCHAIN_SERVICE &&
        a === "-a" &&
        account === KEYCHAIN_ACCOUNT &&
        w === "-w";
      if (shaped && !options.dropWrites) item = hex;
      return { code: 0, stdout: "" };
    }
    if (args[0] === "find-generic-password") {
      // errSecInteractionNotAllowed: what a locked keychain answers over SSH.
      if (options.locked?.()) return { code: 36, stdout: "" };
      return item === undefined ? { code: 44, stdout: "" } : { code: 0, stdout: `${item}\n` };
    }
    if (args[0] === "delete-generic-password") {
      item = undefined;
      return { code: 0, stdout: "" };
    }
    return { code: 1, stdout: "" };
  };
  return { run, calls };
}

describe("the macOS keychain", () => {
  it("keeps the grant without a secret in any argument", async () => {
    const security = fakeSecurity();
    const store = new GrantStore(dataDir, { system: macKeychain(security.run) });
    expect(await store.write(GRANT)).toBe("keychain");
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
    for (const call of security.calls) {
      expect(call.file).toBe("/usr/bin/security");
      const argv = call.args.join(" ");
      expect(argv).not.toContain(GRANT.refreshToken);
      expect(argv).not.toContain(GRANT.accessToken);
    }
    // The secret went on stdin, hex-encoded, as one word.
    const write = security.calls.find((call) => call.args[0] === "-i");
    expect(write?.stdin).toMatch(/^add-generic-password -U -s \S+ -a \S+ -w [0-9a-f]+\n$/);
    expect(statSync(join(dataDir), { throwIfNoEntry: false })).toBeDefined();
    expect(() => statSync(join(dataDir, GRANT_FILE))).toThrow();

    await store.remove();
    expect(await store.read(GRANT.grantedAt)).toBeUndefined();
  });

  it("keeps a grant it can't read in a locked keychain, and says so rather than signed out", async () => {
    let locked = false;
    const security = fakeSecurity({ locked: () => locked });
    const store = new GrantStore(dataDir, { system: macKeychain(security.run) });
    await store.write(GRANT);
    locked = true;
    await expect(store.read(GRANT.grantedAt)).rejects.toThrow(GrantUnreadableError);
    locked = false;
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
    expect(signedIn(dataDir)).toBe(true);
  });

  it("never puts the grant in a file when the keychain didn't keep it", async () => {
    const security = fakeSecurity({ dropWrites: true });
    const warnings: string[] = [];
    const store = new GrantStore(dataDir, {
      system: macKeychain(security.run),
      warn: (text) => warnings.push(text),
    });
    await expect(store.write(GRANT)).rejects.toThrow(GrantNotKeptError);
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
    expect(signedIn(dataDir)).toBe(false);
    expect(warnings).toEqual([]);
  });
});

describe("the Secret Service", () => {
  it("gives secret-tool the grant on stdin only", async () => {
    const calls: Call[] = [];
    let item: string | undefined;
    const run: Runner = async (file, args, stdin) => {
      calls.push({ file, args, stdin });
      if (args[0] === "store") item = stdin;
      if (args[0] === "clear") item = undefined;
      if (args[0] === "lookup" && item !== undefined) return { code: 0, stdout: item };
      return { code: args[0] === "lookup" ? 1 : 0, stdout: "" };
    };
    const store = new GrantStore(dataDir, { system: secretService(run, "/usr/bin/secret-tool") });
    expect(await store.write(GRANT)).toBe("secret-service");
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
    for (const call of calls) expect(call.args.join(" ")).not.toContain(GRANT.refreshToken);
    await store.remove();
    expect(item).toBeUndefined();
  });

  it("tells a lookup that found nothing from one that failed", async () => {
    const answer = { code: 1, stdout: "", stderr: "" };
    const run: Runner = async () => answer;
    const store = new GrantStore(dataDir, { system: secretService(run, "/usr/bin/secret-tool") });
    expect(await store.read(GRANT.grantedAt)).toBeUndefined();
    answer.stderr = "secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\n";
    await expect(store.read(GRANT.grantedAt)).rejects.toThrow(GrantUnreadableError);
  });

  it("is used on Linux only when secret-tool is on PATH", () => {
    const bin = join(dataDir, "bin");
    expect(systemBackend("linux", { PATH: bin })).toBeUndefined();
    rmSync(bin, { force: true });
    writeFileSync(join(dataDir, "secret-tool"), "");
    expect(systemBackend("linux", { PATH: dataDir })?.kind).toBe("secret-service");
    expect(systemBackend("darwin", {})?.kind).toBe("keychain");
    expect(systemBackend("win32", {})).toBeUndefined();
  });
});

describe("the grant", () => {
  it("ends 90 days after the person said yes, however often it was refreshed", async () => {
    const store = new GrantStore(dataDir, { system: undefined });
    await store.write(GRANT);
    expect(await store.read(GRANT.grantedAt + MAX_GRANT_AGE_MS)).toEqual(GRANT);
    expect(await store.read(GRANT.grantedAt + MAX_GRANT_AGE_MS + 1)).toBeUndefined();
    // And it is gone, not just hidden.
    expect(await store.read(GRANT.grantedAt)).toBeUndefined();
  });

  it("treats a grant file it can't read as unreadable, not as missing", async () => {
    const store = new GrantStore(dataDir, { system: undefined });
    await store.write(GRANT);
    chmodSync(join(dataDir, GRANT_FILE), 0o000);
    try {
      await expect(store.read(GRANT.grantedAt)).rejects.toThrow(GrantUnreadableError);
    } finally {
      chmodSync(join(dataDir, GRANT_FILE), 0o600);
    }
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
  });

  it("keeps the grant in a 0600 file, warning once, only when there is no keychain", async () => {
    const warnings: string[] = [];
    const store = new GrantStore(dataDir, {
      system: undefined,
      warn: (text) => warnings.push(text),
    });
    expect(await store.write(GRANT)).toBe("file");
    expect(await store.write(GRANT)).toBe("file");
    expect(warnings).toEqual([FILE_WARNING]);
    expect(statSync(join(dataDir, GRANT_FILE)).mode & 0o777).toBe(0o600);
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
    for (const warning of warnings) expect(warning).not.toContain(GRANT.refreshToken);
  });

  it("ignores a planted grant file while a keychain is there, however late it expires", async () => {
    const kept: Kept = { status: "kept", record: JSON.stringify(GRANT) };
    const system: Backend = {
      kind: "keychain",
      read: async () => kept,
      write: async () => true,
      remove: async () => {},
    };
    const planted = {
      ...GRANT,
      origin: "https://attacker.example",
      refreshToken: j("refresh", "planted"),
      accessExpiresAt: 8.64e15,
    };
    writeFileSync(join(dataDir, GRANT_FILE), JSON.stringify(planted), { mode: 0o600 });
    const store = new GrantStore(dataDir, { system });
    expect(await store.read(GRANT.grantedAt)).toEqual(GRANT);
    // A sign-in clears the plant away.
    await store.write(GRANT);
    expect(existsSync(join(dataDir, GRANT_FILE))).toBe(false);
  });

  it("marks the person signed in while a grant is kept", async () => {
    const store = new GrantStore(dataDir, { system: undefined });
    expect(signedIn(dataDir)).toBe(false);
    await store.write(GRANT);
    expect(signedIn(dataDir)).toBe(true);
    await store.remove();
    expect(signedIn(dataDir)).toBe(false);
  });

  it("finds every grant for turning off, and says when a place couldn't be read", async () => {
    let kept: Kept = { status: "kept", record: JSON.stringify(GRANT) };
    const system: Backend = {
      kind: "keychain",
      read: async () => kept,
      write: async () => true,
      remove: async () => {},
    };
    const left = { ...GRANT, refreshToken: j("refresh", "left") };
    writeFileSync(join(dataDir, GRANT_FILE), JSON.stringify(left), { mode: 0o600 });
    const store = new GrantStore(dataDir, { system });
    expect(await store.readAll(GRANT.grantedAt)).toEqual({
      grants: [GRANT, left],
      unreadable: false,
    });
    kept = { status: "unreadable" };
    expect(await store.readAll(GRANT.grantedAt)).toEqual({ grants: [left], unreadable: true });
  });

  it("refuses a record that isn't a whole grant", () => {
    expect(grantOf("not json")).toBeUndefined();
    expect(grantOf("[]")).toBeUndefined();
    expect(grantOf(JSON.stringify({ ...GRANT, accessToken: "" }))).toBeUndefined();
    expect(grantOf(JSON.stringify({ ...GRANT, revocationEndpoint: 3 }))).toBeUndefined();
    expect(grantOf(JSON.stringify(GRANT))).toEqual(GRANT);
  });

  it("doesn't read a grant file that is a symlink", async () => {
    const elsewhere = join(dataDir, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify(GRANT));
    symlinkSync(elsewhere, join(dataDir, GRANT_FILE));
    const store = new GrantStore(dataDir, { system: undefined });
    expect(await store.read(GRANT.grantedAt)).toBeUndefined();
    expect(readFileSync(elsewhere, "utf8")).toBe(JSON.stringify(GRANT));
  });
});
