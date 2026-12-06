/**
 * The profile blob as SHARED
 * VECTORS: TypeScript writes them, `serverless/oramahost/profileblob_test.go`
 * reads them unchanged. The gateway verifies the signature of every blob it
 * stores, so the signed bytes, the framing and every refusal must be the same
 * on both sides.
 *
 * `tests/vectors/profile-v2.json` is committed. Regenerate it only when the
 * format itself changes, deliberately:
 *
 *   WRITE_PROFILE_V2_VECTORS=1 pnpm test -- tests/specs/profile-v2-vectors
 *
 * RULE FOR THIS FILE: every refused case is a blob a modified client or a
 * gateway could present; every accepted one is what an honest device writes.
 */
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";

import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { cardOf, profileSignedBytes, sealProfileBlob } from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import {
  AVATAR_OWN_UPLOAD,
  decodeProfileBlob,
  type ProfileContent,
} from "@/data/crypto/v2/profileWire";

const FILE = path.join(__dirname, "..", "vectors", "profile-v2.json");

const key = (seed: number) => nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
const A1 = key(0x11);
const A2 = key(0x12);
const MALLORY = key(0x44);
const USER = "user-alice";
const ROOT = new Uint8Array(32).fill(0x42);
const EPOCH = 3;
const VERSION = 7;
const ROSTER_VERSION = 4;
const nonce = (n: number) => new Uint8Array(24).fill(n);

const CONTENT: ProfileContent = {
  username: "Alice_01",
  displayName: "Alice Ångström",
  bio: "I write protocols.",
  avatar: { kind: AVATAR_OWN_UPLOAD, ref: "bafyavatar0001", key: new Uint8Array(32).fill(0x99) },
  ghostTrail: true,
  screenshotBlock: true,
  // Format 2: when each field was last set, in minutes.
  setAt: { display_name: 29_400_000, bio: 29_400_123 },
};

interface BlobCase {
  name: string;
  user_id: string;
  want_tier: number;
  blob_b64: string;
  signer_pub_b64: string;
}

interface Vectors {
  keys: { user_id: string; epoch: number; root_hex: string; full_hex: string; card_hex: string };
  accepted: Array<
    BlobCase & {
      epoch: number;
      version: number;
      roster_version: number;
      signer_device_id: string;
      signed_hex: string;
    }
  >;
  refused: Array<BlobCase & { reason: string }>;
}

