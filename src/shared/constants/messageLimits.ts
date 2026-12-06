/**
 * Canonical message-length limits — the SINGLE source of truth for the composer
 * counter, the send gate, and the ceiling the server enforces.
 *
 * A message had no limit anywhere before this: not in the composer, not in
 * `sendTextMessage`, not in `serverless/message-create`, which checked only that
 * the ciphertext was non-empty. Every chat app caps this, and the absence is
 * what let one long message take a chat screen down.
 *
 * ── ONE LIMIT FOR EVERYONE ──────────────────────────────────────────────────
 *
 * This started as 2000 free / 4000 paid. It was dropped, and
 * the reason is worth keeping: reading a tier inside the composer means keeping
 * it live, and the hook that does that reloads on `users_changed` — which fires
 * on every presence change, anywhere. The resulting re-renders made a text input
 * that could not hold a selection on Android and a composer that felt heavy.
 *
 * A number that gates a chat window is not worth a subscription lookup on the
 * typing path. One limit, no lookup, no re-render, and nothing in the composer
 * that has to know who is paying.
 *
 * ── WHY THE CHARACTER LIMIT IS CLIENT-SIDE ──────────────────────────────────
 *
 * The server receives `encrypted_content`. It cannot count characters, and a
 * byte ceiling does not stand in for one: 4000 Latin characters encrypt to
 * FEWER bytes than 2000 emoji. So the two limits answer different questions:
 *
 *   the CHARACTER limit  → a product rule, enforced where the plaintext exists,
 *                          which is only the client. A modified client bypasses
 *                          it, as in every E2EE app.
 *   the ciphertext BYTE  → a resource bound, enforced by the server on storage,
 *   ceiling                payload, per-recipient fan-out and render cost.
 *
 * Calling the second one a tier gate would be dishonest, so it is not one.
 */

import { WIRE_MESSAGE_MAX_CHARS } from "@/data/crypto/v2/wireSizes.gen";

/** Characters allowed in one message (4096). */
export const MESSAGE_MAX_LENGTH = WIRE_MESSAGE_MAX_CHARS;

/**
 * How close to the limit the counter appears. Below this it stays hidden, so the
 * composer carries no number for the messages that will never approach it —
 * which is all but a handful.
 */
export const MESSAGE_COUNTER_VISIBLE_WITHIN = 200;

/**
 * Hard ceiling on `encrypted_content`, in bytes, enforced by the server
 * (`serverless/message-create`). DERIVED, in one place
 * (`scripts/wire-sizes-codegen.mjs`, facts in `data/crypto/v2/wireSizes.json`),
 * and written for the function and for this side alike.
 *
 * A direct message's `encrypted_content` is the whole fan-out: one envelope for
 * each device of the recipient and for each OTHER device of the sender. A roster
 * holds at most `maxDevicesPerAccount` devices (the chain rule refuses a 6th,
 * `device-limit`), so a payload carries at most `2 x maxDevicesPerAccount`
 * envelopes. The ceiling is that many envelopes of the largest message there is:
 * MESSAGE_MAX_LENGTH characters at up to 4 UTF-8 bytes each, padded inside the
 * seal (Padmé), behind the sealed header, with a sealed handshake in front of
 * each (a device with no session yet), base64-expanded.
 *
 * It was a hand-written 64 KiB derived for ONE ciphertext, which a direct
 * message has not been since the fan-out was per device: with a peer of ten
 * devices (an earlier limit) even "hi" (19 envelopes) was over it.
 * `message-limits.test.ts` pins the envelope count, the arithmetic and the
 * headroom.
 *
 * Kept HERE, next to the character limit, so the two cannot drift apart silently
 * — the same reason profileLimits.ts exists.
 */
export { MESSAGE_CIPHERTEXT_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";

/**
 * What the length of a message being written says: the composer and the edit
 * field read it from here, so a message is held to one limit with one behaviour. The text is never truncated by the field (`maxLength` drops
 * the tail of a paste without a word): over the limit the caller refuses to send
 * or save, and `counter` says by how much.
 */
export function messageLengthState(text: string): {
  /** Characters over the limit; 0 or less when within it. */
  overBy: number;
  isOverLimit: boolean;
  /** The counter appears only in the last stretch, and always once over. */
  showCounter: boolean;
  /** Characters left, or `−n` when over. */
  counter: string;
} {
  const overBy = text.length - MESSAGE_MAX_LENGTH;
  const isOverLimit = overBy > 0;
  return {
    overBy,
    isOverLimit,
    showCounter: text.length >= MESSAGE_MAX_LENGTH - MESSAGE_COUNTER_VISIBLE_WITHIN,
    counter: isOverLimit ? `−${overBy}` : `${MESSAGE_MAX_LENGTH - text.length}`,
  };
}
