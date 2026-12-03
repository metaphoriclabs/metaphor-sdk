import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hookInputOf } from "../src/payload.ts";
import {
  attended,
  type CaptureConfig,
  configOf,
  decide,
  normalizeRemote,
  OFF,
  readConfig,
  remotesOf,
} from "../src/policy.ts";
import { ATTENDED, gitRepo, promptPayload, runGit } from "./fixtures.ts";

let home: string;
let repo: string;

// Remotes use a made-up host, so no insteadOf in the machine's own git config can rewrite them.
const REMOTE = "git@git.example.com:Acme/App.git";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "capture-policy-")));
  repo = gitRepo(join(home, "code", "app"), REMOTE);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const ON: CaptureConfig = { ...OFF, on: true };

function at(cwd: string, extra: Record<string, unknown> = {}) {
  const input = hookInputOf(promptPayload("hello", { cwd, ...extra }));
  if (input === undefined || input.kind !== "prompt") throw new Error("fixture did not parse");
  return input;
}

const verdict = (
  cwd: string,
  config: CaptureConfig = ON,
  env: Record<string, string | undefined> = ATTENDED,
  now = 1_000,
  platform: NodeJS.Platform = process.platform,
) => {
  const result = decide(at(cwd), config, env, home, now, platform);
  return result.capture ? "capture" : result.skip;
};

describe("off by default", () => {
  it("is off with no controls file", () => {
    expect(readConfig(join(home, "missing"))).toEqual(OFF);
    expect(verdict(repo, OFF)).toBe("off");
  });

  it("is off when the file is not exactly a controls file", () => {
    expect(configOf("not json").on).toBe(false);
    expect(configOf('{"on": "yes"}').on).toBe(false);
    expect(configOf('{"on": true, "extra": 1}').on).toBe(false);
    expect(configOf('{"on": true, "deny": "not a list"}').on).toBe(false);
    expect(configOf('{"on": true, "paused_until": -1}').on).toBe(false);
    expect(configOf('{"on": true}').on).toBe(true);
  });

  it("reads the person's lists", () => {
    const config = configOf('{"on": true, "deny": ["~/work"], "allow": ["git.example.com/acme"]}');
    expect(config.deny).toEqual(["~/work"]);
    expect(config.allow).toEqual(["git.example.com/acme"]);
  });
});

describe("headless runs", () => {
  it("captures the interactive CLI and the IDE when a person is attending", () => {
    expect(verdict(repo, ON, ATTENDED)).toBe("capture");
    expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_CODE_ENTRYPOINT: "claude-vscode" })).toBe(
      "capture",
    );
  });

  it("skips claude -p, which reports sdk-cli and ATTENDED=0", () => {
    const print = { CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" };
    expect(attended(print)).toBe(false);
    expect(verdict(repo, ON, print)).toBe("headless");
  });

  it("skips a background job, which reports cli but sets CLAUDE_JOB_DIR and ATTENDED=0", () => {
    const job = {
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SESSION_ATTENDED: "0",
      CLAUDE_JOB_DIR: "/tmp/job",
    };
    expect(verdict(repo, ON, job)).toBe("headless");
    // Either sign alone is enough.
    expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_JOB_DIR: "/tmp/job" })).toBe("headless");
    expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_JOB_DIR: "" })).toBe("headless");
  });

  it("skips when ATTENDED is missing or anything but 1", () => {
    for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
      expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_CODE_SESSION_ATTENDED: value })).toBe(
        "headless",
      );
    }
  });

  it("skips the SDK and other entry points", () => {
    for (const entrypoint of ["sdk-cli", "sdk-ts", "sdk-py", "remote"]) {
      expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_CODE_ENTRYPOINT: entrypoint })).toBe(
        "headless",
      );
    }
  });

  it("skips an unknown entry point, and a run that names none", () => {
    expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_CODE_ENTRYPOINT: "some-new-surface" })).toBe(
      "headless",
    );
    expect(verdict(repo, ON, { ...ATTENDED, CLAUDE_CODE_ENTRYPOINT: "" })).toBe("headless");
    expect(verdict(repo, ON, { CLAUDE_CODE_SESSION_ATTENDED: "1" })).toBe("headless");
    expect(verdict(repo, ON, {})).toBe("headless");
  });
});

