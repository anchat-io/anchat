/**
 * Sending and receiving an archive message, against a real key store.
 *
 * The crypto is pinned in `archive-key.test.ts`. What is pinned HERE is the
 * decision layer: which key a send writes under, when a new one is minted, and
 * how a receiver that lacks a key says so.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in
 * `sendArchiveMessage.ts` / `receiveArchiveMessage.ts`.
 */
import nacl from "tweetnacl";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import {
  ArchiveKeyAwaitedError,
  sendArchiveMessage,
} from "@/core/use-cases/archive/sendArchiveMessage";
import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { encodeArchivePayload, parseArchivePayload } from "@/data/crypto/v2/archiveEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const CONV = "group-1";
const HEAD_A = new Uint8Array(32).fill(1);
const HEAD_B = new Uint8Array(32).fill(2);
const signer = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const text = (s: string) => new TextEncoder().encode(s);
const read = (b: Uint8Array) => new TextDecoder().decode(b);

let db: TestDb;
let keys: ArchiveKeyRepository;
let counter: number;

beforeEach(() => {
  db = makeTestDb();
  keys = new ArchiveKeyRepository(db);
  counter = 0;
});
afterEach(() => db.close());

/** Deterministic "randomness", so a test can predict the key it produced. */
const freshBytes = (length: number) => {
  counter += 1;
  return new Uint8Array(length).fill(counter);
};

// The seal is identity here: what it wraps is exercised by secretStore's own
// tests, and a fake keeps this file about the decision layer.
const sealKey = (key: Uint8Array) => toBase64(key);
const openSealedKey = (sealed: string) => Uint8Array.from(Buffer.from(sealed, "base64"));

// Only the head may write here: every move between HEAD_A and HEAD_B in this
// file stands for one that closed the era — a removal. Keeping a key across a
// JOIN is archive-key-eras.test.ts.
function send(head: Uint8Array, body = "hello", keyExists = false) {
  return sendArchiveMessage(
    {
      conversationId: CONV,
      plaintext: text(body),
      groupStateHash: head,
      writableEras: [toBase64(head)],
      nowIso: "2026-09-23T10:00:00.000Z",
    },
    {
      keys,
      // Whether the conversation's key exists somewhere, held here or not.
      keyExists: async () => keyExists,
      selfUserId: "alice",
      selfDeviceId: "alice-phone",
      signingSecretKey: signer.secretKey,
      openSealedKey,
      sealKey,
      freshBytes,
    },
  );
}

const receiveDeps = (signerKey: Uint8Array | null = signer.publicKey) => ({
  keys,
  openSealedKey,
  signerPublicKey: async () => signerKey,
});

