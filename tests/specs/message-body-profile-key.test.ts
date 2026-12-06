/**
 * A group message carries its sender's card key inside the sealed body
 * (`MessageBody.profileKey`), read by the one body decoder — and a direct
 * message never does: its writer refuses to seal one and its reader refuses one
 * that arrives.
 */
import {
  MessageBodyError,
  decodeMessageBody,
  encodeMessageBody,
  type MessageBody,
} from "@/data/crypto/v2/messageBody";
import { encodeBoundBody, type BoundFields } from "@/data/crypto/v2/boundPlaintext";
import {
  CURRENT_SUITE,
  requireKnownSuite,
  requireSessionSuite,
} from "@/data/crypto/v2/cipherSuite";
import { DmEventError, encodeDmMessage, readDmEvent } from "@/data/crypto/v2/dmEvent";
import {
  encodeGroupDeleted,
  encodeGroupMessage,
  encodeGroupPinSet,
  encodeGroupReactionSet,
  encodeGroupReceipt,
  readGroupContent,
} from "@/data/crypto/v2/groupEvent";
import { PROFILE_EPOCH_MAX } from "@/data/crypto/v2/profileKeys";
import { toBase64 } from "@/data/crypto/utils/encoding";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const KEY_TEXT = toBase64(KEY);
const P = 1_793_181_600_000 * 1024 + 7;
const A = "11111111-1111-4111-8111-111111111111";
const CONV = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "0123456789abcdef0123456789abcdef";
const meta = { contentType: "TEXT", replyToMessageId: null, metadata: null };

const fields = (over: Partial<BoundFields> = {}): BoundFields => ({
  suite: CURRENT_SUITE.id,
  senderUserId: A,
  conversationId: CONV,
  messageId: "m-1",
  versionId: "fedcba9876543210fedcba9876543210",
  purpose: "message",
  sentAtMs: 1_793_181_600_000,
  addressed: [],
  rosterVersions: [],
  ...over,
});

/** A body as the wire writes it, with the profile key field as given. */
const wireWith = (profileKey: unknown) => JSON.stringify({ text: "hi", profile_key: profileKey });

describe("the body's card key, written and read", () => {
  it("round-trips the epoch and the 32 bytes, as { epoch, key: base64 } on the wire", () => {
    const body: MessageBody = { text: "hi", profileKey: { epoch: 7, key: KEY } };
    const wire = encodeMessageBody(body);
    expect(JSON.parse(wire)).toEqual({ text: "hi", profile_key: { epoch: 7, key: KEY_TEXT } });
    // MUTATION: the decoder drops the field — every reader stores nothing.
    const read = decodeMessageBody(wire);
    expect(read.profileKey?.epoch).toBe(7);
    expect(Array.from(read.profileKey!.key)).toEqual(Array.from(KEY));
    expect(read.profileKey!.key).toBeInstanceOf(Uint8Array);
  });

  it("reads the largest epoch there is, and a body without the field as before", () => {
    const top = decodeMessageBody(wireWith({ epoch: PROFILE_EPOCH_MAX, key: KEY_TEXT }));
    expect(top.profileKey?.epoch).toBe(PROFILE_EPOCH_MAX);
    const plain = decodeMessageBody(JSON.stringify({ text: "hi" }));
    expect(plain).toEqual({ text: "hi" });
    expect("profileKey" in plain).toBe(false);
  });

  it.each([
    ["not an object: a string", KEY_TEXT, /profile key that is not one/],
    ["not an object: null", null, /profile key that is not one/],
    ["not an object: a list", [7, KEY_TEXT], /profile key that is not one/],
    ["no key", { epoch: 7 }, /profile key that is not one/],
    ["no epoch", { key: KEY_TEXT }, /profile key that is not one/],
    // MUTATION: the exact inner key set relaxed — a tier beside the key is read past.
    ["an unknown inner field", { epoch: 7, key: KEY_TEXT, tier: 1 }, /profile key that is not one/],
    [
      "an unknown inner field in place of one",
      { epoch: 7, tier: 1 },
      /profile key that is not one/,
    ],
    // MUTATION: the epoch unchecked — a key of epoch 0 is stored below every real one.
    ["epoch 0", { epoch: 0, key: KEY_TEXT }, /epoch that is not one/],
    ["a negative epoch", { epoch: -1, key: KEY_TEXT }, /epoch that is not one/],
    ["a fractional epoch", { epoch: 1.5, key: KEY_TEXT }, /epoch that is not one/],
    ["an epoch past a u32", { epoch: PROFILE_EPOCH_MAX + 1, key: KEY_TEXT }, /epoch that is not/],
    ["an epoch that is text", { epoch: "7", key: KEY_TEXT }, /epoch that is not one/],
    // MUTATION: the length unchecked — a short or a long "key" is stored as a card key.
    ["a key of 31 bytes", { epoch: 7, key: toBase64(KEY.slice(0, 31)) }, /not a key of 32 bytes/],
    [
      "a key of 33 bytes",
      { epoch: 7, key: toBase64(new Uint8Array(33).fill(1)) },
      /not a key of 32 bytes/,
    ],
    ["an empty key", { epoch: 7, key: "" }, /not a key of 32 bytes/],
    ["a key that is not text", { epoch: 7, key: 5 }, /key that is not text/],
    // MUTATION: the spelling unchecked — one key is written two ways.
    ["a key with its padding cut", { epoch: 7, key: KEY_TEXT.replace(/=+$/, "") }, /not base64/],
    ["a key with a character base64 skips", { epoch: 7, key: `${KEY_TEXT} ` }, /not base64/],
    ["a key that is no base64 at all", { epoch: 7, key: "!".repeat(44) }, /not base64/],
  ])("refuses, by name, %s", (_what, profileKey, message) => {
    expect(() => decodeMessageBody(wireWith(profileKey))).toThrow(MessageBodyError);
    expect(() => decodeMessageBody(wireWith(profileKey))).toThrow(message);
  });

  it("refuses to WRITE a key it would not read", () => {
    const write = (profileKey: unknown) => () =>
      encodeMessageBody({ text: "hi", profileKey: profileKey as MessageBody["profileKey"] });
    expect(write({ epoch: 0, key: KEY })).toThrow(/epoch that is not one/);
    expect(write({ epoch: 1.5, key: KEY })).toThrow(/epoch that is not one/);
    expect(write({ epoch: 7, key: KEY.slice(0, 16) })).toThrow(/not a key of 32 bytes/);
    expect(write({ epoch: 7, key: KEY_TEXT })).toThrow(/not a key of 32 bytes/);
  });
});

