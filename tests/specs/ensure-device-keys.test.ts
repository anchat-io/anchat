/**
 * A device draws its keys, once, and records the credential that names them.
 *
 * The recorded credential is what every path onto the roster carries — the
 * genesis, a join request, a recovery — and what this device co-signs roster
 * links with. So the property that matters is not "a credential was written"
 * but "the credential written is the one the sealed key stands behind": a
 * mismatch there is a device whose every co-signature every verifier refuses.
 */
import { ensureDeviceKeys } from "@/core/use-cases/deviceIdentity/ensureDeviceKeys";
import { loadThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { canonicalDeviceCredential } from "@/data/crypto/v2/canonical";
import { verifyAccountIdentitySignature } from "@/data/crypto/v2/accountIdentity";
import { rosterEntryFor, GENESIS_PREV_HASH, signRoster } from "@/data/crypto/v2/roster";
import { acceptGenesis } from "@/data/crypto/v2/rosterChain";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import type { DevicePrekeySecretRow } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRow } from "@/data/repositories/OwnDeviceCredentialRepository";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { isoPlus, testAccount } from "../helpers/rosterChain";
import { heldSessionKey, refusingSessionKey } from "../helpers/sessionKey";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";
import { deliveryKeysHash } from "@/data/crypto/v2/deliveryKey";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

// Drawing keys and sealing them are gated on the boot check.
beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
const DEVICE = "ios-self";
const NOW = "2026-09-24T12:00:00.000Z";
const TTL = 90 * 24 * 60 * 60 * 1000;
const wrapKey = new Uint8Array(32).fill(0x5a);

function harness(
  seeded: { identity?: DevicePrekeySecretRow; credential?: OwnDeviceCredentialRow } = {},
) {
  const identities: DevicePrekeySecretRow[] = seeded.identity ? [seeded.identity] : [];
  let credential: OwnDeviceCredentialRow | null = seeded.credential ?? null;
  let transactions = 0;
  const deliveryKeys = memoryDeliveryKeyStore();
  const repos = {
    prekeySecrets: {
      findOne: async () => identities[0] ?? null,
      insertMany: async (rows: readonly DevicePrekeySecretRow[]) => {
        identities.push(...rows);
      },
    },
    ownCredential: {
      find: async () => credential,
      record: async (row: OwnDeviceCredentialRow) => {
        credential = row;
      },
    },
  };
  return {
    identities,
    get credential() {
      return credential;
    },
    get transactions() {
      return transactions;
    },
    repos,
    deliveryKeys,
    deps: {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
          transactions += 1;
          return fn({} as never);
        },
      },
      ...repos,
      accountIdentity: alice.identity,
      wrapKey,
      sessionKey: heldSessionKey(),
      deliveryKeys,
    } as unknown as Parameters<typeof ensureDeviceKeys>[1],
  };
}

const input = {
  userId: alice.userId,
  deviceId: DEVICE,
  // Server time: asked only when keys are drawn.
  createdAt: () => NOW,
  credentialLifetimeMs: TTL,
  recordedAt: NOW,
};

