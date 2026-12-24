/**
 * A settle's loop over the groups queued for a sender-key reconcile, with this device's standing
 * (`ownDeviceRegistration`, three fresh reads) asked ONCE for the loop: the first group that
 * reaches its reconcile asks it, and every later group of the same loop is handed that answer.
 * The next loop asks again; nothing is kept past it. A read that failed is not kept either: the
 * next group asks again.
 */
import type { OwnDeviceRegistration } from "./GroupMessageCryptoAdapter";

export async function reconcileQueuedGroups(
  conversationIds: Iterable<string>,
  ask: () => Promise<OwnDeviceRegistration>,
  each: (conversationId: string, standing: () => Promise<OwnDeviceRegistration>) => Promise<void>,
): Promise<{ standingReads: number }> {
  let held: Promise<OwnDeviceRegistration> | null = null;
  let standingReads = 0;
  const standing = (): Promise<OwnDeviceRegistration> => {
    // MUTATION: asked per group — three turns of the write connection for every queued group.
    if (held === null) {
      standingReads += 1;
      held = ask().catch(err => {
        held = null;
        throw err;
      });
    }
    return held;
  };
  for (const conversationId of conversationIds) await each(conversationId, standing);
  return { standingReads };
}
