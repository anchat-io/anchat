/**
 * A conversation through the ratchet.
 *
 * Two sessions, talking. The tests walk the cases that break real
 * implementations rather than the happy path alone: messages that arrive out
 * of order, a direction change while one is still in flight, a replay, a
 * tampered body that must leave the receiver's state exactly as it was, and a
 * restored backup that must refuse to send rather than repeat a keystream.
 */
import nacl from "tweetnacl";

import { initialHeaderKeys, SEALED_HEADER_BYTES } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  recognisesHeader,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { MALFORMED_LAYOUTS, resealed, UNKNOWN_SUITE } from "../helpers/malformedHeader";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const enc = new TextEncoder();
const dec = new TextDecoder();

let seedCounter = 0;
function ratchetKeys(): RatchetKeyPair {
  seedCounter += 1;
  const x25519Secret = new Uint8Array(32).fill(seedCounter);
  const mlkemSeed = new Uint8Array(64).fill(seedCounter);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

const NOW = 1_700_000_000_000;

/**
 * Two sessions as PQXDH leaves them: a shared root, the responder's first
 * ratchet key known to the initiator, and the two header keys both
 * sides derive from the root.
 */
function pair() {
  const rootKey = nacl.randomBytes(32);
  const bobKeys = ratchetKeys();
  const aliceKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);

  const alice = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: aliceKeys,
    peerKeys: { x25519Public: bobKeys.x25519Public, mlkemPublic: bobKeys.mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: nacl.randomBytes(16),
  });

  const bob = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: bobKeys,
    peerKeys: null, // learned from Alice's first header
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: nacl.randomBytes(16),
  });

  return { alice, bob };
}

function say(state: RatchetSessionState, text: string) {
  return encrypt(state, enc.encode(text), ratchetKeys(), NOW);
}

function read(state: RatchetSessionState, message: { header: Uint8Array; body: Uint8Array }) {
  const result = decrypt(state, message, NOW);
  if (!result.ok) throw new Error(`decrypt failed: ${result.reason}`);
  return { state: result.state, text: dec.decode(result.plaintext), header: result.header };
}

describe("a conversation", () => {
  it("carries the first message and names the sending device", () => {
    const { alice, bob } = pair();
    const sent = say(alice, "hello");

    const got = read(bob, sent.message);
    expect(got.text).toBe("hello");
    expect(got.header.senderDeviceId).toBe("alice-device");
  });

  it("goes back and forth, turning the ratchet at each change of direction", () => {
    let { alice, bob } = pair();

    const first = say(alice, "one");
    alice = first.state;
    const heard = read(bob, first.message);
    bob = heard.state;
    expect(heard.text).toBe("one");

    const reply = say(bob, "two");
    bob = reply.state;
    const back = read(alice, reply.message);
    alice = back.state;
    expect(back.text).toBe("two");

    const third = say(alice, "three");
    alice = third.state;
    expect(read(bob, third.message).text).toBe("three");
  });

  it("shows a turn no larger than any other message of the same body", () => {
    // The first message of a chain turns (a fresh DH and KEM exchange); the
    // second and third continue it. A storage node sees header and body lengths
    // only: they must be the same for all three, or the turn is told by size.
    let { alice, bob } = pair();
    const sizes: Array<[number, number]> = [];
    for (const text of ["same body", "same body", "same body"]) {
      const sent = say(alice, text);
      alice = sent.state;
      sizes.push([sent.message.header.length, sent.message.body.length]);
      bob = read(bob, sent.message).state;
    }
    // …and Bob's reply, a turn in the other direction, with a body of that length.
    const reply = say(bob, "same body");
    sizes.push([reply.message.header.length, reply.message.body.length]);
    // MUTATION: a turn's header carrying what a continuation's does not.
    expect(new Set(sizes.map(s => s.join("/"))).size).toBe(1);
    expect(sizes[0][0]).toBe(SEALED_HEADER_BYTES);
  });

  it("reads several messages in one direction", () => {
    let { alice, bob } = pair();
    const texts = ["a", "b", "c", "d"];
    for (const text of texts) {
      const sent = say(alice, text);
      alice = sent.state;
      const got = read(bob, sent.message);
      bob = got.state;
      expect(got.text).toBe(text);
    }
  });

  it("reads a message that arrives out of order, then the one it passed", () => {
    let { alice, bob } = pair();

    const first = say(alice, "first");
    alice = first.state;
    const second = say(alice, "second");
    alice = second.state;

    // The second arrives first: the receiver skips ahead and keeps the key it
    // passed over.
    const early = read(bob, second.message);
    bob = early.state;
    expect(early.text).toBe("second");

    const late = read(bob, first.message);
    bob = late.state;
    expect(late.text).toBe("first");
  });

  it("still reads a message from the previous chain after the peer turned", () => {
    let { alice, bob } = pair();

    const hello = say(alice, "hello");
    alice = hello.state;
    bob = read(bob, hello.message).state;

    // Alice sends one more, which is delayed.
    const delayed = say(alice, "delayed");
    alice = delayed.state;

    // Bob replies — a turn — and Alice answers, turning again.
    const reply = say(bob, "reply");
    bob = reply.state;
    alice = read(alice, reply.message).state;
    const afterTurn = say(alice, "after the turn");
    alice = afterTurn.state;

    const heardTurn = read(bob, afterTurn.message);
    bob = heardTurn.state;
    expect(heardTurn.text).toBe("after the turn");

    // The delayed message from the old chain still opens.
    expect(read(bob, delayed.message).text).toBe("delayed");
  });
});

