/**
 * What each DM control may carry.
 *
 * A control plaintext is exactly its suite's control size (`padding.ts`): one that would
 * not fit is refused, never padded past it, so every control label has a DECLARED
 * MAXIMUM, checked when the event is planned (`dmEvent.ts` `control`), against the
 * smallest control capacity a build may seal under (`sealableControlCapacity`):
 *
 *  - a label that carries a LIST is cut to the capacity by its writer: the number of
 *    items one control holds is computed from the capacity and the widest item, never
 *    a constant (`dmDeleteIdsPerControl`, `declineItemsPerControl`);
 *  - every other field has a bound of its own here, picked from what the app sends with a
 *    margin, so the worst case of the label fits; a writer past a bound is refused by
 *    name (`ControlTooLargeError`, `control-too-large`).
 *
 * The arithmetic is in `tests/specs/dm-control-bounds.test.ts`: each label's worst case at
 * its bounds, against the capacity.
 */

import { ControlTooLargeError } from "./padding";

/** An id a control names (a user, a conversation, a message, a door, a device): `oh.IsDeviceID`'s 64. */
export const DM_CONTROL_ID_MAX = 64;
/** An instant in its ISO form (24 characters) or a version id: with margin. */
export const DM_CONTROL_STAMP_MAX = 40;
/** A friend QR's secret (base64url of 32 bytes: 43): with margin. */
export const DM_CONTROL_SECRET_MAX = 64;
/** An account or conversation id: a UUID (`senderCert.ts` `USER_ID`, `generateUUID`). */
export const DM_CONTROL_ACCOUNT_ID_MAX = 36;
/** A door id: 32 hex digits (`oh.DoorIDOfResource`). */
export const DM_CONTROL_DOOR_ID_MAX = 32;
/** An instant as the app writes it: strict ISO with milliseconds, 24 characters. */
export const DM_CONTROL_INSTANT_MAX = 24;
/**
 * A door token inside a control: an Orama capability, `base64url(claims)` "." its MAC. The
 * LONGEST the gateway mints for a door is 586 characters (every free claim at its longest,
 * `group-log-control-size.test.ts` `longestMintedDoorToken`); the reader of a deposit's reply
 * door takes up to 2048 (`deposit.ts`), which no control holds. 600: the longest minted with
 * 14 to spare. A `dm.request` at every bound is then 1011 of its 1020-byte capacity.
 */
export const DM_CONTROL_DOOR_TOKEN_MAX = 600;
/** An Ed25519 signature in base64 (88): with margin. */
export const DM_CONTROL_SIG_MAX = 96;
/** A wallet address (Solana 44, Ethereum 42, Bitcoin bech32 up to 62): with margin. */
export const DM_CONTROL_ADDRESS_MAX = 128;
/** The chains a `wallets` answer may name (`SOL`, `ETH`, `BTC`). */
export const DM_CONTROL_WALLET_CHAINS = 3;

const enc = new TextEncoder();

function tooLarge(type: string, what: string, bytes: number, max: number): never {
  throw new ControlTooLargeError(`${type}: ${what} is ${bytes} bytes, at most ${max}`);
}

function bounded(type: string, what: string, v: unknown, max: number): void {
  if (typeof v !== "string") return; // the shape is the reader's (`readControlPayload`)
  const bytes = enc.encode(v).length;
  if (bytes > max) tooLarge(type, what, bytes, max);
}

