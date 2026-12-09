/**
 * The history keys an own device hands a device added to the account, in one package
 * (`archiveKeyPackage.ts`): its format, its refusals, its parts, and the part's bound DERIVED
 * from the wire facts (`ARCHIVE_KEY_PART_MAX_LAYER_BYTES`, `scripts/wire-sizes-codegen.mjs`).
 *
 * RULE FOR THIS FILE: every assertion traces to the header of `archiveKeyPackage.ts` or the
 * codegen's arithmetic.
 */
import { randomBytes } from "node:crypto";

import {
  ARCHIVE_KEY_PACKAGE_ID_BYTES,
  ARCHIVE_KEY_PART_MAX_INNER_BYTES,
  ArchiveKeyPackageError,
  cutArchiveKeyPackage,
  decodeArchiveKeyPart,
  verifyArchiveKeyPart,
  type PackagedConversation,
  type PackagedKey,
} from "@/data/crypto/v2/archiveKeyPackage";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { encodeDmControlBytes, withSenderExtensions } from "@/data/crypto/v2/dmEvent";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  depositClassesFor,
  sealDepositWith,
} from "@/data/crypto/v2/deposit";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { padmeLength } from "@/data/crypto/v2/padding";
import {
  ARCHIVE_KEY_PART_MAX_LAYER_BYTES,
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_MAX_BYTES,
  DEPOSIT_MAX_CLASSES,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_DEPOSIT_HINT_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import { toBase64 } from "@/data/crypto/utils/encoding";

const CONV = "0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11";
const PACKAGE = new Uint8Array(ARCHIVE_KEY_PACKAGE_ID_BYTES).fill(7);
const EVENT = "a".repeat(32);
const USER = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const DEVICE = "d".repeat(64);

const newKey = (withEra = true): PackagedKey => {
  const key = new Uint8Array(randomBytes(32));
  return {
    keyId: toBase64(archiveKeyId(key)),
    key,
    groupStateHash: withEra ? toBase64(new Uint8Array(randomBytes(32))) : null,
  };
};
const keys = (n: number) => Array.from({ length: n }, (_, i) => newKey(i % 3 !== 0));
const one = (conversationId: string, ks: PackagedKey[]): PackagedConversation[] => [
  { conversationId, keys: ks },
];

/** The keys every part of a package carries, in order, as `conversation:keyId`. */
const carried = (parts: Uint8Array[]) =>
  parts.flatMap(p =>
    decodeArchiveKeyPart(p).conversations.flatMap(c =>
      c.keys.map(k => `${c.conversationId}:${k.keyId}`),
    ),
  );

/** The most keys one part holds for one conversation id of this length (found by cutting). */
function keysPerPart(): number {
  let lo = 1;
  let hi = 2000;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (cutArchiveKeyPackage(one(CONV, keys(mid)), PACKAGE).length === 1) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The worst sender certificate list a seal writes (`padding.test.ts`: 340, framed 344). */
const WORST_EXTENSIONS = { senderCert: new Uint8Array(308), sealedAtMs: 99_999_999_960_000 };

/** A part as it is sealed: under its label, the certificate put in, in a suite-1 session. */
const sealedLayer = (part: Uint8Array) =>
  withSenderExtensions(
    encodeDmControlBytes("archive.keys", { eventId: EVENT, conversationId: null, inner: part }),
    WORST_EXTENSIONS,
    1,
  );

/** The deposit around a sealed layer carried with a handshake, under suite `s`'s sizes. */
const withHandshake = (s: 1 | 2, layer: number) =>
  WIRE_ENVELOPE_FRAMING_BYTES +
  WIRE_SEALED_HANDSHAKE_BYTES[s] +
  WIRE_ENVELOPE_FRAMING_BYTES +
  WIRE_SEALED_HEADER_BYTES[s] +
  layer +
  WIRE_AEAD_OVERHEAD_BYTES;

describe("the part bound, derived", () => {
  it("the deposit hint fact is the longest hint a deposit writes, pinned against a real one", () => {
    // kind + framed user id + framed device id + the body's frame + the framed tell.
    expect(WIRE_DEPOSIT_HINT_BYTES).toBe(1 + (4 + USER.length) + (4 + DEVICE.length) + 4 + (4 + 1));
    const r = deliveryKeyFromSecrets(
      1,
      new Uint8Array(32).fill(0x41),
      new Uint8Array(64).fill(0x42),
    );
    const around = DEPOSIT_HEADER_BYTES + WIRE_AEAD_OVERHEAD_BYTES + 4;
    // A body that fills one class exactly beside the longest hint: one class; one byte more, two.
    const fill = DEPOSIT_CLASS_BYTES - around - WIRE_DEPOSIT_HINT_BYTES;
    const seal = (bodyBytes: number) =>
      sealDepositWith(
        {
          suite: 1,
          mailboxId: "0123456789abcdef0123456789abcdef",
          recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
          kind: DEPOSIT_KIND.HANDSHAKE,
          senderUserId: USER,
          senderDeviceId: DEVICE,
          body: new Uint8Array(bodyBytes).fill(DEPOSIT_KIND.HANDSHAKE & 0x0f),
          tell: DEPOSIT_TELL.NOTHING,
        },
        {
          ephX25519Secret: new Uint8Array(32).fill(1),
          mlkemEncapsM: new Uint8Array(32).fill(2),
          nonce: new Uint8Array(24).fill(3),
        },
      ).length;
    expect(seal(fill)).toBe(DEPOSIT_CLASS_BYTES);
    expect(seal(fill + 1)).toBe(2 * DEPOSIT_CLASS_BYTES);
  });

  it("is the largest Padmé fixed point whose deposit, with a handshake under suite 1, fits K_MAX classes", () => {
    const around = DEPOSIT_HEADER_BYTES + WIRE_AEAD_OVERHEAD_BYTES + 4 + WIRE_DEPOSIT_HINT_BYTES;
    const need = (layer: number) =>
      around + Math.max(withHandshake(1, layer), withHandshake(2, layer));
    expect(padmeLength(ARCHIVE_KEY_PART_MAX_LAYER_BYTES)).toBe(ARCHIVE_KEY_PART_MAX_LAYER_BYTES);
    expect(need(ARCHIVE_KEY_PART_MAX_LAYER_BYTES)).toBeLessThanOrEqual(DEPOSIT_MAX_BYTES);
    // The next fixed point does not fit: the bound is the largest.
    const next = padmeLength(ARCHIVE_KEY_PART_MAX_LAYER_BYTES + 1);
    expect(need(next)).toBeGreaterThan(DEPOSIT_MAX_BYTES);
    // Printed with a failure: the number the spec pins.
    expect({ layer: ARCHIVE_KEY_PART_MAX_LAYER_BYTES, keysPerPart: keysPerPart() }).toEqual({
      layer: 55296,
      keysPerPart: expect.any(Number),
    });
    expect(keysPerPart()).toBeGreaterThan(450);
  });

  it("a part at the bound fits K_MAX classes under suite 1 with a handshake in front; one key more does not", () => {
    const n = keysPerPart();
    const parts = cutArchiveKeyPackage(one(CONV, keys(n + 1)), PACKAGE);
    expect(parts).toHaveLength(2);
    const fullest = sealedLayer(parts[0]);
    // MUTATION (bound raised by one item): the fullest part is one Padmé bucket larger and
    //   its deposit spans K_MAX + 1 classes — the server refuses it for good.
    expect(fullest.length).toBeLessThanOrEqual(ARCHIVE_KEY_PART_MAX_LAYER_BYTES);
    expect(
      depositClassesFor(WIRE_DEPOSIT_HINT_BYTES - 1 + withHandshake(1, fullest.length)),
    ).not.toBeNull();
    expect(
      depositClassesFor(WIRE_DEPOSIT_HINT_BYTES - 1 + withHandshake(1, fullest.length)),
    ).toBeLessThanOrEqual(DEPOSIT_MAX_CLASSES);
    // The same keys and one more, in one part, are past the bound.
    const tooMany = canonicalBytes([
      "1",
      PACKAGE,
      "1",
      "1",
      canonicalBytes([
        canonicalBytes([
          CONV,
          canonicalBytes([
            ...parseCanonical(parseCanonical(parseCanonical(parseCanonical(parts[0])[4])[0])[1]),
            ...parseCanonical(parseCanonical(parseCanonical(parseCanonical(parts[1])[4])[0])[1]),
          ]),
        ]),
      ]),
    ]);
    expect(
      depositClassesFor(
        WIRE_DEPOSIT_HINT_BYTES - 1 + withHandshake(1, sealedLayer(tooMany).length),
      ),
    ).toBeNull();
    expect(ARCHIVE_KEY_PART_MAX_INNER_BYTES).toBeLessThan(ARCHIVE_KEY_PART_MAX_LAYER_BYTES);
  });
});

describe("the parts", () => {
  it("one key, the bound, the bound plus one: one, one and two parts, no key in both, none missing", () => {
    const n = keysPerPart();
    for (const [count, expected] of [
      [1, 1],
      [n, 1],
      [n + 1, 2],
    ] as const) {
      const ks = keys(count);
      const parts = cutArchiveKeyPackage(one(CONV, ks), PACKAGE);
      expect({ count, parts: parts.length }).toEqual({ count, parts: expected });
      // MUTATION (last part dropped): the key past the bound is missing.
      expect(carried(parts)).toEqual(ks.map(k => `${CONV}:${k.keyId}`));
      parts.forEach((p, i) => {
        const read = decodeArchiveKeyPart(p);
        expect(read).toMatchObject({ partIndex: i + 1, partCount: expected });
        expect(read.packageId).toBe("07".repeat(16));
      });
    }
  });

  it("many conversations, each part self-contained: a conversation cut across parts is named in each", () => {
    const n = keysPerPart();
    const convs: PackagedConversation[] = [
      { conversationId: "c-1", keys: keys(Math.floor(n / 2)) },
      { conversationId: "c-2", keys: keys(n) },
      { conversationId: "c-3", keys: keys(3) },
    ];
    const parts = cutArchiveKeyPackage(convs, PACKAGE);
    expect(parts.length).toBe(2);
    expect(carried(parts)).toEqual(
      convs.flatMap(c => c.keys.map(k => `${c.conversationId}:${k.keyId}`)),
    );
    expect(decodeArchiveKeyPart(parts[1]).conversations[0].conversationId).toBe("c-2");
  });

  it("nothing held: no part at all", () => {
    expect(cutArchiveKeyPackage([], PACKAGE)).toEqual([]);
  });
});

describe("the reader", () => {
  it("round trip: every key, its id and its era (or none)", () => {
    const ks = [newKey(true), newKey(false)];
    const [part] = cutArchiveKeyPackage(one(CONV, ks), PACKAGE);
    const read = decodeArchiveKeyPart(part);
    expect(read.conversations).toEqual([{ conversationId: CONV, keys: ks }]);
    expect(verifyArchiveKeyPart(read)).toEqual({
      keys: ks.map(k => ({ conversationId: CONV, ...k })),
      refused: [],
    });
  });

  it("a key whose id is not the hash of its key is refused alone; the rest stand", () => {
    const good = newKey();
    const bad = { ...newKey(), keyId: newKey().keyId };
    const [part] = cutArchiveKeyPackage(one(CONV, [good, bad]), PACKAGE);
    const verified = verifyArchiveKeyPart(decodeArchiveKeyPart(part));
    expect(verified.keys.map(k => k.keyId)).toEqual([good.keyId]);
    expect(verified.refused).toEqual([
      { conversationId: CONV, keyId: bad.keyId, reason: "id-mismatch" },
    ]);
  });

  it("an unknown format is refused by name, never half-read", () => {
    const [part] = cutArchiveKeyPackage(one(CONV, [newKey()]), PACKAGE);
    const f = parseCanonical(part);
    const later = canonicalBytes(["2", ...f.slice(1)]);
    // MUTATION (read as format 1): a part of a later shape is read with this build's rules.
    expect(() => decodeArchiveKeyPart(later)).toThrow(ArchiveKeyPackageError);
    try {
      decodeArchiveKeyPart(later);
    } catch (err) {
      expect((err as ArchiveKeyPackageError).reason).toBe("format-unknown");
      expect((err as Error).message).toContain("format 2");
    }
  });

  it("refuses a key twice, an empty list, and a part that is not its shape, each by name", () => {
    const k = newKey();
    const reasonOf = (bytes: Uint8Array) => {
      try {
        decodeArchiveKeyPart(bytes);
        return "read";
      } catch (err) {
        return (err as ArchiveKeyPackageError).reason;
      }
    };
    const keyEntry = (key: PackagedKey) =>
      canonicalBytes([
        Buffer.from(key.keyId, "base64"),
        key.key,
        key.groupStateHash ? Buffer.from(key.groupStateHash, "base64") : new Uint8Array(0),
      ]);
    const partOf = (convs: Uint8Array[]) =>
      canonicalBytes(["1", PACKAGE, "1", "1", canonicalBytes(convs)]);
    expect(
      reasonOf(partOf([canonicalBytes([CONV, canonicalBytes([keyEntry(k), keyEntry(k)])])])),
    ).toBe("duplicate");
    expect(reasonOf(partOf([]))).toBe("empty");
    expect(reasonOf(partOf([canonicalBytes([CONV, canonicalBytes([])])]))).toBe("empty");
    expect(reasonOf(canonicalBytes(["1", PACKAGE, "2", "1", canonicalBytes([])]))).toBe(
      "malformed",
    );
    expect(reasonOf(canonicalBytes(["1", new Uint8Array(3), "1", "1", canonicalBytes([])]))).toBe(
      "malformed",
    );
  });
});