function build(): Vectors {
  const fullKey = deriveProfileKey(ROOT, PROFILE_TIER_FULL, USER, EPOCH);
  const cardKey = deriveProfileKey(ROOT, PROFILE_TIER_CARD, USER, EPOCH);
  const seal = (tier: 1 | 2, over: Partial<Parameters<typeof sealProfileBlob>[0]> = {}) =>
    sealProfileBlob({
      userId: USER,
      tier,
      epoch: EPOCH,
      version: VERSION,
      rosterVersion: ROSTER_VERSION,
      key: tier === 1 ? fullKey : cardKey,
      content: tier === 1 ? CONTENT : cardOf(CONTENT),
      signerDeviceId: "dev-a1",
      signerSecretKey: A1.secretKey,
      nonce: nonce(tier),
      ...over,
    });
  const full = seal(1);
  const card = seal(2);

  const signedHex = (blob: Uint8Array) => {
    const p = decodeProfileBlob(blob);
    return toHex(
      profileSignedBytes({
        userId: USER,
        suite: p.suite,
        tier: p.tier,
        epoch: p.epoch,
        version: p.version,
        rosterVersion: p.rosterVersion,
        signerDeviceId: p.signerDeviceId,
        nonce: p.nonce,
        ct: p.ct,
      }),
    );
  };
  const c = (name: string, blob: Uint8Array, over: Partial<BlobCase> = {}): BlobCase => ({
    name,
    user_id: USER,
    want_tier: 1,
    blob_b64: toBase64(blob),
    signer_pub_b64: toBase64(A1.publicKey),
    ...over,
  });

  const accepted: Vectors["accepted"] = [
    {
      ...c("full, published by device a1", full),
      epoch: EPOCH,
      version: VERSION,
      roster_version: ROSTER_VERSION,
      signer_device_id: "dev-a1",
      signed_hex: signedHex(full),
    },
    {
      ...c("card, published by device a1", card, { want_tier: 2 }),
      epoch: EPOCH,
      version: VERSION,
      roster_version: ROSTER_VERSION,
      signer_device_id: "dev-a1",
      signed_hex: signedHex(card),
    },
    {
      // A second device of the same account signs its own publish.
      ...c(
        "full, published by device a2",
        seal(1, { signerDeviceId: "dev-a2", signerSecretKey: A2.secretKey, version: 8 }),
        {
          signer_pub_b64: toBase64(A2.publicKey),
        },
      ),
      epoch: EPOCH,
      version: 8,
      roster_version: ROSTER_VERSION,
      signer_device_id: "dev-a2",
      signed_hex: signedHex(
        seal(1, { signerDeviceId: "dev-a2", signerSecretKey: A2.secretKey, version: 8 }),
      ),
    },
  ];

  const refused: Vectors["refused"] = [];
  const refuse = (name: string, blob: Uint8Array, reason: string, over: Partial<BlobCase> = {}) =>
    refused.push({ ...c(name, blob, over), reason });
  const flip = (blob: Uint8Array, at: number, to: number) => {
    const b = blob.slice();
    b[at] = to;
    return b;
  };

  // A key holder re-encrypts the owner's plaintext and signs it with its own key.
  refuse(
    "a key holder signs with a key that is not the device's",
    seal(1, { signerSecretKey: MALLORY.secretKey }),
    "profile_bad_signature",
  );
  // The gateway serves A's blob as B's: the signature binds the user id.
  refuse("served under another user", full, "profile_bad_signature", { user_id: "user-bob" });
  // A card in the full slot, and a full in the card slot.
  refuse("the card presented as the full", card, "profile_wrong_tier", { want_tier: 1 });
  refuse("the full presented as the card", full, "profile_wrong_tier", { want_tier: 2 });
  // The tier byte flipped (offset 2) by the gateway: the signature covers it.
  refuse("tier byte flipped", flip(full, 2, 2), "profile_bad_signature", { want_tier: 2 });
  // Epoch (offset 3..6), version (7..14) and the roster version (15..22) are signed.
  refuse("epoch byte flipped", flip(full, 6, EPOCH + 1), "profile_bad_signature");
  refuse("version byte flipped", flip(full, 14, VERSION - 1), "profile_bad_signature");
  // MUTATION: the roster version left out of the signed bytes — a back-dated roster version
  // verifies under the old signature.
  refuse(
    "roster version byte flipped",
    flip(full, 22, ROSTER_VERSION - 1),
    "profile_bad_signature",
  );
  refuse(
    "roster version zero",
    flip(
      flip(
        flip(flip(flip(flip(flip(flip(full, 15, 0), 16, 0), 17, 0), 18, 0), 19, 0), 20, 0),
        21,
        0,
      ),
      22,
      0,
    ),
    "profile_unreadable",
  );
  // The ciphertext is signed as a digest.
  refuse(
    "ciphertext byte flipped",
    flip(full, full.length - 70, full[full.length - 70] ^ 1),
    "profile_bad_signature",
  );
  refuse(
    "signature byte flipped",
    flip(full, full.length - 1, full[full.length - 1] ^ 1),
    "profile_bad_signature",
  );
  refuse(
    "epoch zero",
    flip(flip(flip(flip(full, 3, 0), 4, 0), 5, 0), 6, 0),
    "profile_epoch_out_of_range",
  );
  refuse("truncated", full.slice(0, full.length - 1), "profile_unreadable");
  refuse("a byte after the signature", new Uint8Array([...full, 0]), "profile_unreadable");
  // Format 1 (no roster version) is refused by name (devnet is reset).
  refuse("unknown format", flip(full, 0, 1), "profile_unreadable");
  // An unknown suite is refused by name, never as a bad signature.
  refuse("unknown cipher suite", flip(full, 1, 9), "unsupported_cipher_suite");
  // A profile blob is never a session's object; suite 2 is the scope.
  refuse("a session suite", flip(full, 1, 2), "wrong_scope");
  refuse("no cipher suite", flip(full, 1, 0), "unsupported_cipher_suite");

  return {
    keys: {
      user_id: USER,
      epoch: EPOCH,
      root_hex: toHex(ROOT),
      full_hex: toHex(fullKey),
      card_hex: toHex(cardKey),
    },
    accepted,
    refused,
  };
}

describe("profile vectors", () => {
  const built = build();
  const serialized = JSON.stringify(built, null, 2) + "\n";

  if (process.env.WRITE_PROFILE_V2_VECTORS === "1") {
    fs.writeFileSync(FILE, serialized);
  }

  test("the committed vectors are exactly what the code produces", () => {
    expect(fs.readFileSync(FILE, "utf8")).toBe(serialized);
  });

  test("a vector blob's signed bytes verify under the stated key, in this reader too", () => {
    for (const a of built.accepted) {
      const blob = fromBase64(a.blob_b64);
      const p = decodeProfileBlob(blob);
      expect(p.epoch).toBe(a.epoch);
      expect(p.version).toBe(a.version);
      expect(p.rosterVersion).toBe(a.roster_version);
      expect(p.signerDeviceId).toBe(a.signer_device_id);
      expect(
        nacl.sign.detached.verify(fromHex(a.signed_hex), p.sig, fromBase64(a.signer_pub_b64)),
      ).toBe(true);
    }
  });

  test("the two tier keys are different and neither is the root", () => {
    expect(built.keys.full_hex).not.toBe(built.keys.card_hex);
    expect(built.keys.full_hex).not.toBe(built.keys.root_hex);
    expect(built.keys.card_hex).not.toBe(built.keys.root_hex);
  });
});

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