describe("subagents and pauses", () => {
  it("skips a turn from inside a subagent", () => {
    const input = at(repo, { agent_id: "def456" });
    expect(decide(input, ON, ATTENDED, home, 0)).toEqual({ capture: false, skip: "subagent" });
  });

  it("skips while paused, and captures once the pause ends", () => {
    const paused = { ...ON, pausedUntil: 5_000 };
    expect(verdict(repo, paused, ATTENDED, 4_999)).toBe("paused");
    expect(verdict(repo, paused, ATTENDED, 5_000)).toBe("capture");
  });

  it("pauses one session only", () => {
    const input = at(repo);
    const config = { ...ON, pausedSession: input.session };
    expect(decide(input, config, ATTENDED, home, 0)).toEqual({ capture: false, skip: "paused" });
    expect(verdict(repo, { ...ON, pausedSession: "another" })).toBe("capture");
  });
});

describe("deny and allow by path", () => {
  it("denies the home directory itself and its secret folders", () => {
    expect(verdict(home)).toBe("denied");
    for (const dir of [".ssh", ".aws", join(".config", "gh")]) {
      mkdirSync(join(home, dir), { recursive: true });
      expect(verdict(join(home, dir))).toBe("denied");
    }
  });

  it("denies a path and everything under it, but not a sibling that shares its prefix", () => {
    const config = { ...ON, deny: ["~/code/app"] };
    mkdirSync(join(repo, "src"), { recursive: true });
    expect(verdict(join(repo, "src"), config)).toBe("denied");
    const sibling = gitRepo(join(home, "code", "app2"));
    expect(verdict(sibling, config)).toBe("capture");
  });

  it("ignores letter case on macOS and Windows", () => {
    const config = { ...ON, deny: ["~/CODE/App"] };
    expect(verdict(repo, config, ATTENDED, 0, "darwin")).toBe("denied");
    expect(verdict(repo, config, ATTENDED, 0, "win32")).toBe("denied");
    expect(
      verdict(repo.toUpperCase(), { ...ON, deny: ["~/code/app"] }, ATTENDED, 0, "darwin"),
    ).toBe("denied");
    mkdirSync(join(home, ".SSH"), { recursive: true });
    expect(verdict(join(home, ".SSH"), ON, ATTENDED, 0, "darwin")).toBe("denied");
  });

  it("denies through a symlink to a denied directory", () => {
    const link = join(home, "link");
    symlinkSync(repo, link);
    expect(verdict(link, { ...ON, deny: ["~/code/app"] })).toBe("denied");
  });

  it("lets deny win over allow", () => {
    const byPath = { ...ON, allow: ["~/code/app"], deny: ["~/code/app"] };
    expect(verdict(repo, byPath)).toBe("denied");
  });
});

describe("the repo's own opt-out", () => {
  const optOut = (dir: string) => {
    mkdirSync(join(dir, ".metaphor"), { recursive: true });
    writeFileSync(join(dir, ".metaphor", "no-capture"), "");
  };

  it("turns capture off from any folder in the repo, and never on", () => {
    optOut(repo);
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    expect(verdict(join(repo, "src", "deep"))).toBe("denied");
    expect(verdict(join(repo, "src", "deep"), OFF)).toBe("off");
  });

  it("covers a nested repo or submodule below it", () => {
    optOut(repo);
    const nested = gitRepo(join(repo, "vendor", "lib"));
    expect(verdict(nested)).toBe("denied");
    expect(verdict(join(nested, "src"))).toBe("denied");
  });

  it("covers every repo below a folder outside any repo", () => {
    optOut(join(home, "code"));
    expect(verdict(repo)).toBe("denied");
  });
});

