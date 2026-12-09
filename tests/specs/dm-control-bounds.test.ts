/**
 * Every DM control label has a declared maximum, and its worst case fits ONE control of
 * the smallest size a build may seal under (`dmControlBounds.ts`).
 *
 * A control plaintext is exactly its suite's control size (suite 2: 1408): one that would
 * not fit is refused by name (`control-too-large`), never padded to two. So each label is
 * held here at its bounds: the worst case encodes; one past a bound refuses by name, or —
 * for a label that carries a list — the list is cut by a count computed from the capacity.
 *
 * Three labels did not fit at first, and were made to: `account.vanishing` and
 * `retry.request` name the device's credential by its keys' hash (the reader takes the
 * keys the deposit's certificate proved), `door.handover` carries one door per control.
 */
import {
  dmControlCapacity,
  encodeDmControl,
  encodeDmControlBytes,
  encodeDmDeleted,
  encodeDmPinSet,
  encodeDmReactionSet,
  encodeDmReceipt,
  readDmEvent,
} from "@/data/crypto/v2/dmEvent";
import {
  declineItemsPerControl,
  DM_CONTROL_ACCOUNT_ID_MAX,
  DM_CONTROL_ADDRESS_MAX,
  DM_CONTROL_DOOR_ID_MAX,
  DM_CONTROL_DOOR_TOKEN_MAX,
  DM_CONTROL_ID_MAX,
  DM_CONTROL_SECRET_MAX,
  DM_CONTROL_STAMP_MAX,
  dmDeleteIdsPerControl,
  callsSeenIdsPerControl,
  retryRequestItemsPerControl,
} from "@/data/crypto/v2/dmControlBounds";
import { ControlTooLargeError } from "@/data/crypto/v2/padding";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_MAX_CLASSES,
  LARGEST_ENVELOPE,
  WIRE_CONTROL_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import { depositFits, rosterHandshakeBody } from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { doorProof } from "@/data/crypto/v2/rosterProof";
import { handedDoorProofFits } from "@/infrastructure/delivery/rosterProofSource";

const EVENT = "e".repeat(32);
const ID = "f".repeat(DM_CONTROL_ID_MAX);
const STAMP = "2026-11-20T12:00:00.000Z";
const MAX = Number.MAX_SAFE_INTEGER;
const b64 = (bytes: number) => "A".repeat(Math.ceil(bytes / 3) * 4);
const door = (token: number) => ({
  door_id: "d".repeat(DM_CONTROL_DOOR_ID_MAX),
  token: "T".repeat(token),
  expires_min: MAX,
});
const UUID = "u".repeat(DM_CONTROL_ACCOUNT_ID_MAX);

describe("the capacity every DM control is planned against", () => {
  it("is suite 2's: 1408 less the certificate's real worst case and the framing", () => {
    expect(WIRE_CONTROL_BYTES[2]).toBe(1408);
    // `anchat-dm-message.deleted-v1` (28): 1408 − (4 + 4 + 340 + 4 + 4 + 28 + 5 + 4) = 1015.
    // MUTATION (the plan form's own suite): 1474, suite 1's — too large for a suite-2 seal.
    expect(dmControlCapacity("message.deleted")).toBe(1015);
  });
});

