// The program skills/capture/SKILL.md runs: `node dist/command-main.mjs`, built from this file.
//
// It prints what runCommand says and always exits 0: a command that fails aborts the whole
// skill, with nothing said. An unexpected error prints a fixed line, never its message, which
// could hold a path.

import { argsOf, runCommand } from "./command.ts";
import { GrantStore } from "./token-store.ts";

async function main(): Promise<string> {
  const { dataDir, session, words } = argsOf(process.argv.slice(2), process.env);
  if (dataDir === undefined) return "Metaphor capture couldn't find its data folder.";
  try {
    return await runCommand(words, { dataDir, session, store: new GrantStore(dataDir) });
  } catch {
    return "Metaphor capture failed. Run /metaphor:capture status to see where it stands.";
  }
}

void main()
  .then((text) => process.stdout.write(`${text}\n`))
  .finally(() => {
    process.exitCode = 0;
  });
