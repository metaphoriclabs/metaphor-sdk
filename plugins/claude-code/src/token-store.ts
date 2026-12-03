// Where the plugin keeps its capture grant (docs/auto-capture-design.md, section 2).
//
// The grant is one JSON record: the refresh token, the current access token and the endpoints
// it was issued by. It is kept, in order of preference:
//
// - macOS: the login keychain, through /usr/bin/security.
// - Linux: the Secret Service (GNOME Keyring, KWallet), through secret-tool, when it is
//   installed and a keyring answers.
// - Anywhere else, or when neither works: `grant.json` in the plugin's data directory, 0600 in a
//   0700 directory. Windows lands here: its Credential Manager has no command that takes a
//   secret other than as an argument. The person is warned once, through the warning sink.
//
// A secret never goes in a process's arguments, where other programs of the same user can read
// it. secret-tool reads it from stdin. `security` takes a password only as an argument, so it is
// given its commands on stdin in its interactive mode (`security -i`), as go-keyring does; the
// command holds only fixed names and the record in hex, so nothing in it can be read as another
// argument. Neither is ever run through a shell.
//
// `security -i` exits 0 even when a command fails, so every write is read back and compared.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { SIGNED_IN_FILE } from "./policy.ts";
import { writeAtomic } from "./spool.ts";

/** The capture grant, as the sign-in got it and each refresh updates it. */
export interface Grant {
  /** The MCP host the grant is for, such as https://mcp.metaphorlabs.io. */
  readonly origin: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | undefined;
  readonly refreshToken: string;
  readonly accessToken: string;
  /** When the access token ends, in milliseconds since the epoch. */
  readonly accessExpiresAt: number;
  /** When the person said yes, in milliseconds since the epoch. The grant ends 90 days on. */
  readonly grantedAt: number;
}

/** Every grant ends this long after the person said yes, however often it is refreshed (D6). */
export const MAX_GRANT_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** The file the grant falls back to, in the plugin's data directory. */
export const GRANT_FILE = "grant.json";
/** Present once the person has been warned that the grant is kept in a file. */
const WARNED_FILE = "grant-file-warned";

/** The keychain item's service and account. Fixed names, safe to put in a command. */
export const KEYCHAIN_SERVICE = "io.metaphorlabs.capture";
export const KEYCHAIN_ACCOUNT = "claude-code";

/** How long one keychain command may take. A locked keychain that prompts is a failure. */
const KEYCHAIN_TIMEOUT_MS = 10_000;

/** Runs a program with arguments and optional stdin, never through a shell. */
export type Runner = (
  file: string,
  args: readonly string[],
  stdin?: string,
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr?: string }>;

export const runFile: Runner = (file, args, stdin) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      [...args],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 1024 * 1024, shell: false },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : Number.NaN;
        resolve({
          code,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
    child.stdin?.on("error", () => {
      // The program exited before reading; its exit code says so.
    });
    child.stdin?.end(stdin ?? "");
  });

/**
 * What reading one place gives. `missing` means the place surely holds no grant; any other
 * failure (a locked keychain, a timeout, a file that can't be read) is `unreadable`, and says
 * nothing about whether the person is signed in.
 */
