/**
 * A read through a peer's contact door (`door.presence`, `door.profile`, `door.keys`), and what its
 * DOOR_CLOSED answer makes of the door: the same fact as a deposit's, recorded by
 * the keeper's one rule (`DoorKeeper.markClosed`).
 */
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import type { HeldDoor } from "./doorKeeper";

/**
 * What a read on a peer's contact door (`door.presence`, `door.profile`, `door.keys`) needs of the keeper:
 * the door to ask, and the close of one that answered DOOR_CLOSED in its own transaction.
 */
export interface ContactDoorReads {
  openDoorFor(peerUserId: string): Promise<HeldDoor | null>;
  markClosedNow(peerUserId: string, doorId: string): Promise<void>;
}

/**
 * One read through `peerUserId`'s open CONTACT door. A DOOR_CLOSED answer is the same fact it
 * is to a deposit: the door is marked closed (`markClosed`, the one rule) and the next
 * open contact door asked; none left, or only a stranger's way in (an intro or a QR door,
 * which a contact read never asks), is `null` — nothing known. A presence poll that met a
 * revoked door used to answer it again on every tick and never record it, so the device kept
 * a door that opens nothing. Any other failure is the caller's, as thrown.
 */
export async function askContactDoor<Res>(
  doors: ContactDoorReads,
  peerUserId: string,
  ask: (door: HeldDoor) => Promise<Res>,
): Promise<{ answer: Res } | null> {
  const tried = new Set<string>();
  for (;;) {
    const door = await doors.openDoorFor(peerUserId);
    if (!door || door.kind !== "contact") return null;
    if (tried.has(door.doorId)) {
      // The keeper did not record the close: nothing here can heal it (as the scheduler says).
      throw new Error(`doors: door ${door.doorId} was closed and handed out again`);
    }
    tried.add(door.doorId);
    try {
      return { answer: await ask(door) };
    } catch (err) {
      // MUTATION: rethrown — the closed door is asked again on every poll, for good.
      if (!(err instanceof RpcError) || err.code !== "DOOR_CLOSED") throw err;
      logger.info("doors.contact_read_door_closed", {});
      await doors.markClosedNow(peerUserId, door.doorId);
    }
  }
}