describe("deny and allow by git remote", () => {
  it("denies by remote, whatever its URL form", () => {
    expect(verdict(repo, { ...ON, deny: ["https://git.example.com/acme/app"] })).toBe("denied");
    expect(verdict(repo, { ...ON, deny: ["git.example.com/acme"] })).toBe("denied");
    expect(verdict(repo, { ...ON, deny: ["git.example.com/acm"] })).toBe("capture");
  });

  it("captures only what the allow-list names", () => {
    const other = gitRepo(join(home, "code", "other"), "https://other.example.com/someone/x.git");
    const config = { ...ON, allow: ["git.example.com/acme"] };
    expect(verdict(repo, config)).toBe("capture");
    expect(verdict(other, config)).toBe("denied");
  });

  it("lets deny win over allow", () => {
    const config = {
      ...ON,
      allow: ["git.example.com/acme/app", "~/code"],
      deny: ["git.example.com/acme"],
    };
    expect(verdict(repo, config)).toBe("denied");
  });

  const deny = { ...ON, deny: ["git.example.com/secret"] };
  const bare = () => gitRepo(join(home, "code", "bypass"));

  it("sees a URL written on the section line", () => {
    const dir = bare();
    writeFileSync(
      join(dir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"] url = git@git.example.com:secret/x.git\n',
    );
    expect(verdict(dir, deny)).toBe("denied");
  });

  it("sees a URL rewritten by insteadOf", () => {
    const dir = bare();
    runGit(dir, "remote", "add", "origin", "corp:secret/x");
    runGit(dir, "config", "url.git@git.example.com:.insteadOf", "corp:");
    expect(verdict(dir, deny)).toBe("denied");
  });

  it("sees a pushurl", () => {
    const dir = bare();
    runGit(dir, "remote", "add", "origin", "https://public.example.com/x");
    runGit(dir, "config", "remote.origin.pushurl", "git@git.example.com:secret/x.git");
    expect(verdict(dir, deny)).toBe("denied");
  });

  it("sees keys in any letter case", () => {
    const dir = bare();
    writeFileSync(
      join(dir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[REMOTE "origin"]\n\tURL = git@git.example.com:secret/x.git\n',
    );
    expect(verdict(dir, deny)).toBe("denied");
  });

  it("sees a URL from an included file", () => {
    const dir = bare();
    const extra = join(home, "extra.gitconfig");
    writeFileSync(extra, '[remote "origin"]\n\turl = git@git.example.com:secret/x.git\n');
    runGit(dir, "config", "include.path", extra);
    expect(verdict(dir, deny)).toBe("denied");
  });

  it("follows a worktree to the shared config", () => {
    runGit(repo, "commit", "-q", "--allow-empty", "-m", "first");
    const worktree = join(home, "wt");
    runGit(repo, "worktree", "add", "-q", "--detach", worktree);
    expect(remotesOf(worktree)).toEqual(["git.example.com/acme/app"]);
    expect(verdict(worktree, { ...ON, deny: ["git.example.com/acme/app"] })).toBe("denied");
  });

  it("skips the turn when git can't read the repo", () => {
    const broken = join(home, "code", "broken");
    mkdirSync(join(broken, ".git"), { recursive: true });
    writeFileSync(join(broken, ".git", "config"), "[not valid");
    expect(remotesOf(broken)).toBeUndefined();
    expect(verdict(broken, deny)).toBe("denied");
    // Path-only lists never run git.
    expect(verdict(broken, { ...ON, deny: ["~/elsewhere"] })).toBe("capture");
  });
});

describe("remotes", () => {
  it("normalizes each URL form to host and path", () => {
    for (const url of [
      "git@github.com:Acme/App.git",
      "https://github.com/acme/app",
      "https://someone:pw@github.com/acme/app.git/",
      "ssh://git@github.com:22/acme/app.git",
      "github.com/acme/app",
    ]) {
      expect(normalizeRemote(url)).toBe("github.com/acme/app");
    }
  });
});
