// The detached sender startSend runs: `node dist/send-main.mjs`, built from this file.
//
// It prints nothing and always exits 0, as a hook does: it has no terminal, and an error may
// hold a path. What happened is in the counts the next send carries.

import { dataDirOf } from "./capture.ts";
import { runSender } from "./sender.ts";
import { count } from "./spool.ts";
import { GrantStore } from "./token-store.ts";

async function main(): Promise<void> {
  const dataDir = dataDirOf(process.env);
  if (dataDir === undefined) return;
  try {
    await runSender({ dataDir, store: new GrantStore(dataDir) });
  } catch {
    try {
      count(dataDir, "hook_errors");
    } catch {
      // Nothing more can be done without printing.
    }
  }
}

void main().finally(() => {
  process.exitCode = 0;
});