describe("a label that carries a list is cut by the capacity", () => {
  it("message.deleted: the ids one control holds at 64 characters, and one more refused", () => {
    const n = dmDeleteIdsPerControl(dmControlCapacity("message.deleted"));
    expect(n).toBe(11);
    const ids = (k: number) => Array.from({ length: k }, (_, i) => `${i}`.padStart(64, "0"));
    const del = (k: number) =>
      encodeDmDeleted({
        eventId: EVENT,
        conversationId: ID,
        messageIds: ids(k),
        deletedAt: STAMP,
        position: MAX,
      });
    expect(readDmEvent(del(n), 1).type).toBe("message.deleted");
    // MUTATION (the bulk delete cut by 100): refused at the plan past this count.
    expect(() => del(n + 1)).toThrow(ControlTooLargeError);
    expect(() => del(n + 1)).toThrow(/control-too-large/);
  });

  it("calls.seen: the call ids one control holds at 64 characters, and one more refused", () => {
    const n = callsSeenIdsPerControl(dmControlCapacity("calls.seen"));
    const seen = (ids: string[]) =>
      encodeDmControl("calls.seen", { event_id: EVENT, call_ids: ids });
    const ids = (k: number) => Array.from({ length: k }, (_, i) => `${i}`.padStart(64, "0"));
    expect(readDmEvent(seen(ids(n)), 1).type).toBe("calls.seen");
    // MUTATION (cut by a constant 200): refused at the plan past this count.
    expect(() => seen(ids(n + 1))).toThrow(ControlTooLargeError);
    // MUTATION (no id bound): an id past 64 is refused by name at the plan.
    expect(() => seen(["x".repeat(65)])).toThrow(ControlTooLargeError);
  });

  it("retry.decline: the items one control holds, and one more refused", () => {
    const n = declineItemsPerControl(dmControlCapacity("retry.decline"));
    expect(n).toBe(6);
    const decline = (k: number) =>
      encodeDmControl("retry.decline", {
        event_id: EVENT,
        conversation_id: ID,
        reason: "unavailable",
        items: Array.from({ length: k }, (_, i) => ({
          message_id: `${i}`.padStart(64, "0"),
          version_id: "9".repeat(DM_CONTROL_STAMP_MAX),
        })),
      });
    expect(() => decline(n)).not.toThrow();
    expect(() => decline(n + 1)).toThrow(ControlTooLargeError);
  });
});

describe("every other label fits at its bounds, and one past a bound is refused by name", () => {
  const cases: Array<{
    type: Parameters<typeof encodeDmControl>[0];
    worst: Record<string, unknown>;
    over?: Record<string, unknown>;
  }> = [
    {
      type: "dm.request",
      worst: {
        to_user_id: UUID,
        conversation_id: UUID,
        generation: MAX,
        created_at: STAMP,
        reply_door: door(DM_CONTROL_DOOR_TOKEN_MAX),
        friend_secret: "s".repeat(DM_CONTROL_SECRET_MAX),
      },
      // MUTATION (no token bound): a request with a longer reply door is padded past the
      // control size at its seal instead of refused at its plan.
      over: { reply_door: door(DM_CONTROL_DOOR_TOKEN_MAX + 1) },
    },
    {
      type: "dm.accept",
      worst: { to_user_id: ID, conversation_id: ID, generation: MAX },
      over: { to_user_id: `${ID}x` },
    },
    {
      type: "dm.close",
      worst: { to_user_id: ID, conversation_id: ID, generation: MAX, reason: "cancelled" },
      over: { to_user_id: `${ID}x` },
    },
    {
      type: "privacy.exempt",
      worst: { conversation_id: ID, ghost_trail: true, wallet_cloak: true, set_at: STAMP },
      over: { set_at: "9".repeat(DM_CONTROL_STAMP_MAX + 1) },
    },
    {
      type: "wallets",
      worst: {
        addresses: {
          SOL: "a".repeat(DM_CONTROL_ADDRESS_MAX),
          ETH: "b".repeat(DM_CONTROL_ADDRESS_MAX),
          BTC: "c".repeat(DM_CONTROL_ADDRESS_MAX),
        },
        version: MAX,
      },
      over: {
        addresses: {
          SOL: "a",
          ETH: "b",
          BTC: "c",
          XYZ: "d",
        },
      },
    },
    { type: "wallets.want", worst: {} },
    { type: "tier.changed", worst: {} },
    { type: "handover.groups", worst: { groups: MAX } },
    { type: "handover.taken", worst: {} },
    {
      type: "attachment.caps-want",
      worst: { attachment_id: ID },
      over: { attachment_id: `${ID}x` },
    },
  ];

  it.each(cases)("$type", ({ type, worst, over }) => {
    const sealed = encodeDmControl(type, { ...worst, event_id: EVENT });
    expect(readDmEvent(sealed, 1).type).toBe(type);
    if (over) {
      expect(() => encodeDmControl(type, { ...worst, ...over, event_id: EVENT })).toThrow(
        ControlTooLargeError,
      );
    }
  });

  it("the content events: reaction, pin and receipt at their bounds", () => {
    // An emoji of 32 UTF-16 units, each a 3-byte BMP character: its widest in UTF-8.
    expect(() =>
      encodeDmReactionSet({
        eventId: EVENT,
        conversationId: ID,
        messageId: ID,
        emoji: "❤".repeat(32),
        setAt: MAX,
      }),
    ).not.toThrow();
    expect(() =>
      encodeDmPinSet({
        eventId: EVENT,
        conversationId: ID,
        messageId: ID,
        pinned: true,
        setAt: MAX,
      }),
    ).not.toThrow();
    expect(() =>
      encodeDmReceipt({ eventId: EVENT, conversationId: ID, readThrough: MAX }),
    ).not.toThrow();
    expect(() =>
      encodeDmReactionSet({
        eventId: EVENT,
        conversationId: ID,
        messageId: `${ID}x`,
        emoji: null,
        setAt: MAX,
      }),
    ).toThrow();
  });

  it("the profile mails, framed as bytes: their worst cases (padding.test.ts) fit", () => {
    // The largest profile mail payload is a grant, 323 bytes at its worst (padding.test.ts).
    const framed = encodeDmControlBytes("profile.grant", {
      eventId: EVENT,
      conversationId: null,
      inner: new Uint8Array(323),
    });
    expect(framed.length).toBe(WIRE_CONTROL_BYTES[1]);
    const capacity = dmControlCapacity("profile.grant");
    // `[event_id, "", inner]`: 4 + 32 + 4 + 0 + 4 framing.
    expect(323 + 44).toBeLessThanOrEqual(capacity);
  });
});

