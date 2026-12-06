/**
 * Is a pending Vanish due now — and if so, run it (`usePendingVanishRetry`).
 *
 * Due only when there is one, it is for the account signed in now, the phone
 * is connected, and no teardown or vanish is already running. The vanish
 * itself decides what a try that still cannot send it means (kept, or never
 * kept again); this only decides WHEN to try.
 */
import type { PendingVanish } from "@/shared/pendingVanish";

type PendingVanishRun = "none" | "not-this-account" | "offline" | "busy" | "ran";

export interface PendingVanishRetryDeps {
  read: () => Promise<PendingVanish | null>;
  account: () => { rootId: string | null; userId: string | null };
  connected: () => boolean;
  busy: () => boolean;
  vanish: (rootId: string, userId: string) => Promise<unknown>;
}

export async function runPendingVanishIfDue(
  deps: PendingVanishRetryDeps,
): Promise<PendingVanishRun> {
  const pending = await deps.read();
  if (!pending) return "none";
  const { rootId, userId } = deps.account();
  if (userId !== pending.userId || rootId !== pending.rootId) return "not-this-account";
  if (!deps.connected()) return "offline";
  if (deps.busy()) return "busy";
  await deps.vanish(pending.rootId, pending.userId);
  return "ran";
}
