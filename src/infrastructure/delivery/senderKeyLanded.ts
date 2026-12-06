/**
 * A command topic, emitted after the commit that stored a member's sender key (or the keys of
 * some of its messages), with the CHAIN it is of (`SenderKeyLanded`): the deposits waiting for a
 * key of that chain are asked again now (`wireDelivery`, `makeKeyWaitsDueForChain`), and no
 * other — a key for one group or epoch woke every key wait of the sender before. Without it a message that came ahead of its key waited for the ten-minute round
 * (the owner saw none of a member's messages).
 *
 * A leaf module on purpose: the carrier emits it and the wiring listens, and the wiring
 * importing the carrier's module made an import cycle that left the name undefined at boot.
 */
export const SENDER_KEY_LANDED = "sender_key_landed";

/** The payload of `SENDER_KEY_LANDED`: the chain a key landed for. */
export interface SenderKeyLanded {
  userId: string;
  groupId: string;
  senderDeviceId: string;
  epoch: number;
}

/** The chain a `SENDER_KEY_LANDED` names, or null when it names none in full. */
export function senderKeyLandedOf(payload: unknown): SenderKeyLanded | null {
  const p = payload as Partial<SenderKeyLanded> | undefined;
  if (
    typeof p?.userId !== "string" ||
    p.userId === "" ||
    typeof p.groupId !== "string" ||
    p.groupId === "" ||
    typeof p.senderDeviceId !== "string" ||
    p.senderDeviceId === "" ||
    typeof p.epoch !== "number" ||
    !Number.isInteger(p.epoch)
  ) {
    return null;
  }
  return { userId: p.userId, groupId: p.groupId, senderDeviceId: p.senderDeviceId, epoch: p.epoch };
}
