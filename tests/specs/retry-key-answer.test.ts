/**
 * A group message's key, sent by its author to a member never handed that
 * position, opens the row only if every check holds:
 * the answer is about this row, from its author device, at its position,
 * under a group state this device verified with both accounts in it, signed by
 * the chain's signing key — a real sender key, the reader's own checks.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import nacl from "tweetnacl";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { encryptGroupMessage, mintSenderKey } from "@/data/crypto/v2/senderKey";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { encodeGroupMessageKeyAnswer } from "@/data/crypto/v2/retryAnswer";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const V1 = "a".repeat(32);
const STATE = new Uint8Array(32).fill(7);
const SENT_AT = "2026-10-21T09:00:00.000Z";

function fixture(profileKey?: { epoch: number; key: Uint8Array }) {
  const key = mintSenderKey({
    groupId: "g-1",
    senderUserId: "alice",
    senderDeviceId: "iphone-a",
    epoch: 3,
    groupStateHash: STATE,
    chainKey: new Uint8Array(32).fill(1),
    signingSeed: new Uint8Array(32).fill(2),
    mintedAtMs: 1_758_700_000_000,
  });
  const body = encodeBoundBody(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: "alice",
      conversationId: "g-1",
      messageId: "m-1",
      versionId: V1,
      purpose: "message",
      sentAtMs: Date.parse(SENT_AT),
      addressed: [],
      rosterVersions: [],
    },
    { text: "for the group", ...(profileKey ? { profileKey } : {}) },
    requireSessionSuite,
  );
  const sent = encryptGroupMessage(key, body, STATE);
  const row = {
    message_id: "m-1",
    conversation_id: "g-1",
    sender_id: "alice",
    encrypted_content: encodeGroupPayload(sent.message),
    metadata: null,
    sent_at: SENT_AT,
    server_seq: 5,
    server_timestamp: 0,
    version_id: V1,
    edited_at: null,
  };
  const answer = {
    conversationId: "g-1",
    messageId: "m-1",
    versionId: V1,
    groupStateHash: STATE,
    epoch: 3,
    senderUserId: "alice",
    senderDeviceId: "iphone-a",
    messageNumber: 0,
    messageKey: sent.messageKey,
    signingPublic: nacl.sign.keyPair.fromSeed(key.signingSeed).publicKey,
  };
  return { row, answer };
}

function adapter(opts: { heldSigning?: Uint8Array } = {}) {
  const written: unknown[] = [];
  const handed: Array<{ senderUserId: string; epoch: number }> = [];
  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        selfUserId: "me",
        senderKeys: {
          loadPeer: async () => (opts.heldSigning ? { signingPublicKey: opts.heldSigning } : null),
        },
        messages: {
          replaceContent: async (...a: unknown[]) => {
            written.push(a);
            return true;
          },
        },
        attachments: {},
        openState: { clear: async () => {} },
        direct: {
          sealForSelf: async (t: string) => `anc3:${t}`,
          sealAttachmentKey: async (h: string) => h,
        },
        deliveryAcks: { note: async () => {} },
        addressedDevices: { record: async () => {} },
        onMessageCardKey: async (senderUserId: string, key: { epoch: number }) => {
          handed.push({ senderUserId, epoch: key.epoch });
        },
      }) as never,
  );
  return { crypto, written, handed };
}

const verified = (members: string[], at = STATE) =>
  ({
    kind: "verified",
    head: at,
    hashes: [at],
    members: members.map(userId => ({ userId })),
    membersAt: [members.map(userId => ({ userId }))],
    headAuthorUserId: "alice",
  }) as never;

const tx = {
  emit: () => {},
  get: async () => ({ c: 1 }),
  getAll: async () => [],
  execute: async () => ({ rowsAffected: 0 }),
} as never;

async function landWith(
  over: {
    answer?: Record<string, unknown>;
    from?: string;
    chain?: unknown;
    heldSigning?: Uint8Array;
    /** The card key the author sealed in the message's body. */
    profileKey?: { epoch: number; key: Uint8Array };
  } = {},
) {
  const f = fixture(over.profileKey);
  const a = adapter({ heldSigning: over.heldSigning });
  const verdict = await a.crypto.landKeyAnswer({
    row: f.row as never,
    answer: encodeGroupMessageKeyAnswer({ ...f.answer, ...(over.answer ?? {}) } as never, 1),
    fromDeviceId: over.from ?? "iphone-a",
    sessionSuite: 1,
    chain: (over.chain ?? verified(["me", "alice"])) as never,
    tx,
  });
  return { verdict, written: a.written, handed: a.handed };
}

describe("a message key from its author", () => {
  it("opens the row it is about and writes it", async () => {
    const { verdict, written } = await landWith();
    expect(verdict).toEqual({ landed: true });
    expect(written).toHaveLength(1);
  });

  it("hands over the card key its author sealed in it, as the author's; a key that opens nothing hands over none", async () => {
    const profileKey = { epoch: 4, key: new Uint8Array(32).fill(9) };
    const landed = await landWith({ profileKey });
    expect(landed.verdict).toEqual({ landed: true });
    // MUTATION: not handed over on this path — a message opened by its author's
    // answer has no name on it.
    expect(landed.handed).toEqual([{ senderUserId: "alice", epoch: 4 }]);
    // Refused before anything is written: nothing of its body is used.
    const refused = await landWith({ profileKey, from: "tablet-a" });
    expect(refused.verdict).toEqual({ landed: false, why: "not-its-author" });
    expect(refused.handed).toEqual([]);
    // A body with no key hands over nothing.
    expect((await landWith()).handed).toEqual([]);
  });

  it("from any other device, for another row, or another position, opens nothing", async () => {
    // MUTATION: the envelope's device not compared — any device of the
    // account, or the server, hands keys in the author's name.
    expect((await landWith({ from: "tablet-a" })).verdict).toEqual({
      landed: false,
      why: "not-its-author",
    });
    // An answer that names another device than the one that sealed it.
    expect((await landWith({ answer: { senderDeviceId: "tablet-a" } })).verdict).toEqual({
      landed: false,
      why: "not-its-author",
    });
    expect((await landWith({ answer: { messageId: "m-2" } })).verdict).toMatchObject({
      landed: false,
    });
    expect((await landWith({ answer: { messageNumber: 1 } })).verdict).toEqual({
      landed: false,
      why: "not-its-position",
    });
  });

  it("only under a group state this device verified with both accounts in it", async () => {
    // MUTATION: the state not checked — a key for a group this device was
    // never in the membership of opens its history.
    expect(
      (await landWith({ chain: verified(["me", "alice"], new Uint8Array(32).fill(1)) })).verdict,
    ).toEqual({
      landed: false,
      why: "state-not-ours",
    });
    expect((await landWith({ chain: verified(["alice"]) })).verdict).toEqual({
      landed: false,
      why: "state-not-ours",
    });
    expect((await landWith({ chain: { kind: "empty" } })).verdict).toEqual({
      landed: false,
      why: "chain:empty",
    });
  });

  it("only with the chain's own signing key, where this device holds the chain", async () => {
    expect((await landWith({ heldSigning: new Uint8Array(32).fill(5) })).verdict).toEqual({
      landed: false,
      why: "signing-key-differs",
    });
    // A signing key of the answer's own that did not sign the message.
    expect(
      (await landWith({ answer: { signingPublic: nacl.sign.keyPair().publicKey } })).verdict,
    ).toEqual({ landed: false, why: "bad-signature" });
  });
});