describe("which key a send writes under", () => {
  it("mints on the first message and says so", async () => {
    const sent = await send(HEAD_A);
    expect(sent.mintReason).toBe("no-existing-key");
    await sent.commit(db.tx() as never);

    const stored = await keys.listForConversation(CONV);
    expect(stored).toHaveLength(1);
    expect(stored[0].key_id).toBe(toBase64(sent.key.keyId));
  });

  it("reuses the bound key while the membership has not moved", async () => {
    const first = await send(HEAD_A);
    await first.commit(db.tx() as never);

    const second = await send(HEAD_A);
    expect(second.mintReason).toBeNull();
    expect(toBase64(second.key.keyId)).toBe(toBase64(first.key.keyId));
    await second.commit(db.tx() as never);

    // Reusing must not multiply rows: one key, however many messages.
    expect(await keys.listForConversation(CONV)).toHaveLength(1);
  });

  it("mints a new key when the membership lost someone", async () => {
    // The one thing rotation buys in a public group: a member removed after
    // this point cannot read what is written from here on. Everything BEFORE
    // stays readable to them, permanently and by design.
    const first = await send(HEAD_A);
    await first.commit(db.tx() as never);

    const after = await send(HEAD_B);
    expect(after.mintReason).toBe("group-state-changed");
    expect(toBase64(after.key.keyId)).not.toBe(toBase64(first.key.keyId));
    await after.commit(db.tx() as never);

    // AND THE OLD KEY IS STILL HERE. This is the line that separates an archive
    // from a sender key: rotating away from a key must never discard it, or the
    // history written under it becomes unreadable to everyone, including the
    // members who were there.
    const stored = await keys.listForConversation(CONV);
    expect(stored).toHaveLength(2);
  });

  it("mints again when the bound key is missing from the store", async () => {
    // A binding pointing at a row that is not there is not a usable binding.
    // Minting is always correct; sending under a key we cannot produce is not
    // possible at all.
    const first = await send(HEAD_A);
    await first.commit(db.tx() as never);
    db.raw.exec("DELETE FROM archive_keys");

    const again = await send(HEAD_A);
    expect(again.mintReason).toBe("group-state-changed");
  });

  it("adopts a key it already holds for the current head instead of minting", async () => {
    // THE LINE THAT REMOVES THE FAILING PATH FROM THE COMMON CASE.
    //
    // A member who has just joined holds the group's key — they were handed it
    // to read with — but has no binding of its own. Minting would produce a
    // SECOND key for the very same membership state, which every other member
    // would then have to be handed: the one path here that seals per device,
    // entered on the first message a new member sends, and the one that failed
    // on a device. Writing with the key already held means no new key exists,
    // so there is nothing to deliver and nothing to fail.
    const handed = new Uint8Array(32).fill(42);
    const handedId = toBase64(archiveKeyId(handed));
    await keys.save(
      {
        conversation_id: CONV,
        key_id: handedId,
        sealed_key: sealKey(handed),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: toBase64(HEAD_A),
      },
      db.tx() as never,
    );

    const sent = await send(HEAD_A);
    expect(sent.mintReason).toBe("adopted");
    expect(toBase64(sent.key.keyId)).toBe(handedId);
    await sent.commit(db.tx() as never);
    // Adoption stores no new key: there was nothing new to store.
    expect(await keys.listForConversation(CONV)).toHaveLength(1);
  });

  it("refuses to adopt a key from before the membership moved", async () => {
    // THE GATE. A key from before a removal still opens its own messages and
    // must never write new ones — the member who was removed holds it,
    // permanently, by the archive's own design. Adopting it would spend the one
    // thing rotation buys in a public group.
    const old = new Uint8Array(32).fill(43);
    await keys.save(
      {
        conversation_id: CONV,
        key_id: toBase64(archiveKeyId(old)),
        sealed_key: sealKey(old),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: toBase64(HEAD_A),
      },
      db.tx() as never,
    );

    const sent = await send(HEAD_B);
    expect(sent.mintReason).toBe("no-existing-key");
    expect(toBase64(sent.key.keyId)).not.toBe(toBase64(archiveKeyId(old)));
  });

  it("refuses to adopt a key whose era it does not know", async () => {
    // Readable, never adoptable. Safe in the direction that costs a mint rather
    // than the one that costs the rotation.
    const unknownEra = new Uint8Array(32).fill(44);
    await keys.save(
      {
        conversation_id: CONV,
        key_id: toBase64(archiveKeyId(unknownEra)),
        sealed_key: sealKey(unknownEra),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: null,
      },
      db.tx() as never,
    );

    const sent = await send(HEAD_A);
    expect(sent.mintReason).toBe("no-existing-key");
  });

  it("writes nothing until the caller commits", async () => {
    await send(HEAD_A);
    expect(await keys.listForConversation(CONV)).toHaveLength(0);
  });
});

describe("a member holding no key does not make one", () => {
  // Seen on a phone: a member admitted minutes before sent its first message
  // under a key it minted itself, because the group's had not reached it. Only
  // it held that key, and the group could open nothing of the message while it
  // was offline.
  it("waits, naming the conversation, when no key is held and one exists", async () => {
    await expect(send(HEAD_A, "first message", true)).rejects.toBeInstanceOf(
      ArchiveKeyAwaitedError,
    );
    // Nothing was made or stored: the wait leaves no second key behind.
    expect(await keys.listForConversation(CONV)).toHaveLength(0);
    expect(await keys.findBinding(CONV)).toBeNull();
    expect(counter).toBe(0);
  });

  it("writes with the group's key once it has landed, and mints nothing", async () => {
    await expect(send(HEAD_A, "first message", true)).rejects.toBeInstanceOf(
      ArchiveKeyAwaitedError,
    );
    const handed = new Uint8Array(32).fill(45);
    const handedId = toBase64(archiveKeyId(handed));
    await keys.save(
      {
        conversation_id: CONV,
        key_id: handedId,
        sealed_key: sealKey(handed),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: toBase64(HEAD_A),
      },
      db.tx() as never,
    );

    const sent = await send(HEAD_A, "first message", true);
    expect(sent.mintReason).toBe("adopted");
    expect(toBase64(sent.key.keyId)).toBe(handedId);
    expect(counter).toBe(1); // the nonce only: no key material was drawn
  });

  it("still mints after a removal when it holds keys, all of an era that can no longer write", async () => {
    // Somebody has to mint the next era's key, and any current member may: a
    // key from before the removal is held, so this is rotation, not waiting.
    const old = new Uint8Array(32).fill(46);
    await keys.save(
      {
        conversation_id: CONV,
        key_id: toBase64(archiveKeyId(old)),
        sealed_key: sealKey(old),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: toBase64(HEAD_A),
      },
      db.tx() as never,
    );
    const sent = await send(HEAD_B, "after the removal", true);
    expect(sent.mintReason).toBe("no-existing-key");
  });

  it("mints when no key exists anywhere yet (a room's first message)", async () => {
    const sent = await send(HEAD_A, "first in the room", false);
    expect(sent.mintReason).toBe("no-existing-key");
  });
});

