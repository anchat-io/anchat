/**
 * The decline of a 1:1 ring the person declined on the notification, sent by a stack with no
 * call manager (the headless call judge, `headlessRing.ts`): the same `call.reject` the app's
 * `CallSignaling` sends when a declined ring opens (`SignalingHandler.answerDeclinedInvite`),
 * sealed on the session the ring's handshake just made and stored through the caller's door to
 * the caller's device that rang. Its counter is the callee's first in the call (0): nothing else
 * of this call left this device. Sent again later (a decline replayed), the caller drops it as a
 * replayed frame.
 */

import { CallFrameSequence, type CallEvent } from "@/data/crypto/v2/callEvent";
import type { CallCrypto, CallSessionStore } from "@/infrastructure/crypto/CallCrypto";
import type { CallOverDoors } from "./CallOverDoors";
import { deviceBehind, sealCallEvent, throughCallDoor } from "./callEventSend";

export interface DeclinedRingAnswerDeps {
  callCrypto: Pick<CallCrypto, "seal" | "targetsFor">;
  callDoors: Pick<CallOverDoors, "openLink" | "send" | "doorClosed">;
}

export interface DeclinedRing {
  /** The sessions the ring's handshake made on this device. */
  store: CallSessionStore;
  callId: string;
  callerUserId: string;
  /** The caller's device that rang (the handshake's, verified when it opened). */
  callerDeviceId: string;
}

/** The caller's device is no longer on the caller's roster: nobody to tell. */
export class DeclinedRingCallerGoneError extends Error {
  constructor() {
    super("the caller's device that rang is not on the caller's roster");
    this.name = "DeclinedRingCallerGoneError";
  }
}

/** Seal the ring's `call.reject` and store it through the caller's door. Throws when it did not go. */
export async function answerDeclinedRing(
  deps: DeclinedRingAnswerDeps,
  ring: DeclinedRing,
): Promise<void> {
  const target = (await deps.callCrypto.targetsFor(ring.callerUserId)).find(
    t => t.deviceId === ring.callerDeviceId,
  );
  if (!target) throw new DeclinedRingCallerGoneError();
  const event = {
    call_id: ring.callId,
    n: new CallFrameSequence().take(),
    type: "call.reject",
    body: { reason: "declined" },
  } as CallEvent;
  const envelope = await sealCallEvent(deps.callCrypto, ring.store, event, target);
  // The door read for this one send: nothing of the call is kept here to cache it in.
  await throughCallDoor(
    deps.callDoors,
    "call.reject",
    { read: () => deps.callDoors.openLink(ring.callerUserId), drop: async () => undefined },
    link =>
      deps.callDoors.send(link, deviceBehind(link, ring.callerDeviceId), envelope, {
        kind: "stored",
      }),
  );
}
