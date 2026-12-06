/**
 * What a sender's device answers with, and what decides it may: a group message's key opens only the signed ciphertext it was
 * derived for, under its author's signature; a device never sealed to is
 * entitled only when the chain says it existed and no recovery stands between.
 */
import nacl from "tweetnacl";
import { encryptGroupMessage, mintSenderKey, openWithMessageKey } from "@/data/crypto/v2/senderKey";
import {
  decodeGroupMessageKeyAnswer,
  encodeGroupMessageKeyAnswer,
  RetryAnswerError,
} from "@/data/crypto/v2/retryAnswer";
import { chainEntitles } from "@/data/crypto/v2/retryEntitlement";
import {
  BoundPlaintextError,
  boundMismatch,
  decodeBoundBody,
  encodeBoundBody,
  LABEL_MESSAGE_BODY,
  resendExpectation,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { CURRENT_SUITE, requireSessionSuite } from "@/data/crypto/v2/cipherSuite";

const enc = new TextEncoder();
const STATE = new Uint8Array(32).fill(7);

function own(seed = 1) {
  return mintSenderKey({
    groupId: "g-1",
    senderUserId: "alice",
    senderDeviceId: "iphone-a",
    epoch: 3,
    groupStateHash: STATE,
    chainKey: new Uint8Array(32).fill(seed),
    signingSeed: new Uint8Array(32).fill(seed + 1),
    mintedAtMs: 1_758_700_000_000,
  });
}

describe("a message key sent to a member never handed its position", () => {
  it("opens the ciphertext it was derived for, under its author's signature", () => {
    const key = own();
    const sent = encryptGroupMessage(key, enc.encode("hello"), STATE);
    const signing = nacl.sign.keyPair.fromSeed(key.signingSeed).publicKey;
    const opened = openWithMessageKey(sent.message, sent.messageKey, signing);
    expect(opened.ok && new TextDecoder().decode(opened.plaintext)).toBe("hello");
  });

  it("opens nothing else, and nothing under another signing key", () => {
    const key = own();
    const first = encryptGroupMessage(key, enc.encode("one"), STATE);
    const second = encryptGroupMessage(first.state, enc.encode("two"), STATE);
    const signing = nacl.sign.keyPair.fromSeed(key.signingSeed).publicKey;
    // MUTATION: no AEAD binding to the position — one key opens the next message.
    expect(openWithMessageKey(second.message, first.messageKey, signing)).toEqual({
      ok: false,
      reason: "bad-body",
    });
    // MUTATION: no signature check — a key from anyone opens anything it fits.
    expect(
      openWithMessageKey(first.message, first.messageKey, nacl.sign.keyPair().publicKey),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("travels as exactly its fields, under its own label", () => {
    const answer = {
      conversationId: "g-1",
      messageId: "m-1",
      versionId: "a".repeat(32),
      groupStateHash: STATE,
      epoch: 3,
      senderUserId: "alice",
      senderDeviceId: "iphone-a",
      messageNumber: 6,
      messageKey: new Uint8Array(32).fill(9),
      signingPublic: new Uint8Array(32).fill(8),
    };
    expect(decodeGroupMessageKeyAnswer(encodeGroupMessageKeyAnswer(answer, 1), 1)).toEqual(answer);
    // MUTATION: any labelled plaintext read as an answer — a message body
    // passed off as a key.
    expect(() => decodeGroupMessageKeyAnswer(sealLabelled(LABEL_MESSAGE_BODY, "x", 1), 1)).toThrow(
      BoundPlaintextError,
    );
    expect(() =>
      decodeGroupMessageKeyAnswer(
        encodeGroupMessageKeyAnswer({ ...answer, messageKey: new Uint8Array(31) }, 1),
        1,
      ),
    ).toThrow(RetryAnswerError);
  });
});

describe("a body sent again", () => {
  const fields = {
    suite: CURRENT_SUITE.id,
    senderUserId: "alice",
    conversationId: "dm",
    messageId: "m-1",
    versionId: "a".repeat(32),
    sentAtMs: Date.parse("2026-10-21T10:00:00.000Z"),
    addressed: ["pixel-b"],
    rosterVersions: [{ userId: "bob", version: 4 }],
  };
  const of = {
    suite: CURRENT_SUITE.id,
    senderUserId: "alice",
    conversationId: "dm",
    messageId: "m-1",
    versionId: "a".repeat(32),
    sentAt: "2026-10-21T10:00:00.000Z",
    editedAt: null,
  };
  it("is read as a resend, and a message is never read as one", () => {
    const resend = decodeBoundBody(
      encodeBoundBody(
        { ...fields, purpose: "resend-message" },
        { text: "hi" },
        requireSessionSuite,
      ),
      requireSessionSuite,
    ).fields;
    expect(boundMismatch(resend, resendExpectation(of))).toBeNull();
    const original = decodeBoundBody(
      encodeBoundBody({ ...fields, purpose: "message" }, { text: "hi" }, requireSessionSuite),
      requireSessionSuite,
    ).fields;
    // MUTATION: message purposes accepted for a resend — a replayed original
    // passes for an answer to a request.
    expect(boundMismatch(original, resendExpectation(of))).toBe("purpose");
    expect(
      boundMismatch(resend, resendExpectation({ ...of, editedAt: "2026-10-21T11:00:00.000Z" })),
    ).toBe("purpose");
  });
});

describe("a device the sender never sealed to", () => {
  const T = Date.parse("2026-10-21T10:00:00.000Z");
  const link = (
    rosterVersion: number,
    devices: string[],
    issuedAt: string,
    kind: "genesis" | "device" | "recovery" = "device",
  ) =>
    ({
      rosterVersion,
      devices: devices.map(deviceId => ({ deviceId })),
      issuedAt,
      authorization: kind === "recovery" ? { kind } : { kind, deviceId: devices[0] },
    }) as unknown as SignedRoster;
  const chain = [
    link(1, ["b1"], "2026-10-01T00:00:00.000Z", "genesis"),
    link(2, ["b1", "b2"], "2026-10-20T00:00:00.000Z"),
    link(3, ["b1", "b2", "b3"], "2026-10-22T00:00:00.000Z"),
  ];

  it("is entitled when it existed then, reached only through device approvals", () => {
    expect(chainEntitles({ links: chain, deviceId: "b2", heldVersion: 1, sentAtMs: T })).toEqual({
      ok: true,
    });
  });

  it("is not, when it was added after the message", () => {
    // MUTATION: no time check — a phone added tomorrow reads yesterday.
    expect(chainEntitles({ links: chain, deviceId: "b3", heldVersion: 1, sentAtMs: T })).toEqual({
      ok: false,
      reason: "listed-after",
    });
  });

  it("is not, when a recovery stands between what the sender held and its addition", () => {
    const recovered = [
      link(1, ["b1"], "2026-10-01T00:00:00.000Z", "genesis"),
      link(2, ["x9"], "2026-10-19T00:00:00.000Z", "recovery"),
      link(3, ["x9", "b2"], "2026-10-20T00:00:00.000Z"),
    ];
    // MUTATION: recovery links not checked — the stolen words add a phone,
    // and every message since is handed to it.
    expect(
      chainEntitles({ links: recovered, deviceId: "b2", heldVersion: 1, sentAtMs: T }),
    ).toEqual({
      ok: false,
      reason: "recovery-between",
    });
    // A recovery the sender had already seen is not between.
    expect(
      chainEntitles({ links: recovered, deviceId: "b2", heldVersion: 2, sentAtMs: T }),
    ).toEqual({
      ok: true,
    });
  });

  it("is not, when the chain never lists it", () => {
    expect(chainEntitles({ links: chain, deviceId: "zz", heldVersion: 1, sentAtMs: T })).toEqual({
      ok: false,
      reason: "not-listed",
    });
  });
});
