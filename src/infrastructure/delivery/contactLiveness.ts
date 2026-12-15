/**
 * Whether a contact is still there, by ONE successful non-claiming `door.keys` read through a
 * contact door it handed this device. A door that answers DOOR_CLOSED is recorded closed and the
 * next one asked (`askContactDoor`); a vanished account's door answers
 * `ACCOUNT_VANISHED { proof }`, judged as every door's is (`PeerVanished`). Any other failure is
 * the caller's, as thrown. What a vanished member's pass and a send's recipient confirmation ask.
 */
import { RpcError } from "@/infrastructure/sync/types";
import { askContactDoor, type ContactDoorReads } from "./contactDoorRead";

/** What one read through a contact's doors answered. */
export type DoorLiveness = "answered" | "no-door" | "vanished" | "unverifiable";

export interface ContactLivenessDeps {
  doors: ContactDoorReads;
  callWithToken(token: string, op: "door.keys", payload: Record<string, unknown>): Promise<unknown>;
  /** The vanish flow's judge of a door's proof. */
  vanished(input: { userId: string; proof: unknown }): Promise<"vanished" | "unverifiable">;
}

export function makeContactLiveness(
  deps: ContactLivenessDeps,
): (userId: string) => Promise<DoorLiveness> {
  return async userId => {
    try {
      const read = await askContactDoor(deps.doors, userId, door =>
        deps.callWithToken(door.token, "door.keys", { pool: "msg", claim_prekeys: false }),
      );
      // MUTATION: "answered" — no open contact door left reads as a live contact.
      return read === null ? "no-door" : "answered";
    } catch (err) {
      // MUTATION: swallowed — a network failure reads as no door, and a vanish pass gives up.
      if (!(err instanceof RpcError) || err.code !== "ACCOUNT_VANISHED") throw err;
      return deps.vanished({ userId, proof: err.details?.proof });
    }
  };
}