describe("opening one", () => {
  it("round-trips through the wire format", async () => {
    const sent = await send(HEAD_A, "the archive holds");
    await sent.commit(db.tx() as never);

    const opened = await receiveArchiveMessage(
      {
        conversationId: CONV,
        payload: encodeArchivePayload(sent.message),
        rowSenderUserId: "alice",
      },
      receiveDeps(),
    );
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(read(opened.plaintext)).toBe("the archive holds");
      expect(opened.senderUserId).toBe("alice");
      expect(opened.senderDeviceId).toBe("alice-phone");
    }
  });

  it("names the key it is missing rather than failing", async () => {
    // THE ORDINARY STATE for a member reading history they have not opened
    // before. It is a question with an answer, not a failure, and the answer
    // needs exactly this id.
    const sent = await send(HEAD_A);
    // deliberately not committed: the key is not in the store
    const opened = await receiveArchiveMessage(
      {
        conversationId: CONV,
        payload: encodeArchivePayload(sent.message),
        rowSenderUserId: "alice",
      },
      receiveDeps(),
    );
    expect(opened.ok).toBe(false);
    if (!opened.ok && opened.reason === "awaiting-key") {
      expect(toBase64(opened.keyId)).toBe(toBase64(sent.key.keyId));
    } else {
      throw new Error(`expected awaiting-key, got ${JSON.stringify(opened)}`);
    }
  });

  it("tells a missing signer apart from a missing key", async () => {
    // Different gaps, different remedies: one is fixed by fetching a key, the
    // other by refreshing a roster. Reported alike, the app would ask for a key
    // it already holds, forever.
    const sent = await send(HEAD_A);
    await sent.commit(db.tx() as never);

    const opened = await receiveArchiveMessage(
      {
        conversationId: CONV,
        payload: encodeArchivePayload(sent.message),
        rowSenderUserId: "alice",
      },
      receiveDeps(null),
    );
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe("unknown-signer");
  });

  it("refuses a message signed by another device", async () => {
    const sent = await send(HEAD_A);
    await sent.commit(db.tx() as never);
    const impostor = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));

    const opened = await receiveArchiveMessage(
      {
        conversationId: CONV,
        payload: encodeArchivePayload(sent.message),
        rowSenderUserId: "alice",
      },
      receiveDeps(impostor.publicKey),
    );
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe("refused");
  });

  it("refuses a row filed under another account before asking for any key or signer", async () => {
    const sent = await send(HEAD_A);
    await sent.commit(db.tx() as never);
    const asked: string[] = [];
    const deps = receiveDeps();
    // MUTATION: compared after the signer lookup — `unknown-signer`, and the stranger's roster
    //   is asked for on every pass.
    const opened = await receiveArchiveMessage(
      {
        conversationId: CONV,
        payload: encodeArchivePayload(sent.message),
        rowSenderUserId: "mallory",
      },
      {
        ...deps,
        keys: { find: async (c: string, k: string) => (asked.push("key"), deps.keys.find(c, k)) },
        signerPublicKey: async () => (asked.push("signer"), null),
      },
    );
    expect(opened).toEqual({ ok: false, reason: "sender-mismatch", signedUserId: "alice" });
    expect(asked).toEqual([]);
  });

  it("still opens a message written under a key that has since been rotated away", async () => {
    // The promise of the archive, stated as a test: history does not close
    // behind a rotation.
    const first = await send(HEAD_A, "before the change");
    await first.commit(db.tx() as never);
    const payload = encodeArchivePayload(first.message);

    const after = await send(HEAD_B, "after the change");
    await after.commit(db.tx() as never);

    const opened = await receiveArchiveMessage(
      { conversationId: CONV, payload, rowSenderUserId: "alice" },
      receiveDeps(),
    );
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(read(opened.plaintext)).toBe("before the change");
  });
});

describe("finding out what is missing, in one question", () => {
  it("reports only the ids this device lacks", async () => {
    const first = await send(HEAD_A);
    await first.commit(db.tx() as never);
    const absent = toBase64(new Uint8Array(32).fill(99));

    const missing = await keys.missingKeyIds(CONV, [toBase64(first.key.keyId), absent]);
    expect(missing).toEqual([absent]);
  });

  it("asks nothing when there is nothing to ask", async () => {
    expect(await keys.missingKeyIds(CONV, [])).toEqual([]);
  });
});

describe("the wire carries what the receiver needs", () => {
  it("names the sending device, so the signature can be checked", async () => {
    const sent = await send(HEAD_A);
    const parsed = parseArchivePayload(encodeArchivePayload(sent.message));
    if (!parsed.ok) throw new Error(parsed.detail);
    expect(parsed.message.context.senderDeviceId).toBe("alice-phone");
  });
});