describe("ensureDeviceKeys", () => {
  it("keeps the delivery key its credential commits to, before the credential is recorded", async () => {
    const h = harness();
    let keptBeforeRecord = false;
    const record = h.repos.ownCredential.record;
    h.repos.ownCredential.record = async row => {
      keptBeforeRecord = h.deliveryKeys.peek("delivery_key_current") !== null;
      await record(row);
    };
    await ensureDeviceKeys(input, h.deps);
    const kept = h.deliveryKeys.peek("delivery_key_current");
    const credential = decodeCredential(fromBase64(h.credential!.credential));
    // MUTATION: the delivery key drawn but not kept, or kept after the record —
    // a credential naming a key this device may not hold.
    expect(keptBeforeRecord).toBe(true);
    expect(kept).not.toBeNull();
    expect(
      constantTimeEqual(
        credential.deliveryKeysHash,
        deliveryKeysHash(credential.suite, kept!.pair.x25519Pub, kept!.pair.mlkemPub),
      ),
    ).toBe(true);
  });

  it("draws the keys and records the account-signed credential in one transaction", async () => {
    const h = harness();
    expect(await ensureDeviceKeys(input, h.deps)).toBe(true);

    expect(h.transactions).toBe(1);
    expect(h.identities).toHaveLength(1);
    const signed = decodeCredential(fromBase64(h.credential!.credential));
    expect(signed).toMatchObject({ userId: alice.userId, deviceId: DEVICE, createdAt: NOW });
    expect(signed.expiresAt).toBe(new Date(new Date(NOW).getTime() + TTL).toISOString());
    expect(
      verifyAccountIdentitySignature(
        canonicalDeviceCredential(signed),
        signed.accountSig,
        alice.identity.publicKey,
      ),
    ).toBe(true);
  });

  it("records the credential the sealed key stands behind — enough to co-sign a genesis", async () => {
    // Loaded through the production path, which refuses a sealed key that is
    // not the one the credential names. A genesis co-signed with it must then
    // be accepted by a verifier holding nothing.
    const h = harness();
    await ensureDeviceKeys(input, h.deps);

    const cosigner = await loadThisDeviceCosigner(DEVICE, { ...h.repos, wrapKey });
    const g = signRoster(
      {
        suite: CURRENT_SUITE.id,
        userId: alice.userId,
        rosterVersion: 1,
        prevRosterHash: GENESIS_PREV_HASH,
        recoveryPub: alice.recovery.publicKey,
        issuedAt: NOW,
        primaryDeviceId: DEVICE,
        authorization: { kind: "genesis", deviceId: DEVICE, credential: cosigner.credential },
        renewedCredential: null,
        devices: [rosterEntryFor(cosigner.credential)],
        revoked: [],
        expiresAt: isoPlus(NOW, 30 * 24 * 60 * 60 * 1000),
      },
      alice.identity,
      { secretKey: cosigner.secretKey },
    );
    expect(acceptGenesis(g, alice.userId, alice.identity.publicKey, null).kind).toBe("extended");
  });

  it("draws nothing when the device already holds its keys", async () => {
    const first = harness();
    await ensureDeviceKeys(input, first.deps);
    const h = harness({ identity: first.identities[0], credential: first.credential! });

    expect(await ensureDeviceKeys(input, h.deps)).toBe(false);
    expect(h.transactions).toBe(0);
    expect(h.credential).toBe(first.credential);
  });

  it("refuses keys without a credential, and a credential without keys", async () => {
    // Written together, so one without the other is not a state this code
    // produces; guessing which half to trust would publish a credential for
    // keys this device may not hold.
    const first = harness();
    await ensureDeviceKeys(input, first.deps);

    await expect(
      ensureDeviceKeys(input, harness({ identity: first.identities[0] }).deps),
    ).rejects.toThrow(/keys without a credential/);
    await expect(
      ensureDeviceKeys(input, harness({ credential: first.credential! }).deps),
    ).rejects.toThrow(/a credential without keys/);
  });

  // A PHONE LINKED BY QR: the keys its link drew, and the code covered,
  // are the ones recorded. Every other device draws them here, as before.
  describe("keys a device link drew", () => {
    it("no link: a fresh draw, as every device always had (the typed-seed join unchanged)", async () => {
      // MUTATION: a predrawn source consulted when none is given.
      const a = harness();
      const b = harness();
      await ensureDeviceKeys(input, a.deps);
      await ensureDeviceKeys({ ...input, predrawn: () => null }, b.deps);
      const ca = decodeCredential(fromBase64(a.credential!.credential));
      const cb = decodeCredential(fromBase64(b.credential!.credential));
      expect(constantTimeEqual(ca.ed25519Pub, cb.ed25519Pub)).toBe(false);
      expect(constantTimeEqual(ca.mlkemPub, cb.mlkemPub)).toBe(false);
    });

    it("records exactly the keys the link drew, and its credential names them", async () => {
      const drawn = generateDeviceKeys();
      const h = harness();
      let asked = 0;
      await ensureDeviceKeys(
        {
          ...input,
          predrawn: () => {
            asked += 1;
            return drawn;
          },
        },
        h.deps,
      );
      expect(asked).toBe(1);
      const c = decodeCredential(fromBase64(h.credential!.credential));
      expect(c.ed25519Pub).toEqual(drawn.ed25519.publicKey);
      expect(c.x25519Pub).toEqual(drawn.x25519.publicKey);
      expect(c.mlkemPub).toEqual(drawn.mlkem.publicKey);
      // The sealed key is the one the credential names: the production loader agrees.
      const cosigner = await loadThisDeviceCosigner(DEVICE, { ...h.repos, wrapKey });
      expect(cosigner.credential.ed25519Pub).toEqual(drawn.ed25519.publicKey);
    });

    it("takes nothing while the gateway key's gate refuses, and nothing from a device that has keys", async () => {
      let asked = 0;
      const predrawn = () => {
        asked += 1;
        return generateDeviceKeys();
      };
      const refused = harness();
      (refused.deps as unknown as { sessionKey: unknown }).sessionKey = refusingSessionKey({
        kind: "sign-in",
      } as never);
      await expect(ensureDeviceKeys({ ...input, predrawn }, refused.deps)).rejects.toThrow();
      const first = harness();
      await ensureDeviceKeys(input, first.deps);
      const holding = harness({ identity: first.identities[0], credential: first.credential! });
      expect(await ensureDeviceKeys({ ...input, predrawn }, holding.deps)).toBe(false);
      expect(asked).toBe(0);
    });
  });
});