describe("the three labels that did not fit, made to", () => {
  it("account.vanishing names its credential by the keys' hash: its worst case fits", () => {
    const vanish = {
      event_id: EVENT,
      vanish_at: "9".repeat(DM_CONTROL_STAMP_MAX),
      nonce: b64(16),
      device_id: ID,
      device_sig: b64(64),
      roster_version: MAX,
      keys_hash: b64(32),
    };
    expect(() => encodeDmControl("account.vanishing", vanish)).not.toThrow();
    // MUTATION (the keys carried again): 2079 bytes against 1013, refused at the plan.
    const withKeys = {
      ...vanish,
      credential: { suite: 1, ed25519_pub: b64(32), x25519_pub: b64(32), mlkem_pub: b64(1184) },
    };
    expect(() => encodeDmControl("account.vanishing", withKeys)).toThrow(ControlTooLargeError);
    expect(() => encodeDmControl("account.vanishing", { ...vanish, device_id: `${ID}x` })).toThrow(
      ControlTooLargeError,
    );
  });

  it("retry.request: the items one control holds with the keys' hash, and one more refused", () => {
    const per = retryRequestItemsPerControl(dmControlCapacity("retry.request"));
    expect(per).toBe(2);
    const request = (k: number) =>
      new TextEncoder().encode(
        JSON.stringify({
          request_id: "f".repeat(32),
          sender_device_id: ID,
          conversation_id: ID,
          sender_user_id: ID,
          class: "session",
          items: Array.from({ length: k }, (_, i) => ({
            message_id: `${i}`.padStart(64, "0"),
            version_id: "9".repeat(DM_CONTROL_STAMP_MAX),
          })),
          requested_at: "9".repeat(DM_CONTROL_STAMP_MAX),
          user_action: true,
          sig: "A".repeat(88),
          keys_hash: "A".repeat(44),
        }),
      );
    const framed = (k: number) =>
      encodeDmControlBytes("retry.request", {
        eventId: EVENT,
        conversationId: ID,
        inner: request(k),
      });
    expect(() => framed(per)).not.toThrow();
    expect(() => framed(per + 1)).toThrow(ControlTooLargeError);
  });

  it("door.handover: one door per control, each at its worst case; two in one refused", () => {
    const own = {
      event_id: EVENT,
      doors: [door(DM_CONTROL_DOOR_TOKEN_MAX)],
      ring_key: { key: b64(32), generation: MAX },
      // The roster version the sender holds of the recipient's, at its worst case.
      holds_roster: MAX,
      // The door of the recipient's the sender names as held (the stated door).
      holds_door: "h".repeat(DM_CONTROL_DOOR_ID_MAX),
      // When the sender said it, at its worst case.
      said_at: MAX,
    };
    const intro = { event_id: EVENT, doors: [], intro: door(DM_CONTROL_DOOR_TOKEN_MAX) };
    // A statement: no door, the door id it holds alone — at its worst case.
    const statement = {
      event_id: EVENT,
      doors: [],
      holds_door: "h".repeat(DM_CONTROL_DOOR_ID_MAX),
      said_at: MAX,
    };
    expect(() => encodeDmControl("door.handover", own)).not.toThrow();
    expect(() => encodeDmControl("door.handover", intro)).not.toThrow();
    expect(() => encodeDmControl("door.handover", statement)).not.toThrow();
    // MUTATION (holds_door unbounded on a statement): refused only at the seal.
    expect(() =>
      encodeDmControl("door.handover", {
        ...statement,
        holds_door: "h".repeat(DM_CONTROL_DOOR_ID_MAX + 1),
      }),
    ).toThrow(ControlTooLargeError);
    // MUTATION (both doors in one body): the hand-over the writer used to plan.
    expect(() =>
      encodeDmControl("door.handover", { ...own, intro: door(DM_CONTROL_DOOR_TOKEN_MAX) }),
    ).toThrow(ControlTooLargeError);
    expect(() =>
      encodeDmControl("door.handover", { ...own, doors: [door(DM_CONTROL_DOOR_TOKEN_MAX + 1)] }),
    ).toThrow(ControlTooLargeError);
    // MUTATION (holds_door unbounded): a statement past a door id is refused only at the seal.
    expect(() =>
      encodeDmControl("door.handover", {
        ...own,
        holds_door: "h".repeat(DM_CONTROL_DOOR_ID_MAX + 1),
      }),
    ).toThrow(ControlTooLargeError);
  });

  it("a hand-over's required proof always fits: the door form beside the largest control envelope is within the deposit's classes", () => {
    // 0x06 = kind ‖ canonical(sender, device, canonical(proof, envelope), tell); the proof's door
    // form is canonical("anchat-roster-proof-v1", "door", token). At the longest door token a
    // control names (600) and at the reader's own cap (2048), beside LARGEST_ENVELOPE (9567, a
    // handshake under the widest control), with ids at their longest: well inside 8 classes of
    // 8192, so `roster-proof-unfit` is a guard that a genuine hand-over never meets.
    const user = "u".repeat(DM_CONTROL_ACCOUNT_ID_MAX);
    const device = "d".repeat(DM_CONTROL_ID_MAX);
    const token = (n: number) => `${"T".repeat(n - 44)}.${"M".repeat(43)}`;
    expect(LARGEST_ENVELOPE).toBe(9567);
    expect(DEPOSIT_MAX_CLASSES * DEPOSIT_CLASS_BYTES).toBe(65536);
    expect(handedDoorProofFits(user, device, token(DM_CONTROL_DOOR_TOKEN_MAX))).toBe(true);
    expect(handedDoorProofFits(user, device, token(2048))).toBe(true);
    const worst = new Uint8Array(LARGEST_ENVELOPE);
    worst[0] = ENVELOPE_HANDSHAKE;
    const body = rosterHandshakeBody(doorProof(token(2048)), worst);
    // The body is the envelope, the proof and their framing: under 12 KiB, two classes at most.
    expect(body.length).toBeLessThan(12_000);
    expect(depositFits(user, device, body)).toBe(true);
  });
});
