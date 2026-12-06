/**
 * The join handshake's primitives.
 *
 * The owner approves a new phone by picking, on an existing one, the 6-digit
 * code the new phone shows. Six digits is a million values, so everything here
 * is about NOT letting either side — or the server between them — choose it:
 * the commit binds the new device's nonce before it sees the approver's, the
 * code depends on both, and every signature carries its own label so none can
 * be presented as another.
 *
 * MUTATION CHECKS are named per test: the line in `joinProtocol.ts` (or
 * `deviceActionSignatures.ts`) whose removal makes it fail, and why the inputs
 * are built so only that line separates them.
 */
import nacl from "tweetnacl";

import {
  JOIN_CODE_CHOICES,
  joinChallengeBytes,
  joinCode,
  joinCodeChoices,
  joinCommit,
  joinCommitOpens,
  joinDenyBytes,
  joinRequestBytes,
  signAsDevice,
  verifyDeviceSignature,
} from "@/data/crypto/v2/joinProtocol";
import { recoveryCancelBytes, vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

beforeAll(() => runRngHealthCheck());

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const CRED_HASH = new Uint8Array(32).fill(0xc1);
const OTHER_CRED_HASH = new Uint8Array(32).fill(0xc2);
const NONCE_D = new Uint8Array(32).fill(0xd1);
const NONCE_A = new Uint8Array(32).fill(0xa1);
const AT = "2026-09-25T10:00:00.000Z";

const device = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x31));

/** The byte offset where a canonical structure's first field (its label) ends. */
function afterLabel(bytes: Uint8Array): Uint8Array {
  const len = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  return bytes.slice(4 + len);
}

describe("the commit", () => {
  const commit = joinCommit(USER, CRED_HASH, NONCE_D);

  it("opens with the nonce, credential and account it was made from", () => {
    expect(joinCommitOpens(commit, USER, CRED_HASH, NONCE_D)).toBe(true);
  });

  it("does not open with another nonce — the reveal is binding", () => {
    // MUTATION: `joinCommit` hashing without `nonceD` makes every nonce open it.
    const other = Uint8Array.from(NONCE_D);
    other[31] ^= 0x01;
    expect(joinCommitOpens(commit, USER, CRED_HASH, other)).toBe(false);
  });

  it("does not open for another credential, so a request cannot be swapped under it", () => {
    // MUTATION: dropping `credHash` from the commit lets a server pair D's
    // reveal with a credential of its own.
    expect(joinCommitOpens(commit, USER, OTHER_CRED_HASH, NONCE_D)).toBe(false);
  });

  it("does not open for another account", () => {
    // MUTATION: dropping `userId` from the commit.
    expect(joinCommitOpens(commit, OTHER_USER, CRED_HASH, NONCE_D)).toBe(false);
  });
});

describe("the code", () => {
  it("is six digits, and the same on both phones", () => {
    const a = joinCode(USER, CRED_HASH, NONCE_D, NONCE_A);
    expect(a).toMatch(/^\d{6}$/);
    expect(joinCode(USER, CRED_HASH, NONCE_D, NONCE_A)).toBe(a);
  });

  it("changes with the new device's nonce AND with the approver's", () => {
    // Neither side may fix the code alone: D commits before it sees nonce_a,
    // A draws nonce_a after D committed. MUTATION: omitting either nonce from
    // the hash leaves the code constant under the other — one of these fails.
    const base = joinCode(USER, CRED_HASH, NONCE_D, NONCE_A);
    const otherD = new Uint8Array(32).fill(0xd2);
    const otherA = new Uint8Array(32).fill(0xa2);
    expect(joinCode(USER, CRED_HASH, otherD, NONCE_A)).not.toBe(base);
    expect(joinCode(USER, CRED_HASH, NONCE_D, otherA)).not.toBe(base);
  });

  it("changes with the credential it approves", () => {
    expect(joinCode(USER, OTHER_CRED_HASH, NONCE_D, NONCE_A)).not.toBe(
      joinCode(USER, CRED_HASH, NONCE_D, NONCE_A),
    );
  });

  it("keeps its leading zeros", () => {
    // The pad is what makes a code like "004211" read the same on both phones.
    // Search a small nonce space for a code below 100000 and check its width.
    let found: string | null = null;
    for (let i = 0; i < 256 && !found; i++) {
      const code = joinCode(USER, CRED_HASH, NONCE_D, new Uint8Array(32).fill(i));
      if (code.startsWith("0")) found = code;
    }
    expect(found).not.toBeNull();
    expect(found).toHaveLength(6);
  });
});