export type Kept =
  | { readonly status: "kept"; readonly record: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

const MISSING: Kept = { status: "missing" };
const UNREADABLE: Kept = { status: "unreadable" };

/**
 * The grant is kept somewhere that couldn't be read just now. It may still be valid, so it is
 * neither used nor deleted. Carries no part of the grant.
 */
export class GrantUnreadableError extends Error {
  constructor() {
    super("The capture sign-in couldn't be read from where it is kept.");
    this.name = "GrantUnreadableError";
  }
}

/** One place a grant can be kept. */
export interface Backend {
  readonly kind: "keychain" | "secret-service" | "file";
  read(): Promise<Kept>;
  /** Whether the record was kept. */
  write(record: string): Promise<boolean>;
  remove(): Promise<void>;
}

const HEX = /^[0-9a-f]*$/;

/** `security`'s exit code for errSecItemNotFound: the only answer that means no item. */
const SECURITY_ITEM_NOT_FOUND = 44;

/** Whether reading back gave exactly `record`. */
function isRecord(kept: Kept, record: string): boolean {
  return kept.status === "kept" && kept.record === record;
}

/** The macOS login keychain, through /usr/bin/security. */
export function macKeychain(run: Runner = runFile, security = "/usr/bin/security"): Backend {
  const read = async (): Promise<Kept> => {
    const found = await run(security, [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    if (found.code === SECURITY_ITEM_NOT_FOUND) return MISSING;
    // A locked keychain (36 over SSH), a timeout or anything else says nothing about the item.
    if (found.code !== 0) return UNREADABLE;
    const hex = found.stdout.trim();
    // An item that isn't hex isn't a grant: kept, and refused by grantOf like any bad record.
    if (hex.length === 0 || hex.length % 2 !== 0 || !HEX.test(hex)) {
      return { status: "kept", record: "" };
    }
    return { status: "kept", record: Buffer.from(hex, "hex").toString("utf8") };
  };
  return {
    kind: "keychain",
    read,
    async write(record) {
      const hex = Buffer.from(record, "utf8").toString("hex");
      // Fixed names and hex only, so the line splits into exactly these words.
      const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w ${hex}\n`;
      await run(security, ["-i"], command);
      return isRecord(await read(), record);
    },
    async remove() {
      await run(security, [
        "delete-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
      ]);
    },
  };
}

/** The Secret Service on Linux, through secret-tool, which reads the secret from stdin. */
export function secretService(run: Runner, secretTool: string): Backend {
  const attributes = ["service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT];
  const read = async (): Promise<Kept> => {
    const found = await run(secretTool, ["lookup", ...attributes]);
    if (found.code === 0 && found.stdout.length > 0)
      return { status: "kept", record: found.stdout };
    // secret-tool exits 1 for both; only a lookup that found nothing does so without a word.
    if (found.code === 1 && found.stdout.length === 0 && (found.stderr ?? "").trim() === "") {
      return MISSING;
    }
    return UNREADABLE;
  };
  return {
    kind: "secret-service",
    read,
    async write(record) {
      await run(secretTool, ["store", "--label=Metaphor capture", ...attributes], record);
      return isRecord(await read(), record);
    },
    async remove() {
      await run(secretTool, ["clear", ...attributes]);
    },
  };
}

/** `grant.json` in the data directory: 0600, written whole. */
export function grantFile(dataDir: string): Backend {
  const path = join(dataDir, GRANT_FILE);
  return {
    kind: "file",
    async read(): Promise<Kept> {
      try {
        // A symlink could point the read at a file the person didn't choose: never a grant.
        if (!lstatSync(path).isFile()) return MISSING;
        return { status: "kept", record: readFileSync(path, "utf8") };
      } catch (error) {
        const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
        return code === "ENOENT" ? MISSING : UNREADABLE;
      }
    },
    async write(record) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeAtomic(path, record);
      return true;
    },
    async remove() {
      rmSync(path, { force: true });
    },
  };
}

/** The first `name` on PATH that is a file, or undefined. */
export function onPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The OS keychain for this platform, or undefined when there is none to use. */
export function systemBackend(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  run: Runner = runFile,
): Backend | undefined {
  if (platform === "darwin") return macKeychain(run);
  if (platform === "linux") {
    const tool = onPath("secret-tool", env.PATH);
    return tool === undefined ? undefined : secretService(run, tool);
  }
  return undefined;
}

/** What the person is told, once, when the grant is kept in a file. */
export const FILE_WARNING =
  "This machine has no system keychain, so the Metaphor capture sign-in is kept in a file only " +
  "your user can read, in the plugin's data directory. Run /metaphor:capture off to delete it.";

/** Parses a stored record, or undefined when it is not a whole grant. */
export function grantOf(text: string): Grant | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const read = (name: string): unknown =>
    Object.hasOwn(raw, name) ? Reflect.get(raw, name) : undefined;
  const text_ = (name: string) => {
    const value = read(name);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const number = (name: string) => {
    const value = read(name);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const origin = text_("origin");
  const clientId = text_("clientId");
  const tokenEndpoint = text_("tokenEndpoint");
  const refreshToken = text_("refreshToken");
  const accessToken = text_("accessToken");
  const accessExpiresAt = number("accessExpiresAt");
  const grantedAt = number("grantedAt");
  const revocation = read("revocationEndpoint");
  if (
    origin === undefined ||
    clientId === undefined ||
    tokenEndpoint === undefined ||
    refreshToken === undefined ||
    accessToken === undefined ||
    accessExpiresAt === undefined ||
    grantedAt === undefined ||
    !(revocation === undefined || typeof revocation === "string")
  ) {
    return undefined;
  }
  return {
    origin,
    clientId,
    tokenEndpoint,
    revocationEndpoint: revocation,
    refreshToken,
    accessToken,
    accessExpiresAt,
    grantedAt,
  };
}

/** The keychain didn't keep the grant. It is not put in a file instead: see GrantStore. */
export class GrantNotKeptError extends Error {
  constructor() {
    super("The system keychain didn't keep the capture sign-in.");
    this.name = "GrantNotKeptError";
  }
}

/** Every grant found in every place, for revoking them all, and whether a place was unreadable. */
export interface AllKept {
  readonly grants: readonly Grant[];
  readonly unreadable: boolean;
}

/**
 * Keeps the grant in the OS keychain when the machine has one, and in the file only when it
 * has none. With a keychain the file is never read: anyone who can write the data directory
 * could plant a grant there, and the grant decides whose account the turns go to.
 */
export class GrantStore {
  readonly #dataDir: string;
  readonly #system: Backend | undefined;
  readonly #file: Backend;
  readonly #warn: (message: string) => void;

  constructor(
    dataDir: string,
    options: { system?: Backend | undefined; warn?: (message: string) => void } = {},
  ) {
    this.#dataDir = dataDir;
    this.#system = "system" in options ? options.system : systemBackend();
    this.#file = grantFile(dataDir);
    this.#warn = options.warn ?? (() => {});
  }

  /** The one place grants are kept on this machine. */
  get #place(): Backend {
    return this.#system ?? this.#file;
  }

  /** Where a grant is kept on this machine. */
  get kind(): Backend["kind"] {
    return this.#place.kind;
  }

  /**
   * The grant kept, or undefined when there surely is none or it is past its 90 days. Throws
   * GrantUnreadableError when it can't be read just now, such as from a locked keychain: the
   * person may well be signed in, so nothing is deleted.
   */
  async read(now: number): Promise<Grant | undefined> {
    const kept = await this.#place.read();
    switch (kept.status) {
      case "unreadable":
        throw new GrantUnreadableError();
      case "missing":
        return undefined;
      case "kept":
        break;
    }
    const grant = grantOf(kept.record);
    if (grant === undefined || now - grant.grantedAt > MAX_GRANT_AGE_MS) {
      await this.remove();
      return undefined;
    }
    return grant;
  }

  /**
   * Every grant in the keychain and the file, even one the keychain makes the file ignore, so
   * turning off can revoke them all. Expired or malformed ones are skipped.
   */
  async readAll(now: number): Promise<AllKept> {
    const grants: Grant[] = [];
    let unreadable = false;
    for (const place of [this.#system, this.#file]) {
      const kept = place === undefined ? MISSING : await place.read();
      if (kept.status === "unreadable") unreadable = true;
      if (kept.status !== "kept") continue;
      const grant = grantOf(kept.record);
      if (grant !== undefined && now - grant.grantedAt <= MAX_GRANT_AGE_MS) grants.push(grant);
    }
    return { grants, unreadable };
  }

  /**
   * Keeps `grant`, replacing any earlier one, and returns where it went. Throws
   * GrantNotKeptError when the keychain didn't keep it: it is never put in the file instead.
   */
  async write(grant: Grant): Promise<Backend["kind"]> {
    const record = JSON.stringify(grant);
    mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    if (!(await this.#place.write(record))) throw new GrantNotKeptError();
    // With a keychain, a grant file is only ever a leftover or a plant.
    if (this.#system !== undefined) await this.#file.remove();
    else this.#warnOnce();
    writeAtomic(join(this.#dataDir, SIGNED_IN_FILE), "");
    return this.#place.kind;
  }

  /** Deletes the grant from every place it could be. */
  async remove(): Promise<void> {
    await this.#system?.remove();
    await this.#file.remove();
    rmSync(join(this.#dataDir, SIGNED_IN_FILE), { force: true });
  }

  #warnOnce(): void {
    const marker = join(this.#dataDir, WARNED_FILE);
    if (existsSync(marker)) return;
    writeAtomic(marker, "");
    this.#warn(FILE_WARNING);
  }
}
