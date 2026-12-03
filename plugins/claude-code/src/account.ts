// Signing in to capture and signing out of it: what `/metaphor:capture on` and `off` call
// (slice 6 adds the commands). Neither runs on its own: only the person's command starts them.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { turnOff } from "./capture.ts";
import { CaptureError, type Fetch } from "./http.ts";
import { deleteLedgers } from "./ledger.ts";
import { revoke, type SignInOptions, signIn } from "./oauth.ts";
import { SERVER_OFF_FILE, STATE_FILE } from "./sender.ts";
import {
  type Backend,
  type Grant,
  GrantNotKeptError,
  GrantStore,
  GrantUnreadableError,
} from "./token-store.ts";

/**
 * Signs the person in through their browser and keeps the grant. Returns where it is kept;
 * `file` means the machine has no keychain, and `warn` has told the person so once.
 *
 * Refuses, before the browser opens, while the kept grant can't be read (a locked keychain):
 * the old grant couldn't be revoked, and would stay live on the server with no one holding it.
 * Otherwise the old grant is revoked, best effort, once the new one is granted. A new grant the
 * keychain won't keep is revoked too, so no grant is left live that nothing here holds.
 */
export async function connectCapture(
  dataDir: string,
  options: SignInOptions & { store?: GrantStore; warn?: (message: string) => void } = {},
): Promise<Backend["kind"]> {
  const store =
    options.store ?? new GrantStore(dataDir, options.warn ? { warn: options.warn } : {});
  const now = options.now ?? Date.now;
  const fetchFn = options.fetch ?? fetch;
  let old: Grant | undefined;
  try {
    old = await store.read(now());
  } catch (error) {
    if (error instanceof GrantUnreadableError) throw new CaptureError("keychain-locked");
    throw error;
  }
  const grant = await signIn(options);
  if (old !== undefined && old.refreshToken !== grant.refreshToken) await revoke(fetchFn, old);
  try {
    return await store.write(grant);
  } catch (error) {
    await revoke(fetchFn, grant);
    if (error instanceof GrantNotKeptError) throw new CaptureError("keychain-refused");
    throw error;
  }
}

/**
 * Turns capture off: the controls say off, every grant found is revoked on the server when it
 * can be reached and deleted here whether or not, then the spool, counts, backoff, session
 * ledgers and the server's off are deleted. The grant goes first, so a file that can't be
 * deleted never leaves it behind. Returns true only when there was a grant and the server
 * confirmed revoking every one found, with nowhere left unread.
 */
export async function disconnectCapture(
  dataDir: string,
  options: { store?: GrantStore; fetch?: Fetch; now?: () => number } = {},
): Promise<boolean> {
  turnOff(dataDir);
  const store = options.store ?? new GrantStore(dataDir);
  let confirmed = false;
  try {
    try {
      const all = await store.readAll((options.now ?? Date.now)());
      confirmed = !all.unreadable && all.grants.length > 0;
      for (const grant of all.grants) {
        if (!(await revoke(options.fetch ?? fetch, grant))) confirmed = false;
      }
    } finally {
      await store.remove();
    }
  } finally {
    rmSync(join(dataDir, STATE_FILE), { force: true });
    rmSync(join(dataDir, SERVER_OFF_FILE), { force: true });
    deleteLedgers(dataDir);
  }
  return confirmed;
}
