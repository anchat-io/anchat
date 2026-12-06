/**
 * The ratchet's own secret dies after each receive turn.
 *
 * The pair a session keeps in `ourKeys` is used in exactly one place — to mirror
 * the peer's turn — and the peer cannot turn again before we send, which draws a
 * fresh pair. So the moment a receive turn commits, the pair is erased. For a
 * responder that includes the FIRST turn, whose pair is the signed prekey: the
 * session's copy no longer outlives the open of the first message.
 *
 * "No secret held" is a state of its own: written as an explicit null, never as
 * an absent field; and a header that needs a secret the session does not hold is
 * refused under its own name, `ratchet-turn-unexpected`, apart from a replay.
 */
import nacl from "tweetnacl";

import { initialHeaderKeys, sealHeader } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { parseSession, serializeSession } from "@/data/crypto/v2/ratchetSessionWire";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  CURRENT_SUITE,
  MissingSuiteError,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";

const enc = new TextEncoder();
const dec = new TextDecoder();
const NOW = 1_700_000_000_000;

let seed = 0x40;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

function pair() {
  const rootKey = nacl.randomBytes(32);
  const bobKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);
  const alice = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: ratchetKeys(),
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
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: nacl.randomBytes(16),
  });
  return { alice, bob };
}

const say = (s: RatchetSessionState, text: string) =>
  encrypt(s, enc.encode(text), ratchetKeys(), NOW);

function hear(s: RatchetSessionState, m: { header: Uint8Array; body: Uint8Array }) {
  const r = decrypt(s, m, NOW);
  if (!r.ok) throw new Error(`decrypt failed: ${r.reason}`);
  return { state: r.state, text: dec.decode(r.plaintext) };
}

describe("the secret is erased with the receive turn", () => {
  it("a responder erases the signed-prekey copy when it opens the first message", () => {
    const { alice, bob } = pair();
    expect(bob.ourKeys).not.toBeNull();

    const heard = hear(bob, say(alice, "first").message);

    // MUTATION: leaving ourKeys in the turn's state keeps the signed prekey's
    // private half in the session for as long as the session lives.
    expect(heard.text).toBe("first");
    expect(heard.state.ourKeys).toBeNull();
  });

  it("an initiator erases its pair when the reply's turn commits, and the next send draws a fresh one", () => {
    let { alice, bob } = pair();
    const first = say(alice, "one");
    alice = first.state;
    const heardByBob = hear(bob, first.message);
    bob = heardByBob.state;
    expect(alice.ourKeys).not.toBeNull();

    const reply = say(bob, "two");
    bob = reply.state;
    const heardByAlice = hear(alice, reply.message);
    alice = heardByAlice.state;
    expect(heardByAlice.text).toBe("two");
    expect(alice.ourKeys).toBeNull();

    // The conversation goes on: a send draws a fresh pair, as it always did.
    const third = say(alice, "three");
    expect(third.state.ourKeys).not.toBeNull();
    expect(hear(bob, third.message).text).toBe("three");
  });

  it("still opens what needs no secret: the current chain, and a key kept when a message was skipped", () => {
    let { alice, bob } = pair();
    const m0 = say(alice, "m0");
    alice = m0.state;
    const m1 = say(alice, "m1");
    alice = m1.state;
    const m2 = say(alice, "m2");

    // m1 first (m0's key is kept), then m2 on the same chain, then m0 from the buffer.
    bob = hear(bob, m1.message).state;
    expect(bob.ourKeys).toBeNull();
    bob = hear(bob, m2.message).state;
    expect(hear(bob, m0.message).text).toBe("m0");
  });

  it("a conversation of many turns reads every message with the secret erased between them", () => {
    let { alice, bob } = pair();
    for (let i = 0; i < 4; i++) {
      const a = say(alice, `a${i}`);
      alice = a.state;
      const atBob = hear(bob, a.message);
      bob = atBob.state;
      expect(bob.ourKeys).toBeNull();
      const b = say(bob, `b${i}`);
      bob = b.state;
      const atAlice = hear(alice, b.message);
      alice = atAlice.state;
      expect(atAlice.text).toBe(`b${i}`);
      expect(alice.ourKeys).toBeNull();
    }
  });
});

describe("a turn that needs a secret this session does not hold", () => {
  it("is refused as ratchet-turn-unexpected, with the state untouched, and is not a replay", () => {
    const { alice, bob } = pair();
    const afterFirst = hear(bob, say(alice, "first").message).state;
    expect(afterFirst.ourKeys).toBeNull();

    // A header sealed under the key the NEXT chain would use — what announces a
    // turn. An honest peer cannot produce one until it has read a message of
    // ours, and ours replaces the secret.
    const peer = ratchetKeys();
    const turn = {
      header: sealHeader(
        {
          suite: CURRENT_SUITE.id,
          ratchetPublic: peer.x25519Public,
          mlkemRatchetPublic: peer.mlkemPublic,
          kemCiphertext: new Uint8Array(1088),
          previousChainLength: 0,
          messageNumber: 0,
          senderDeviceId: "alice-device",
        },
        afterFirst.nextReceiveHeaderKey,
      ),
      body: nacl.randomBytes(48),
    };

    const before = JSON.stringify(serializeSession(afterFirst));
    const result = decrypt(afterFirst, turn, NOW);

    // MUTATION: treating it as `replayed` (or running the turn with a stale
    // pair) names the wrong fact — nothing was replayed, and no secret exists.
    expect(result).toEqual({ ok: false, reason: "ratchet-turn-unexpected" });
    expect(JSON.stringify(serializeSession(afterFirst))).toBe(before);
  });
});

describe("the erased state is written as an explicit null", () => {
  function erased(): RatchetSessionState {
    const { alice, bob } = pair();
    return hear(bob, say(alice, "x").message).state;
  }

  it("round-trips through the wire as null, not as an absent field", () => {
    const blob = serializeSession(erased());
    const wire = JSON.parse(blob) as Record<string, unknown>;
    expect(wire.version).toBe(5);
    expect(Object.prototype.hasOwnProperty.call(wire, "our_keys")).toBe(true);
    expect(wire.our_keys).toBeNull();
    expect(parseSession(blob).ourKeys).toBeNull();
  });

  it("refuses a state with no our_keys field at all: absent and erased are two facts", () => {
    const wire = JSON.parse(serializeSession(erased())) as Record<string, unknown>;
    delete wire.our_keys;
    expect(() => parseSession(JSON.stringify(wire))).toThrow(/our_keys missing/);
  });

  it("reads no state older than the suite version: each is refused by its number", () => {
    // One devnet reset carried the cipher suite: no state of an
    // earlier shape is read, and none gets a suite guessed for it.
    const wire = JSON.parse(serializeSession(erased())) as Record<string, unknown>;
    for (const version of [2, 3, 4]) {
      expect(() => parseSession(JSON.stringify({ ...wire, version }))).toThrow(
        new RegExp(`unsupported state version ${version}`),
      );
    }
  });

  it("names its suite, and a state that names none or one this build cannot read is refused by name", () => {
    const wire = JSON.parse(serializeSession(erased())) as Record<string, unknown>;
    expect(wire.suite).toBe(CURRENT_SUITE.id);
    expect(parseSession(JSON.stringify(wire)).suite).toBe(CURRENT_SUITE.id);
    const none = { ...wire };
    delete none.suite;
    expect(() => parseSession(JSON.stringify(none))).toThrow(MissingSuiteError);
    expect(() => parseSession(JSON.stringify({ ...wire, suite: 9 }))).toThrow(
      UnsupportedSuiteError,
    );
  });
});
