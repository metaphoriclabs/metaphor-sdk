// One racer for the lock test in sender.test.ts: waits until a shared start time, takes the
// sender lock, holds it a while and prints `held`, `lost` (taken, then lost to another) or
// `out` (never taken).
//
//   node test/lock-racer.ts <data dir> <start time in ms>

import { takeLock } from "../src/sender.ts";

const [dataDir, startAt] = process.argv.slice(2);
if (dataDir === undefined || startAt === undefined) throw new Error("usage: <dir> <start>");

while (Date.now() < Number(startAt)) {
  // Spin, so every racer reaches the lock in the same few milliseconds.
}
const lock = takeLock(dataDir, Date.now());
if (lock === undefined) {
  console.log("out");
} else {
  // Held past every other racer's attempt; this process stays alive, so the lock isn't stale.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  console.log(lock.held() ? "held" : "lost");
}
