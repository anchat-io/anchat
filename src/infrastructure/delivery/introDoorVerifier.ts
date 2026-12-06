/**
 * How a door is PROVED to be a peer's: the one order
 * every group-log door proof follows (`pairDoors.ts`: a slot's member, a joiner, a rejoin
 * request's door, a leave request's sender).
 *
 *   1. `door.keys` through the door's own token;
 *   2. the answer names the account the caller expects (a door that answers as another
 *      account proves nothing, `DoorKeysAccountMismatchError`);
 *   3. the served roster verified like every served roster (`ServedRosterVerifier`), so the
 *      account key the roster chain holds can be held against the key the log pins.
 *
 * It caches nothing: a door that is not yet anyone's held door has not earned a place in the
 * served-keys cache.
 */

import { DoorKeysAccountMismatchError } from "./deliveryPorts";
import type { TokenDoorCaller } from "./interfaces";
import type { ServedRosterVerifier, VerifiedKeys } from "./servedRosterVerifier";

export async function proveDoorKeys(
  deps: {
    tokens: TokenDoorCaller;
    verifier: Pick<ServedRosterVerifier, "verifyServedKeys">;
  },
  token: string,
  userId: string,
): Promise<VerifiedKeys> {
  const res = (await deps.tokens.callWithToken(token, "door.keys", {
    pool: "msg",
    claim_prekeys: false,
  })) as { user_id?: unknown; roster?: unknown; devices?: unknown } | null;
  // MUTATION: the account not checked — a door that answers as another account is proved as
  // the subject's.
  if (res?.user_id !== userId) throw new DoorKeysAccountMismatchError(userId, res?.user_id);
  return deps.verifier.verifyServedKeys(userId, res.roster, res.devices);
}