describe("a group message carries it; nothing else of a group does", () => {
  it("a group message and a group edit read back with the key their author sealed", () => {
    for (const purpose of ["message", "edit"] as const) {
      const sealed = encodeGroupMessage(fields({ purpose }), {
        text: "hi",
        position: P,
        meta,
        profileKey: { epoch: 3, key: KEY },
      });
      const read = readGroupContent(sealed);
      if (read.type !== "group.message.new" && read.type !== "group.message.edited") {
        throw new Error("unreachable");
      }
      expect(read.bound.body.profileKey?.epoch).toBe(3);
      expect(Array.from(read.bound.body.profileKey!.key)).toEqual(Array.from(KEY));
    }
  });

  it("a delete, a reaction, a pin and a receipt have no place for one: a member who only reads hands over nothing", () => {
    // What each of the four says, read back whole: no key, and no field one could ride in.
    const others = [
      encodeGroupDeleted({
        eventId: EVENT_ID,
        conversationId: CONV,
        messageIds: ["m-1"],
        deletedAt: "2026-11-02T12:00:00.000Z",
        position: P,
      }),
      encodeGroupReactionSet({
        eventId: EVENT_ID,
        conversationId: CONV,
        messageId: "m-1",
        emoji: "+",
        setAt: P,
      }),
      encodeGroupPinSet({
        eventId: EVENT_ID,
        conversationId: CONV,
        messageId: "m-1",
        pinned: true,
        setAt: P,
      }),
      encodeGroupReceipt({ eventId: EVENT_ID, conversationId: CONV, readThrough: P }),
    ];
    for (const sealed of others) {
      const read = readGroupContent(sealed);
      if ("bound" in read) throw new Error("unreachable");
      // MUTATION: a key added to a receipt or a reaction — reading a message tells
      // every author who read it AND hands them the reader's key.
      const said = JSON.stringify(read.event, (_k, v: unknown) =>
        v instanceof Uint8Array ? `bytes:${v.length}` : v,
      );
      expect(said).not.toMatch(/profile|card|epoch|bytes:32/i);
    }
  });
});

describe("a direct message never carries it", () => {
  it("the DM writer refuses to seal a body that has one, as a message and as an edit", () => {
    const body: MessageBody = { text: "hi", position: P, meta, profileKey: { epoch: 3, key: KEY } };
    // MUTATION: sealed anyway — a DM hands its peer a key outside the grant's rules.
    expect(() => encodeDmMessage(fields(), body)).toThrow(DmEventError);
    expect(() => encodeDmMessage(fields(), body)).toThrow(/carries no profile key/);
    expect(() => encodeDmMessage(fields({ purpose: "edit" }), body)).toThrow(
      /carries no profile key/,
    );
    // The same body without it is sealed.
    expect(() => encodeDmMessage(fields(), { text: "hi", position: P, meta })).not.toThrow();
  });

  it.each([
    ["a message", "message.new", "message"],
    ["an edit", "message.edited", "edit"],
    ["a resend", "retry.resend", "resend-message"],
  ] as const)(
    "the DM reader refuses %s whose body carries one, by name",
    (_what, type, purpose) => {
      // Sealed by a peer that skips the writer's refusal: the bound encoder itself.
      const planted = encodeBoundBody(
        fields({ purpose }),
        { text: "hi", position: P, meta, profileKey: { epoch: 9, key: KEY } },
        requireSessionSuite,
      );
      // MUTATION: let through — a DM becomes a carrier of keys nobody judges.
      expect(() => readDmEvent(planted, CURRENT_SUITE.id)).toThrow(DmEventError);
      expect(() => readDmEvent(planted, CURRENT_SUITE.id)).toThrow(
        `${type} carries a profile key [DM_EVENT_MALFORMED]`,
      );
      // The same event without the key is read.
      const clean = encodeBoundBody(
        fields({ purpose }),
        { text: "hi", position: P, meta },
        requireSessionSuite,
      );
      expect(readDmEvent(clean, CURRENT_SUITE.id).type).toBe(type);
    },
  );

  it("the shared decoder is not where a DM is refused: a group body with the key still reads", () => {
    const sealed = encodeBoundBody(
      fields(),
      { text: "hi", position: P, meta, profileKey: { epoch: 9, key: KEY } },
      requireKnownSuite,
    );
    expect(readGroupContent(sealed).type).toBe("group.message.new");
  });
});
