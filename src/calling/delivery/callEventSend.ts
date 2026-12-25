/**
 * Sealing and sending ONE call event to one device of a peer, through the peer's door: the one
 * way it is done, for `CallSignaling` (every 1:1 frame, ring and ring end) and for a stack with
 * no call manager answering a ring the person declined on the notification
 * (`declinedRingAnswer.ts`).
 *
 *   - `sealCallEvent`: the event checked as the receiver will read it (a frame the receiver
 *     refuses is never sent), sealed on the call's sessions to that one device, its envelope.
 *   - `throughCallDoor`: the one rule for a door that answers DOOR_CLOSED.
 *   - `deviceBehind`: the device as the door read lists it.
 */

import { parseCallFrame } from "@/data/crypto/v2/callFrame";
import { encodeCallEvent, type CallEvent } from "@/data/crypto/v2/callEvent";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import type { CallCrypto, CallSessionStore } from "@/infrastructure/crypto/CallCrypto";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import type { CallDevice, CallLink, CallOverDoors } from "./CallOverDoors";

/** Seal `event` for `target` on `store`'s sessions (a handshake where none is held yet). */
export async function sealCallEvent(
  crypto: Pick<CallCrypto, "seal">,
  store: CallSessionStore,
  event: CallEvent,
  target: RatchetTarget,
): Promise<Uint8Array> {
  // Checked as the receiver will read it: a frame the receiver refuses is never sent.
  encodeCallEvent(event);
  const { frame } = await crypto.seal(store, event as unknown as Record<string, unknown>, [target]);
  const envelope = parseCallFrame(frame).envelopes.get(target.deviceId)?.envelope;
  if (!envelope) throw new Error("[CallSignaling] the seal carries no envelope for its device");
  return envelope;
}

/** The server's answer that a door opens nothing any more (revoked, expired, or renewed). */
export function isDoorClosed(err: unknown): boolean {
  return err instanceof RpcError && (err.code as string) === "DOOR_CLOSED";
}

/** A door as a send reads it, and drops a read of it the server answered DOOR_CLOSED on. */
export interface CallDoor {
  read: () => Promise<CallLink>;
  drop: (closed: CallLink) => Promise<void>;
}

/**
 * `send` through the door `door.read` hands out. The one rule for a door that answers
 * DOOR_CLOSED (the person's door renewed or revoked mid-call), for every frame and ring: the
 * door is recorded closed, the cached read of it dropped (unless another send read a new one
 * meanwhile), the door read once more, and `send` tried once through the new one. A read that
 * hands out no other door, or a second DOOR_CLOSED, is the send's failure, by name.
 * MUTATION: read again on every DOOR_CLOSED — a door that stays closed loops for ever.
 */
export async function throughCallDoor<T>(
  doors: Pick<CallOverDoors, "doorClosed">,
  type: string,
  door: CallDoor,
  send: (link: CallLink) => Promise<T>,
): Promise<T> {
  const link = await door.read();
  try {
    return await send(link);
  } catch (err) {
    if (!isDoorClosed(err)) throw err;
    await doors.doorClosed(link);
    await door.drop(link);
    let next: CallLink | null = null;
    try {
      next = await door.read();
    } catch (readErr) {
      logger.info("call.door_reread_failed", {
        type,
        error: readErr instanceof Error ? readErr.name : "unknown",
      });
    }
    const reopened = next !== null && next.door.doorId !== link.door.doorId;
    logger.info("call.door_closed", { type, reopened });
    if (!next || !reopened) throw err;
    return send(next);
  }
}

/**
 * `deviceId` as `link`'s door lists it. A door read again (`throughCallDoor`) that no longer
 * lists the device fails the send by name.
 */
export function deviceBehind(link: CallLink, deviceId: string): CallDevice {
  const device = link.devices.find(d => d.deviceId === deviceId);
  if (!device) throw new DeviceNotBehindDoorError();
  return device;
}

/** A door read again no longer lists the device a frame was sealed for. */
export class DeviceNotBehindDoorError extends Error {
  readonly code = "DEVICE_NOT_BEHIND_DOOR";
  constructor() {
    super("DEVICE_NOT_BEHIND_DOOR: the door read again does not list the device");
    this.name = "DeviceNotBehindDoorError";
  }
}
