// Checks sign-in and sending against staging, by hand. It never runs in CI or on its own.
//
//   METAPHOR_CAPTURE_STAGING_ORIGIN=https://metaphor-mcp-staging.metaphoric.workers.dev \
//     node open/plugins/claude-code/scripts/staging-check.ts
//
// It opens the browser to sign in to staging with a test account, asking for `capture`. Turn
// capture on for that account first, or the server answers capture-off. Then it:
//
// 1. Spools three made-up turns and runs the sender with the network down: nothing is sent.
// 2. Runs it with the network up: each turn is accepted once.
// 3. Spools the same turns and sends again: the server answers `same`, nothing is kept twice.
// 4. Turns capture off: the grant is revoked on staging and deleted here, with the spool.
//
// It uses a temporary data directory and keeps the grant in a file there, never in the keychain,
// and deletes the directory when done. It prints counts and outcomes, never a token or a turn.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectCapture, disconnectCapture } from "../src/account.ts";
import { CAPTURE_NAMESPACE, isTurnKey, type Role, uuidV5 } from "../src/keys.ts";
import { CONFIG_FILE } from "../src/policy.ts";
import { type CaptureBody, httpSender } from "../src/send.ts";
import { runSender } from "../src/sender.ts";
import { spool, spooled } from "../src/spool.ts";
import { GrantStore } from "../src/token-store.ts";
import { PLUGIN_VERSION } from "../src/version.ts";

const origin = process.env.METAPHOR_CAPTURE_STAGING_ORIGIN;
if (origin === undefined || origin === "" || process.env.CI !== undefined) {
  console.log("skipped: set METAPHOR_CAPTURE_STAGING_ORIGIN, outside CI, to run it");
  process.exit(0);
}
if (origin === "https://mcp.metaphorlabs.io") {
  console.error("refused: this checks staging, not production");
  process.exit(1);
}

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
}

const dataDir = mkdtempSync(join(tmpdir(), "capture-staging-"));
const store = new GrantStore(dataDir, { system: undefined, warn: () => {} });
const run = Date.now().toString(36);
const turns = ["first", "second", "third"].map((word, n) => {
  const key = uuidV5(CAPTURE_NAMESPACE, `staging check ${run} ${randomUUID()}`);
  if (!isTurnKey(key)) throw new Error("bad key");
  const role: Role = n % 2 === 0 ? "user" : "assistant";
  return { key, role, text: `Staging check ${run}: the ${word} made-up turn.`, at: Date.now() };
});
const spoolAll = () => {
  for (const turn of turns) spool(dataDir, turn);
};

try {
  writeFileSync(join(dataDir, CONFIG_FILE), JSON.stringify({ on: true }));
  await connectCapture(dataDir, {
    origin,
    store,
    onUrl: (url) => console.log(`If the browser didn't open, go to:\n${url}`),
  });
  console.log("signed in");

  spoolAll();
  const offline: typeof fetch = async () => {
    throw new TypeError("offline");
  };
  const down = await runSender({ origin, dataDir, store, fetch: offline, sleep: async () => {} });
  check(spooled(dataDir).length === 3, `offline run (${down}) kept all three turns`);

  rmSync(join(dataDir, "send-state.json"), { force: true });
  const up = await runSender({ origin, dataDir, store });
  check(up === "sent" && spooled(dataDir).length === 0, `online run (${up}) sent every turn`);

  // Send the same turns again and read the answer directly: each must be `same`.
  const grant = await store.read(Date.now());
  check(grant !== undefined, "the grant is still kept");
  if (grant !== undefined) {
    const body: CaptureBody = {
      client: "claude-code",
      plugin_version: PLUGIN_VERSION,
      turns: turns.map(({ key, role, text }) => ({ key, role, text })),
    };
    const answer = await httpSender({ origin, accessToken: grant.accessToken }).send(body);
    const same = answer.kind === "answered" && answer.turns.every((turn) => turn.status === "same");
    check(same, `a resend (${answer.kind}) was answered same for every turn`);
  }

  const revoked = await disconnectCapture(dataDir, { store });
  check(revoked, "turning off revoked the grant on staging");
  check((await store.read(Date.now())) === undefined, "turning off deleted the grant here");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