function objectOf(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function door(type: string, what: string, v: unknown): void {
  const d = objectOf(v);
  bounded(type, `${what}.door_id`, d.door_id, DM_CONTROL_DOOR_ID_MAX);
  bounded(type, `${what}.token`, d.token, DM_CONTROL_DOOR_TOKEN_MAX);
}

function list(type: string, what: string, v: unknown, max: number): unknown[] {
  if (!Array.isArray(v)) return [];
  if (v.length > max) tooLarge(type, `${what} (items)`, v.length, max);
  return v;
}

/**
 * The field bounds of each JSON control a writer plans (the payload as framed, with its
 * `event_id`). A label not named here carries no field that grows: its worst case is
 * fixed, and the capacity check alone holds it.
 */
const FIELD_BOUNDS: Readonly<Record<string, (p: Record<string, unknown>) => void>> = {
  "message.deleted": p => {
    bounded("message.deleted", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    for (const id of list("message.deleted", "message_ids", p.message_ids, Infinity)) {
      bounded("message.deleted", "message_id", id, DM_CONTROL_ID_MAX);
    }
  },
  "reaction.set": p => {
    bounded("reaction.set", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    bounded("reaction.set", "message_id", p.message_id, DM_CONTROL_ID_MAX);
  },
  "pin.set": p => {
    bounded("pin.set", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    bounded("pin.set", "message_id", p.message_id, DM_CONTROL_ID_MAX);
  },
  "dm.request": p => {
    bounded("dm.request", "to_user_id", p.to_user_id, DM_CONTROL_ACCOUNT_ID_MAX);
    bounded("dm.request", "conversation_id", p.conversation_id, DM_CONTROL_ACCOUNT_ID_MAX);
    bounded("dm.request", "created_at", p.created_at, DM_CONTROL_INSTANT_MAX);
    door("dm.request", "reply_door", p.reply_door);
    bounded("dm.request", "friend_secret", p.friend_secret, DM_CONTROL_SECRET_MAX);
  },
  "dm.accept": p => {
    bounded("dm.accept", "to_user_id", p.to_user_id, DM_CONTROL_ID_MAX);
    bounded("dm.accept", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
  },
  "dm.close": p => {
    bounded("dm.close", "to_user_id", p.to_user_id, DM_CONTROL_ID_MAX);
    bounded("dm.close", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    bounded("dm.close", "reason", p.reason, DM_CONTROL_STAMP_MAX);
  },
  "dm.cancel": p => {
    bounded("dm.cancel", "to_user_id", p.to_user_id, DM_CONTROL_ID_MAX);
    bounded("dm.cancel", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    bounded("dm.cancel", "reason", p.reason, DM_CONTROL_STAMP_MAX);
  },
  "privacy.exempt": p => {
    bounded("privacy.exempt", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    bounded("privacy.exempt", "set_at", p.set_at, DM_CONTROL_STAMP_MAX);
  },
  wallets: p => {
    const addresses = objectOf(p.addresses);
    const chains = Object.keys(addresses);
    if (chains.length > DM_CONTROL_WALLET_CHAINS) {
      tooLarge("wallets", "addresses (chains)", chains.length, DM_CONTROL_WALLET_CHAINS);
    }
    for (const chain of chains) {
      bounded("wallets", "chain", chain, 8);
      bounded("wallets", `addresses.${chain}`, addresses[chain], DM_CONTROL_ADDRESS_MAX);
    }
  },
  // The missed calls an own device saw: ids only, cut by
  // `callsSeenIdsPerControl`.
  "calls.seen": p => {
    for (const id of list("calls.seen", "call_ids", p.call_ids, Infinity)) {
      bounded("calls.seen", "call_id", id, DM_CONTROL_ID_MAX);
    }
  },
  // A ring an own device answered or declined: its id and a fixed word.
  "call.ring-word": p => {
    bounded("call.ring-word", "call_id", p.call_id, DM_CONTROL_ID_MAX);
  },
  "attachment.caps-want": p => {
    bounded("attachment.caps-want", "attachment_id", p.attachment_id, DM_CONTROL_ID_MAX);
  },
  "door.handover": p => {
    // One door per control: two worst-case tokens do not fit one.
    for (const d of list("door.handover", "doors", p.doors, 1)) door("door.handover", "doors", d);
    if (p.intro !== undefined) {
      if (Array.isArray(p.doors) && p.doors.length > 0) {
        tooLarge("door.handover", "doors beside the intro door (items)", p.doors.length + 1, 1);
      }
      door("door.handover", "intro", p.intro);
    }
    // The door of the recipient's the sender names as held: one door id.
    bounded("door.handover", "holds_door", p.holds_door, DM_CONTROL_DOOR_ID_MAX);
  },
  "account.vanishing": p => {
    bounded("account.vanishing", "device_id", p.device_id, DM_CONTROL_ID_MAX);
    bounded("account.vanishing", "vanish_at", p.vanish_at, DM_CONTROL_STAMP_MAX);
    bounded("account.vanishing", "nonce", p.nonce, DM_CONTROL_SECRET_MAX);
    bounded("account.vanishing", "device_sig", p.device_sig, DM_CONTROL_SIG_MAX);
    bounded("account.vanishing", "keys_hash", p.keys_hash, DM_CONTROL_SECRET_MAX);
  },
  "retry.decline": p => {
    bounded("retry.decline", "conversation_id", p.conversation_id, DM_CONTROL_ID_MAX);
    for (const item of list("retry.decline", "items", p.items, Infinity)) {
      const i = objectOf(item);
      bounded("retry.decline", "items.message_id", i.message_id, DM_CONTROL_ID_MAX);
      bounded("retry.decline", "items.version_id", i.version_id, DM_CONTROL_STAMP_MAX);
    }
  },
};

/** Refuse, by name, a planned JSON control past one of its field bounds. */
export function requireDmControlFieldBounds(type: string, payload: Record<string, unknown>): void {
  FIELD_BOUNDS[type]?.(payload);
}

/** The JSON length of `payload` (UTF-8 bytes): what the capacity is spent on. */
function jsonBytes(payload: unknown): number {
  return enc.encode(JSON.stringify(payload)).length;
}

/** How many items of `widest` JSON bytes fit beside a payload whose list is empty. */
function itemsPerControl(capacity: number, emptyPayload: unknown, widest: unknown): number {
  const fixed = jsonBytes(emptyPayload);
  // Each item: its JSON, and a comma before every one but the first.
  const per = jsonBytes(widest) + 1;
  const n = Math.floor((capacity - fixed + 1) / per);
  if (n < 1) {
    throw new ControlTooLargeError(
      `a control of ${capacity} bytes holds no item of ${per - 1} beside ${fixed}`,
    );
  }
  return n;
}

const WIDEST_ID = "f".repeat(DM_CONTROL_ID_MAX);
const WIDEST_STAMP = "9".repeat(DM_CONTROL_STAMP_MAX);
const EVENT_ID = "e".repeat(32);

/**
 * How many message ids one `message.deleted` names at `capacity` (`dmControlCapacity`):
 * every field at its bound, every id at 64. The bulk delete cuts by this.
 * MUTATION: a constant (100) — a delete of more than the capacity holds is refused at the
 * plan, and a bulk delete of more than 32 messages failed for good.
 */
export function dmDeleteIdsPerControl(capacity: number): number {
  return itemsPerControl(
    capacity,
    {
      event_id: EVENT_ID,
      conversation_id: WIDEST_ID,
      message_ids: [],
      deleted_at: WIDEST_STAMP,
      position: Number.MAX_SAFE_INTEGER,
    },
    WIDEST_ID,
  );
}

/**
 * How many call ids one `calls.seen` names at `capacity`: every id at 64. The Calls tab's mark
 * cuts by this. MUTATION: a constant (200) — a mark of more missed calls than one control holds
 * is refused at its plan, and the other devices are never told.
 */
export function callsSeenIdsPerControl(capacity: number): number {
  return itemsPerControl(capacity, { event_id: EVENT_ID, call_ids: [] }, WIDEST_ID);
}

/** How many items one `retry.decline` carries at `capacity`: every field at its bound. */
export function declineItemsPerControl(capacity: number): number {
  return itemsPerControl(
    capacity,
    { conversation_id: WIDEST_ID, reason: "unavailable", items: [], event_id: EVENT_ID },
    { message_id: WIDEST_ID, version_id: WIDEST_STAMP },
  );
}

/**
 * How many items one `retry.request` names at `capacity`: the signed request (every field at
 * its bound, the keys by their hash) framed as bytes beside its event id and conversation
 * (`encodeDmControlBytes`: 4 + 32 + 4 + 64 + 4).
 * MUTATION: a constant (200) — a request no control holds, refused at its plan.
 */
export function retryRequestItemsPerControl(capacity: number): number {
  const framing = 4 + 32 + 4 + DM_CONTROL_ID_MAX + 4;
  return itemsPerControl(
    capacity - framing,
    {
      request_id: "f".repeat(32),
      sender_device_id: WIDEST_ID,
      conversation_id: WIDEST_ID,
      sender_user_id: WIDEST_ID,
      class: "session",
      items: [],
      requested_at: WIDEST_STAMP,
      user_action: true,
      sig: "A".repeat(88),
      keys_hash: "A".repeat(44),
    },
    { message_id: WIDEST_ID, version_id: WIDEST_STAMP },
  );
}
