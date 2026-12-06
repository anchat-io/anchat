/**
 * The root ratchet turn.
 *
 * A turn has to do two things at once: give both sides the same new root, and
 * make that root depend on a fresh classical secret AND a fresh post-quantum
 * one. The tests below check the agreement, then check the dependence — change
 * either leg and the roots must part company, because a turn that survives the
 * loss of one leg is a turn that never had it.
 */
import nacl from "tweetnacl";

import { turnOnReceive, turnOnSend, type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import { stepChain } from "@/data/crypto/v2/ratchetChain";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toHex } from "@/data/crypto/utils/encoding";

function ratchetKeys(seed: number): RatchetKeyPair {
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

const ROOT = new Uint8Array(32).fill(0x5a);
const alice = ratchetKeys(0x11);
const bob = ratchetKeys(0x22);

describe("root ratchet turn", () => {
  it("brings both sides to the same root and chain key", () => {
    const sent = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });

    const received = turnOnReceive(ROOT, bob, {
      x25519Public: sent.ratchetPublic,
      kemCiphertext: sent.kemCiphertext,
    });

    expect(toHex(received.rootKey)).toBe(toHex(sent.rootKey));
    expect(toHex(received.chainKey)).toBe(toHex(sent.chainKey));
  });

  it("publishes what the peer needs to mirror it", () => {
    const sent = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    expect(sent.ratchetPublic).toHaveLength(32);
    expect(sent.mlkemRatchetPublic).toHaveLength(1184);
    expect(sent.kemCiphertext).toHaveLength(1088);
  });

  it("moves the root away from where it started", () => {
    const sent = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    expect(toHex(sent.rootKey)).not.toBe(toHex(ROOT));
    expect(toHex(sent.chainKey)).not.toBe(toHex(sent.rootKey));
  });

  it("depends on the post-quantum leg, not only the classical one", () => {
    // Same DH inputs, different encapsulation: if the KEM secret were ignored,
    // these two turns would land on the same root.
    const first = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    const second = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });

    expect(toHex(second.kemCiphertext)).not.toBe(toHex(first.kemCiphertext));
    expect(toHex(second.rootKey)).not.toBe(toHex(first.rootKey));
  });

  it("depends on the classical leg too", () => {
    const withBob = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    const other = ratchetKeys(0x33);
    // Same ML-KEM recipient, different X25519 peer key.
    const withOther = turnOnSend(ROOT, alice, {
      x25519Public: other.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    expect(toHex(withOther.rootKey)).not.toBe(toHex(withBob.rootKey));
  });

  it("carries the previous root into the next one", () => {
    // The salt is the current root, so the same turn from a different history
    // lands somewhere else. An adversary with one turn's material cannot jump
    // ahead to a later root.
    const fromOne = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    const fromAnother = turnOnSend(new Uint8Array(32).fill(0x77), alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    expect(toHex(fromAnother.rootKey)).not.toBe(toHex(fromOne.rootKey));
  });

  it("seeds a chain both sides can walk (PQ from turn one)", () => {
    const sent = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    const received = turnOnReceive(ROOT, bob, {
      x25519Public: sent.ratchetPublic,
      kemCiphertext: sent.kemCiphertext,
    });

    expect(toHex(stepChain(received.chainKey).messageKey)).toBe(
      toHex(stepChain(sent.chainKey).messageKey),
    );
  });
});

describe("root ratchet refusals", () => {
  it("refuses a low-order ratchet key rather than nulling the DH leg", () => {
    expect(() =>
      turnOnSend(ROOT, alice, {
        x25519Public: new Uint8Array(32),
        mlkemPublic: bob.mlkemPublic,
      }),
    ).toThrow(/all-zero shared secret/);
  });

  it("refuses inputs of the wrong size", () => {
    expect(() =>
      turnOnSend(ROOT, alice, { x25519Public: bob.x25519Public, mlkemPublic: new Uint8Array(32) }),
    ).toThrow(/mlkem ratchet key must be 1184 bytes/);

    expect(() =>
      turnOnReceive(new Uint8Array(31), bob, {
        x25519Public: alice.x25519Public,
        kemCiphertext: new Uint8Array(1088),
      }),
    ).toThrow(/root key must be 32 bytes/);
  });

  it("lands somewhere else when the ciphertext was forged, instead of failing", () => {
    // ML-KEM implicit rejection: a tampered ciphertext still decapsulates to A
    // value. Nothing here can tell — which is exactly why state must not be
    // persisted until the AEAD tag of the carrying message passes.
    const sent = turnOnSend(ROOT, alice, {
      x25519Public: bob.x25519Public,
      mlkemPublic: bob.mlkemPublic,
    });
    const forged = Uint8Array.from(sent.kemCiphertext);
    forged[0] ^= 0x01;

    const received = turnOnReceive(ROOT, bob, {
      x25519Public: sent.ratchetPublic,
      kemCiphertext: forged,
    });

    expect(toHex(received.rootKey)).not.toBe(toHex(sent.rootKey));
  });
});
