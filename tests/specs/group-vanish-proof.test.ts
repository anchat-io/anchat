/**
 * The vanish proof a succession link carries: the vanish flow's own
 * statement, judged under the owner's roster link and the account key the device pinned.
 */
import nacl from "tweetnacl";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { drawVanishNonce, vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import {
  chainVanishProofHolds,
  encodeVanishProof,
  makeVanishProofCheck,
} from "@/core/use-cases/groups/vanishProof";
import { genesis, testAccount, testDevice, wireOf } from "../helpers/rosterChain";

const OWNER = "11111111-1111-4111-8111-111111111111";
const owner = testAccount(OWNER, 0x17);
const device = testDevice(owner, `dev-${OWNER}`, 0x51);
const roster = genesis(owner, device);
const SIGNED_AT = "2026-11-12T10:00:00.000Z";

function proof(over: { sigKey?: Uint8Array; userId?: string } = {}): Uint8Array {
  const nonce = drawVanishNonce();
  const sig = nacl.sign.detached(
    vanishBytes({
      suite: CURRENT_SUITE.id,
      userId: OWNER,
      rosterVersion: roster.rosterVersion,
      nonce,
      timestamp: SIGNED_AT,
    }),
    over.sigKey ?? device.secretKey,
  );
  return encodeVanishProof({
    statement: {
      user_id: over.userId ?? OWNER,
      device_id: device.credential.deviceId,
      roster_version: roster.rosterVersion,
      nonce: toBase64(nonce),
      timestamp: SIGNED_AT,
      device_sig: toBase64(sig),
      credential: {
        suite: CURRENT_SUITE.id,
        ed25519_pub: toBase64(device.credential.ed25519Pub),
        x25519_pub: toBase64(device.credential.x25519Pub),
        mlkem_pub: toBase64(device.credential.mlkemPub),
      },
    },
    links: [wireOf(roster)],
  });
}

const pinned = (k: Uint8Array | null) => makeVanishProofCheck(() => k);

describe("vanishProofHolds", () => {
  it("holds for the owner's statement under the owner's roster and pinned key", () => {
    expect(pinned(owner.identity.publicKey)(proof(), OWNER)).toBe(true);
  });

  it("does not hold for another user, a forged signature, or a key this device never pinned", () => {
    const other = testAccount("someone-else", 0x29);
    // MUTATION: the roster's signatures not checked under the pinned key.
    expect(pinned(other.identity.publicKey)(proof(), OWNER)).toBe(false);
    expect(pinned(null)(proof(), OWNER)).toBe(false);
    expect(pinned(owner.identity.publicKey)(proof(), "someone-else")).toBe(false);
    const forged = nacl.sign.keyPair().secretKey;
    expect(pinned(owner.identity.publicKey)(proof({ sigKey: forged }), OWNER)).toBe(false);
  });

  it("a proof that is not one holds for nothing", () => {
    expect(pinned(owner.identity.publicKey)(new TextEncoder().encode("vanished"), OWNER)).toBe(
      false,
    );
  });
});

describe("a public group's succession proof", () => {
  it("is judged under the key the chain records for the owner — no pinned key needed", () => {
    // A co-member who was never the owner's contact pinned nothing.
    expect(chainVanishProofHolds(proof(), OWNER, owner.identity.publicKey)).toBe(true);
  });

  it("does not hold under any other recorded key, or for another account", () => {
    const other = testAccount("someone-else", 0x29);
    // MUTATION: the recorded key not used — any account's roster passes for the owner's.
    expect(chainVanishProofHolds(proof(), OWNER, other.identity.publicKey)).toBe(false);
    expect(chainVanishProofHolds(proof(), "someone-else", owner.identity.publicKey)).toBe(false);
  });
});
