/**
 * When a sender key is due for replacement without anything having changed.
 *
 * Rotation on a membership change is forced by the group. This is the
 * other half: a group whose membership never moves would keep one sender key
 * for ever, and a key that leaked once — a snapshot of a device, a backup — would
 * keep reading everything that sender writes. A new key, handed over on the
 * pairwise ratchets (which have healed since), puts the group back on a channel
 * the snapshot cannot follow.
 *
 * THE RULE: a key is replaced when it is 7 days old
 * OR has sealed 1000 messages, whichever comes first.
 *
 * THREE THINGS THIS FILE REFUSES TO DO
 *
 *   - It does not run on a timer. `rotationDue` is a question asked by a send,
 *     with the key in hand, so a group nobody writes in costs nothing and only
 *     an actual sender pays ("lazy, never on a timer").
 *   - It does not read a clock. The time is an argument, and the caller passes
 *     the SERVER's (`ServerClock`): a device clock set back would otherwise
 *     keep a key alive past its week, and one set forward would rotate it on
 *     every send.
 *   - It does not decide for a key whose age it cannot know. A key written by a
 *     build before this one has no mint time, and neither does one whose recorded
 *     time lies beyond what any clock error explains. Both are "the age is not
 *     known", which is not "the age is zero": the key is replaced, once, under a
 *     reason that says so, rather than judged young.
 *
 * The message count is not stored here. A sender chain already counts what it
 * has sealed (`messageNumber`, saved with the key in the same transaction as
 * each message), so the count is per key, survives a restart, and cannot drift
 * from the chain it describes.
 */

import type { OwnSenderKey } from "./senderKey";

/** 7 days. */
export const SENDER_KEY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 1000 messages. */
export const SENDER_KEY_MAX_MESSAGES = 1000;

/**
 * How far past the server's now a recorded mint time may lie before it stops
 * being believable. Two measurements of the server's clock differ by a round
 * trip; five minutes is the bound the server itself gives a signed time
 * (`issued_in_future`), so nothing an honest clock does is refused by it.
 */
export const MINT_TIME_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

export interface SenderKeyRotationThresholds {
  /** A key this old is replaced. */
  readonly maxAgeMs: number;
  /** A key that has sealed this many messages is replaced. */
  readonly maxMessages: number;
}

/** What every release build uses. */
export const PRODUCTION_ROTATION: SenderKeyRotationThresholds = Object.freeze({
  maxAgeMs: SENDER_KEY_MAX_AGE_MS,
  maxMessages: SENDER_KEY_MAX_MESSAGES,
});

/** Why a key is replaced. Each is a different fact, in the log as in the code. */
export type SenderKeyRotationReason =
  /** The key has sealed `maxMessages` messages. */
  | "rotation-messages"
  /** The key is `maxAgeMs` old by the server's clock. */
  | "rotation-age"
  /** The key has no usable mint time: its age cannot be judged. */
  | "rotation-age-unknown";

export function assertValidThresholds(t: SenderKeyRotationThresholds): void {
  if (!Number.isInteger(t.maxMessages) || t.maxMessages < 1) {
    throw new Error(
      `sender key rotation: maxMessages must be a whole number >= 1, got ${t.maxMessages}`,
    );
  }
  if (!Number.isInteger(t.maxAgeMs) || t.maxAgeMs < 1) {
    throw new Error(`sender key rotation: maxAgeMs must be a whole number >= 1, got ${t.maxAgeMs}`);
  }
}

/**
 * Is this key due for replacement at `serverNowMs`? Null when it is not.
 *
 * The count is asked first because it needs no clock, so a key that is full is
 * replaced as such even when its age is unknown.
 */
export function senderKeyRotationDue(
  key: Pick<OwnSenderKey, "messageNumber" | "mintedAtMs">,
  serverNowMs: number,
  thresholds: SenderKeyRotationThresholds,
): SenderKeyRotationReason | null {
  assertValidThresholds(thresholds);
  if (!Number.isFinite(serverNowMs)) {
    throw new Error(`sender key rotation: the server time must be a number, got ${serverNowMs}`);
  }
  if (key.messageNumber >= thresholds.maxMessages) return "rotation-messages";
  if (key.mintedAtMs === null) return "rotation-age-unknown";
  const age = serverNowMs - key.mintedAtMs;
  if (age < -MINT_TIME_FUTURE_TOLERANCE_MS) return "rotation-age-unknown";
  if (age >= thresholds.maxAgeMs) return "rotation-age";
  return null;
}

/**
 * How old the key is by the server's clock, or null when that is not known.
 * For the log: an age that cannot be known is `null`, never 0.
 */
export function senderKeyAgeMs(
  key: Pick<OwnSenderKey, "mintedAtMs">,
  serverNowMs: number,
): number | null {
  if (key.mintedAtMs === null) return null;
  const age = serverNowMs - key.mintedAtMs;
  return age < -MINT_TIME_FUTURE_TOLERANCE_MS ? null : Math.max(0, age);
}