describe("the choices the owner picks from", () => {
  it("are three distinct six-digit codes, one of them the real one", () => {
    const real = joinCode(USER, CRED_HASH, NONCE_D, NONCE_A);
    for (let run = 0; run < 50; run++) {
      const choices = joinCodeChoices(real);
      expect(choices).toHaveLength(JOIN_CODE_CHOICES);
      expect(new Set(choices).size).toBe(JOIN_CODE_CHOICES);
      expect(choices).toContain(real);
      for (const c of choices) expect(c).toMatch(/^\d{6}$/);
    }
  });

  it("do not always put the real code in the same place", () => {
    // A fixed position would tell a shoulder-surfer — or a careless owner —
    // which one to pick. MUTATION: removing the shuffle leaves it first, always.
    const positions = new Set<number>();
    for (let run = 0; run < 60; run++) positions.add(joinCodeChoices("123456").indexOf("123456"));
    expect(positions.size).toBeGreaterThan(1);
  });
});

describe("every signed statement carries its own label", () => {
  // Structures of the SAME shape are the dangerous pairs: with the labels
  // equal, their bytes would be equal, and one signature would be both.

  it("a deny cannot be presented as a recovery cancel", () => {
    // [label, user, deviceId, at] vs [label, user, pendingHash, at]: with the
    // device id chosen as the UTF-8 of the hash, only the label differs.
    const pendingHash = new TextEncoder().encode("android-new-device-0000000000000");
    const deny = joinDenyBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      deviceId: "android-new-device-0000000000000",
      createdAt: AT,
    });
    const cancel = recoveryCancelBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      pendingRosterHash: pendingHash,
      createdAt: AT,
    });
    expect(afterLabel(deny)).toEqual(afterLabel(cancel));
    // MUTATION: LABEL_JOIN_DENY === LABEL_RECOVERY_CANCEL makes this verify.
    expect(
      verifyDeviceSignature(signAsDevice(deny, device.secretKey), cancel, device.publicKey),
    ).toBe(false);
  });

  it("a join challenge cannot be presented as a vanish", () => {
    // [label, user, deviceId, nonce_a, at] vs [label, user, version, nonce, at]:
    // a version is framed as its decimal string, so device id "7" and roster
    // version 7 are the same bytes.
    const nonce = new Uint8Array(16).fill(0x42);
    const challenge = joinChallengeBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      deviceId: "7",
      nonceA: nonce,
      createdAt: AT,
    });
    const vanish = vanishBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      rosterVersion: 7,
      nonce,
      timestamp: AT,
    });
    expect(afterLabel(challenge)).toEqual(afterLabel(vanish));
    // MUTATION: LABEL_JOIN_CHALLENGE === LABEL_VANISH makes this verify.
    expect(
      verifyDeviceSignature(signAsDevice(challenge, device.secretKey), vanish, device.publicKey),
    ).toBe(false);
  });

  it("a request, a challenge and a deny never verify as one another", () => {
    const request = joinRequestBytes({
      userId: USER,
      deviceId: "d",
      credentialBytes: new Uint8Array([1, 2, 3]),
      commit: joinCommit(USER, CRED_HASH, NONCE_D),
      createdAt: AT,
    });
    const challenge = joinChallengeBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      deviceId: "d",
      nonceA: NONCE_A,
      createdAt: AT,
    });
    const deny = joinDenyBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      deviceId: "d",
      createdAt: AT,
    });
    const all = [request, challenge, deny];
    for (const signed of all) {
      const sig = signAsDevice(signed, device.secretKey);
      expect(verifyDeviceSignature(sig, signed, device.publicKey)).toBe(true);
      for (const other of all) {
        if (other !== signed)
          expect(verifyDeviceSignature(sig, other, device.publicKey)).toBe(false);
      }
    }
  });
});
