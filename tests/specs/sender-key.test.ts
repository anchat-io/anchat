/**
 * Sender keys.
 *
 * A group message is encrypted once and read by everyone, so the tests that
 * matter are not "does it round-trip" — it does, trivially — but the two
 * attacks below, both of which a naive implementation passes every
 * ordinary test while remaining wide open to:
 *
 *   - CROSS-GROUP REPLAY: the same ciphertext, verbatim, accepted in another
 *     group that shares the sender's key state.
 *   - IN-GROUP IMPERSONATION: a member re-labelling a message as another
 *     member's, which no amount of AEAD can prevent because in a group the
 *     AEAD key is held by everyone.
 */
import nacl from "tweetnacl";
import { SKIP_TTL_MS } from "@/data/crypto/v2/skippedKeys";

import {
  decryptGroupMessage,
  encryptGroupMessage,
  mintSenderKey,
  senderContextBytes,
  senderKeyPublicHalf,
  type OwnSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

/** When a skipped key is kept; decrypt bounds kept keys by age. */
const NOW_MS = 1_758_700_000_000;

const GROUP = "group-1";
const OTHER_GROUP = "group-2";
const ALICE = "alice";
const ALICE_DEVICE = "ios-alice";
const BOB = "bob";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The group state every test below sends under, unless it says otherwise. */
const STATE = new Uint8Array(32).fill(0x5a);
const STATE_AFTER_CHANGE = new Uint8Array(32).fill(0x5b);

function ownKey(overrides: Partial<OwnSenderKey> = {}): OwnSenderKey {
  return {
    groupId: GROUP,
    senderUserId: ALICE,
    senderDeviceId: ALICE_DEVICE,
    epoch: 1,
    chainKey: new Uint8Array(32).fill(7),
    signingSeed: new Uint8Array(32).fill(9),
    messageNumber: 0,
    groupStateHash: STATE,
    mintedAtMs: NOW_MS,
    ...overrides,
  };
}

/** What a distribution gives a recipient, from the sender's own state. */
function peerKey(own: OwnSenderKey): PeerSenderKey {
  const pub = senderKeyPublicHalf(own);
  return {
    groupId: own.groupId,
    senderUserId: own.senderUserId,
    senderDeviceId: own.senderDeviceId,
    epoch: pub.epoch,
    chainKey: pub.chainKey,
    signingPublicKey: pub.signingPublicKey,
    messageNumber: pub.messageNumber,
    skipped: [],
  };
}

describe("a group message", () => {
  it("is read by a member holding the distributed key", () => {
    const own = ownKey();
    const peer = peerKey(own);

    const sent = encryptGroupMessage(own, enc.encode("hello everyone"), STATE);
    const read = decryptGroupMessage(peer, sent.message, NOW_MS);

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(dec.decode(read.plaintext)).toBe("hello everyone");
  });

  it("keeps reading as the chain advances", () => {
    let own = ownKey();
    let peer = peerKey(own);

    for (const text of ["one", "two", "three"]) {
      const sent = encryptGroupMessage(own, enc.encode(text), STATE);
      own = sent.state;
      const read = decryptGroupMessage(peer, sent.message, NOW_MS);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      peer = read.state;
      expect(dec.decode(read.plaintext)).toBe(text);
    }
  });

  it("reads one that arrives after the chain moved past its neighbours", () => {
    let own = ownKey();
    const peer = peerKey(own);

    const first = encryptGroupMessage(own, enc.encode("first"), STATE);
    own = first.state;
    const third = encryptGroupMessage(own, enc.encode("second"), STATE).state;
    const sent = encryptGroupMessage(third, enc.encode("third"), STATE);

    // The receiver walks forward to the number it was handed.
    const read = decryptGroupMessage(peer, sent.message, NOW_MS);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(dec.decode(read.plaintext)).toBe("third");
    expect(read.state.messageNumber).toBe(3);
  });
});

describe("what a group message must refuse", () => {
  it("cannot be replayed into another group", () => {
    const own = ownKey();
    const sent = encryptGroupMessage(own, enc.encode("for group one"), STATE);

    // The SAME sender state, distributed into a second group — the situation
    // a signature over the body alone would accept.
    const elsewhere = peerKey(ownKey({ groupId: OTHER_GROUP }));
    const forged = {
      ...sent.message,
      context: { ...sent.message.context, groupId: OTHER_GROUP },
    };

    expect(decryptGroupMessage(elsewhere, forged, NOW_MS)).toMatchObject({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("cannot be re-labelled as another member's", () => {
    const own = ownKey();
    const sent = encryptGroupMessage(own, enc.encode("alice wrote this"), STATE);

    // Bob claims Alice's ciphertext. He holds the chain — every member does —
    // so only the signature stands between him and impersonation.
    const asBob = peerKey(ownKey({ senderUserId: BOB }));
    const forged = {
      ...sent.message,
      context: { ...sent.message.context, senderUserId: BOB },
    };

    expect(decryptGroupMessage(asBob, forged, NOW_MS)).toMatchObject({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("refuses a signature from a key the distribution did not name", () => {
    const own = ownKey();
    const sent = encryptGroupMessage(own, enc.encode("signed by someone else"), STATE);

    const impostor = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0xaa));
    const peer = { ...peerKey(own), signingPublicKey: impostor.publicKey };

    expect(decryptGroupMessage(peer, sent.message, NOW_MS)).toMatchObject({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("refuses ciphertext from a retired epoch", () => {
    const own = ownKey({ epoch: 1 });
    const sent = encryptGroupMessage(own, enc.encode("before the rotation"), STATE);

    // Rotation moved this device to epoch 2; the old key is not used again.
    const rotated = { ...peerKey(own), epoch: 2 };

    expect(decryptGroupMessage(rotated, sent.message, NOW_MS)).toMatchObject({
      ok: false,
      reason: "stale-epoch",
    });
  });

  it("refuses a chain that belongs to a different sender", () => {
    const own = ownKey();
    const sent = encryptGroupMessage(own, enc.encode("not yours"), STATE);
    const other = peerKey(ownKey({ senderDeviceId: "android-someone" }));

    expect(decryptGroupMessage(other, sent.message, NOW_MS)).toMatchObject({
      ok: false,
      reason: "wrong-chain",
    });
  });

  it("does not decrypt the same message twice", () => {
    const own = ownKey();
    const peer = peerKey(own);
    const sent = encryptGroupMessage(own, enc.encode("once"), STATE);

    const first = decryptGroupMessage(peer, sent.message, NOW_MS);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(decryptGroupMessage(first.state, sent.message, NOW_MS)).toMatchObject({
      ok: false,
      reason: "replayed",
    });
  });

  it("leaves the chain where it was when the body fails to open", () => {
    const own = ownKey();
    const peer = peerKey(own);
    const sent = encryptGroupMessage(own, enc.encode("tampered"), STATE);

    // A member who knows the chain flips a byte and re-signs with its OWN key:
    // the signature check must catch it before the chain moves.
    const body = Uint8Array.from(sent.message.ciphertext);
    body[0] ^= 0x01;

    const result = decryptGroupMessage(peer, { ...sent.message, ciphertext: body }, NOW_MS);
    expect(result).toMatchObject({ ok: false, reason: "bad-signature" });
    // And the honest message still reads afterwards.
    expect(decryptGroupMessage(peer, sent.message, NOW_MS).ok).toBe(true);
  });
});

describe("rotation, the synchronous half", () => {
  it("refuses to send once the group state has moved", () => {
    const own = ownKey();
    // The membership changed. Until this device mints a new key, sending in
    // this group is blocked — the removed member still holds the old one, and
    // "we will rotate in the background" is exactly the hours-long window the
    // spec calls a PCS gap.
    expect(() =>
      encryptGroupMessage(own, enc.encode("after a removal"), STATE_AFTER_CHANGE),
    ).toThrow(/stop-using-old-key is synchronous/);
  });

  it("sends again once a key is minted for the new state", () => {
    const rotated = mintSenderKey({
      groupId: GROUP,
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      epoch: 2,
      groupStateHash: STATE_AFTER_CHANGE,
      chainKey: new Uint8Array(32).fill(0x11),
      signingSeed: new Uint8Array(32).fill(0x22),
      mintedAtMs: NOW_MS,
    });

    const sent = encryptGroupMessage(rotated, enc.encode("after rotating"), STATE_AFTER_CHANGE);
    const read = decryptGroupMessage(peerKey(rotated), sent.message, NOW_MS);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(dec.decode(read.plaintext)).toBe("after rotating");
  });

  it("starts the new epoch's counter at zero", () => {
    // Carrying the old counter over would bind the first message to a number
    // the recipient's fresh chain never reaches.
    const rotated = mintSenderKey({
      groupId: GROUP,
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      epoch: 9,
      groupStateHash: STATE,
      chainKey: new Uint8Array(32).fill(3),
      signingSeed: new Uint8Array(32).fill(4),
      mintedAtMs: NOW_MS,
    });
    expect(rotated.messageNumber).toBe(0);
  });

  it("makes the old epoch's ciphertext unreadable to a rotated member", () => {
    const before = ownKey({ epoch: 1 });
    const sent = encryptGroupMessage(before, enc.encode("pre-rotation"), STATE);
    expect(
      decryptGroupMessage({ ...peerKey(before), epoch: 2 }, sent.message, NOW_MS),
    ).toMatchObject({
      ok: false,
      reason: "stale-epoch",
    });
  });
});

describe("the bound context", () => {
  it("cannot be produced by two different contexts", () => {
    // Without length framing these two are the same byte string, and a binding
    // two contexts can produce is not a binding.
    const a = senderContextBytes({
      suite: CURRENT_SUITE.id,
      groupId: "ab",
      epoch: 1,
      senderUserId: "c",
      senderDeviceId: "d",
      messageNumber: 0,
    });
    const b = senderContextBytes({
      suite: CURRENT_SUITE.id,
      groupId: "a",
      epoch: 1,
      senderUserId: "bc",
      senderDeviceId: "d",
      messageNumber: 0,
    });
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});

describe("messages out of order", () => {
  /** Three messages from one sender, in the order they were written. */
  function three() {
    let own = ownKey();
    const sent = [];
    for (const text of ["one", "two", "three"]) {
      const s = encryptGroupMessage(own, enc.encode(text), STATE);
      sent.push(s.message);
      own = s.state;
    }
    return { peer: peerKey(ownKey()), sent };
  }

  it("opens an earlier message after a later one", () => {
    const { peer, sent } = three();
    const third = decryptGroupMessage(peer, sent[2], NOW_MS);
    expect(third.ok).toBe(true);
    if (!third.ok) return;

    // Once, the walk to message 2 threw away 0 and 1, and they were
    // refused as replays forever.
    const first = decryptGroupMessage(third.state, sent[0], NOW_MS);
    expect(first.ok && dec.decode(first.plaintext)).toBe("one");
  });

  it("uses a kept key once — a replay of it is refused", () => {
    const { peer, sent } = three();
    const third = decryptGroupMessage(peer, sent[2], NOW_MS);
    if (!third.ok) throw new Error("third did not open");
    const first = decryptGroupMessage(third.state, sent[0], NOW_MS);
    if (!first.ok) throw new Error("first did not open");

    expect(decryptGroupMessage(first.state, sent[0], NOW_MS)).toMatchObject({
      ok: false,
      reason: "replayed",
    });
  });

  it("does not keep a key past its age bound", () => {
    const { peer, sent } = three();
    const third = decryptGroupMessage(peer, sent[2], NOW_MS);
    if (!third.ok) throw new Error("third did not open");

    // Kept within the bound: the body can still exist (30 days)…
    const withinBound = NOW_MS + SKIP_TTL_MS - 60_000;
    expect(decryptGroupMessage(third.state, sent[0], withinBound)).toMatchObject({ ok: true });
    // …and gone past it.
    const pastBound = NOW_MS + SKIP_TTL_MS + 60_000;
    expect(decryptGroupMessage(third.state, sent[0], pastBound)).toMatchObject({
      ok: false,
      reason: "replayed",
    });
  });

  it("refuses a message number further ahead than one decrypt may walk, deriving nothing", () => {
    const own = ownKey({ messageNumber: 30_000 });
    const sent = encryptGroupMessage(own, enc.encode("far"), STATE);
    // The reader holds the chain from 0: a 30,000-step walk is refused before
    // the first derivation, so a member cannot stall other members' phones.
    expect(decryptGroupMessage(peerKey(ownKey()), sent.message, NOW_MS)).toMatchObject({
      ok: false,
      reason: "too-far",
    });
  });
});