describe("what a conversation must refuse", () => {
  it("does not decrypt the same message twice", () => {
    const { alice, bob } = pair();
    const sent = say(alice, "once");

    const first = decrypt(bob, sent.message, NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const replay = decrypt(first.state, sent.message, NOW);
    expect(replay).toMatchObject({ ok: false, reason: "replayed" });
  });

  it("leaves the receiver's state untouched when the body fails to authenticate", () => {
    const { alice, bob } = pair();
    const sent = say(alice, "tampered");

    const forged = { header: sent.message.header, body: Uint8Array.from(sent.message.body) };
    forged.body[0] ^= 0x01;

    const before = JSON.stringify(bob, replacer);
    const result = decrypt(bob, forged, NOW);
    expect(result).toMatchObject({ ok: false, reason: "bad-body" });
    expect(JSON.stringify(bob, replacer)).toBe(before);

    // And the honest message still decrypts afterwards: the failed attempt
    // did not consume or move anything.
    expect(read(bob, sent.message).text).toBe("tampered");
  });

  it("does not move state on a forged turn that fails to authenticate", () => {
    let { alice, bob } = pair();
    const hello = say(alice, "hello");
    alice = hello.state;
    bob = read(bob, hello.message).state;

    // A turn announced by Alice, but with a corrupted body.
    const reply = say(bob, "reply");
    bob = reply.state;
    alice = read(alice, reply.message).state;
    const turning = say(alice, "turn");
    alice = turning.state;

    const forged = { header: turning.message.header, body: Uint8Array.from(turning.message.body) };
    forged.body[2] ^= 0xff;

    const before = JSON.stringify(bob, replacer);
    expect(decrypt(bob, forged, NOW)).toMatchObject({ ok: false, reason: "bad-body" });
    expect(JSON.stringify(bob, replacer)).toBe(before);

    // The real message still lands.
    expect(read(bob, turning.message).text).toBe("turn");
  });

  it("refuses a header claiming an enormous counter", () => {
    let { alice, bob } = pair();
    // Send far more than MAX_SKIP_JUMP by hand: the guard is in the receiver,
    // so a crafted header is what exercises it.
    const sent = say(alice, "x");
    alice = sent.state;
    bob = read(bob, sent.message).state;

    // Alice's own state, advanced past the jump bound without sending.
    const jumped: RatchetSessionState = {
      ...alice,
      send: alice.send ? { ...alice.send, messageNumber: 30_000 } : null,
    };
    const far = encrypt(jumped, enc.encode("far"), ratchetKeys(), NOW);

    expect(decrypt(bob, far.message, NOW)).toMatchObject({
      ok: false,
      reason: "skip-refused",
    });
  });

  it("does not open a message from another session", () => {
    const first = pair();
    const second = pair();
    const sent = say(first.alice, "not for you");
    expect(decrypt(second.bob, sent.message, NOW)).toMatchObject({
      ok: false,
      reason: "unknown-header",
    });
  });

  it("refuses to send from state that was rolled back", () => {
    let { alice, bob } = pair();
    for (const text of ["1", "2", "3"]) {
      const sent = say(alice, text);
      alice = sent.state;
      bob = read(bob, sent.message).state;
    }

    // A restored backup: the same session, fewer messages sent, but the
    // high-water mark is anchored outside the database.
    const restored: RatchetSessionState = { ...alice, totalSent: 1 };
    expect(() => say(restored, "from the past")).toThrow(/rolled back/);
  });
});

/** JSON.stringify helper: byte arrays compare as hex rather than as objects. */
function replacer(_key: string, value: unknown) {
  return value instanceof Uint8Array ? toHex(value) : value;
}

describe("a header that opens under the session's keys and does not parse", () => {
  /** Bob, holding the session, and a header Alice's key sealed, edited by `edit`. */
  function malformedTo(edit: (plain: Uint8Array) => Uint8Array) {
    const { alice, bob } = pair();
    const sent = say(alice, "honest");
    const header = resealed(sent.message.header, bob.nextReceiveHeaderKey, edit);
    return { bob, honest: sent.message, malformed: { header, body: sent.message.body } };
  }

  it.each(MALFORMED_LAYOUTS)("%s: refused `header-malformed`, never thrown", (_name, edit) => {
    const { bob, honest, malformed } = malformedTo(edit);
    const before = JSON.stringify(bob, replacer);
    // MUTATION: `decodeHeader` unwrapped — the parser's throw leaves `decrypt`, and a deposit
    //   carrying it stops the mailbox page at every pull.
    // MUTATION: mapped to `unknown-header` — the opener tries the next session, answers
    //   `no-session`, and the deposit waits for a session that never comes.
    expect(decrypt(bob, malformed, NOW)).toEqual({ ok: false, reason: "header-malformed" });
    expect(recognisesHeader(bob, malformed)).toBe("ours-malformed");
    expect(JSON.stringify(bob, replacer)).toBe(before);
    // Nothing moved: the honest message still opens on the same state.
    expect(read(bob, honest).text).toBe("honest");
  });

  it("a suite this build does not know is its own refusal, never thrown, never malformed", () => {
    const { bob, malformed } = malformedTo(UNKNOWN_SUITE);
    expect(decrypt(bob, malformed, NOW)).toEqual({ ok: false, reason: "suite-unsupported" });
    expect(recognisesHeader(bob, malformed)).toBe("ours-malformed");
  });

  it("a header that parses is `ours`, and one no key opens is `not-ours`", () => {
    const { alice, bob } = pair();
    const other = pair();
    const sent = say(alice, "x");
    expect(recognisesHeader(bob, sent.message)).toBe("ours");
    expect(recognisesHeader(other.bob, sent.message)).toBe("not-ours");
  });
});
