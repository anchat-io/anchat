/**
 * The deposit wire: sealed and opened exactly, every
 * refusal by name, and the bytes pinned in `tests/vectors/deposit.json`, which
 * the Rust core (`native/crypto-core/tests/deposit_vectors.rs`: the KDF and the
 * box, from the primitives) and the server (`oramahost/deposit_test.go`: the
 * framing cases) read too.
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_DEPOSIT_VECTORS=1 ./node_modules/.bin/jest specs/deposit --maxWorkers=1
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { MissingSuiteError, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  checkDepositFraming,
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  DEPOSIT_WIRE_VERSION,
  depositClassesFor,
  depositInfo,
  depositPlaintextBytes,
  DepositError,
  DepositPadError,
  DepositTooLargeError,
  groupDepositBody,
  introHandshakeBody,
  openDeposit,
  readGroupDepositBody,
  readIntroHandshakeBody,
  requireDepositPlacement,
  requireDoorPlacement,
  sealDepositWith,
  type DepositTell,
  type SealDepositInput,
} from "@/data/crypto/v2/deposit";
import {
  deliveryKeyFromSecrets,
  DeliveryKeyMismatchError,
  type DeliveryKeyPair,
} from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_MAX_CLASSES,
} from "@/data/crypto/v2/wireSizes.gen";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import {
  hkdfSha256,
  mlkem768EncapsulateDerand,
  secretboxSeal,
  sha256,
  x25519PublicKey,
  x25519SharedSecret,
} from "@/data/crypto/core";

const FILE = path.join(__dirname, "..", "vectors", "deposit.json");
const MAILBOX = "0123456789abcdef0123456789abcdef";
const OTHER_MAILBOX = "fedcba9876543210fedcba9876543210";
const SENDER = "11111111-1111-4111-8111-111111111111";
/** The longest device id: the worst case of every size. */
const DEVICE = "d".repeat(64);

const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

interface RecipientWire {
  x25519_secret: string;
  x25519_pub: string;
  mlkem_seed: string;
  mlkem_pub: string;
}

function recipientOf(xByte: number, mByte: number): DeliveryKeyPair {
  return deliveryKeyFromSecrets(1, fill(32, xByte), fill(64, mByte));
}

function recipientWire(r: DeliveryKeyPair): RecipientWire {
  return {
    x25519_secret: toHex(r.x25519Secret),
    x25519_pub: toHex(r.x25519Pub),
    mlkem_seed: toHex(r.mlkemSeed),
    mlkem_pub: toHex(r.mlkemPub),
  };
}

function recipientFrom(w: RecipientWire): DeliveryKeyPair {
  const pair = deliveryKeyFromSecrets(1, fromHex(w.x25519_secret), fromHex(w.mlkem_seed));
  expect(toHex(pair.x25519Pub)).toBe(w.x25519_pub);
  expect(toHex(pair.mlkemPub)).toBe(w.mlkem_pub);
  return pair;
}

/** A reply door as the gateway mints one: `base64url(claims)` "." `base64url(mac)`. */
const REPLY_DOOR =
  "eyJ2IjoxLCJucyI6ImFuY2hhdC12MSIsImZuIjoicnBjLXJvdXRlciJ9.c2lnbmF0dXJlLW9mLXRoZS1kb29y";

/** A body that opens as its kind says: the envelope byte, then a pattern. */
function bodyFor(kind: number, length: number): Uint8Array {
  if (kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
    // The reply door beside a handshake envelope.
    return introHandshakeBody(REPLY_DOOR, bodyFor(DEPOSIT_KIND.HANDSHAKE, length));
  }
  if (kind === DEPOSIT_KIND.GROUP) {
    // A group payload is a JSON object (`{`), then a pattern; the extension slot rides beside it.
    const payload = new Uint8Array(Math.max(1, length - 8 - 12));
    payload[0] = 0x7b;
    for (let i = 1; i < payload.length; i++) payload[i] = (i * 7 + kind) & 0xff;
    return groupDepositBody(payload, fill(12, 0x33));
  }
  const envelope = kind === DEPOSIT_KIND.DECOY ? null : kind & 0x0f;
  if (envelope === null) return new Uint8Array(0);
  const b = new Uint8Array(length);
  b[0] = envelope;
  for (let i = 1; i < length; i++) b[i] = (i * 7 + kind) & 0xff;
  return b;
}

/** Bytes a D of `bodyLength` takes, with the worst-case hint and the framed tell. */
const D_OVERHEAD = 1 + (4 + SENDER.length) + (4 + DEVICE.length) + 4 + (4 + 1);

interface SealCase {
  name: string;
  suite: number;
  class_bytes: number;
  recipient: RecipientWire;
  eph_x25519_secret: string;
  mlkem_encaps_m: string;
  nonce: string;
  mailbox_id: string;
  kind: number;
  sender_user_id: string;
  sender_device_id: string;
  /** What the deposit tells (`DEPOSIT_TELL`): the one byte of D's fourth field. */
  tell: number;
  /** The body, hex — or for the size edges, a length the pattern of `bodyFor` fills. */
  body?: string;
  body_pattern_length?: number;
  expect: {
    key_id: string;
    info: string;
    key: string;
    k: number;
    /** Omitted for the largest case; its SHA-256 is always there. */
    deposit?: string;
    deposit_sha256: string;
  };
}

interface Vectors {
  constants: {
    wire_version: number;
    header_bytes: number;
    class_bytes: number;
    max_classes: number;
  };
  seal: SealCase[];
  open_refusals: Array<{
    name: string;
    deposit: string;
    recipient: RecipientWire;
    mailbox_id: string;
    refusal: string;
  }>;
  framing: Array<{ name: string; blob: string; expect: string; k?: number; reason?: string }>;
  /** Which event an opened deposit of each kind may carry. */
  placement: Array<{ kind: number; event: string; expect: "ok" | "DEPOSIT_KIND_MISPLACED" }>;
  /** Which kind a deposit through each kind of door may be. */
  door_placement: Array<{
    kind: number;
    door_kind: "contact" | "intro" | "qr";
    expect: "ok" | "DEPOSIT_KIND_MISPLACED";
  }>;
}

function inputOf(c: SealCase, r: DeliveryKeyPair): SealDepositInput {
  const body =
    c.body !== undefined ? fromHex(c.body) : bodyFor(c.kind, c.body_pattern_length as number);
  return {
    suite: c.suite,
    mailboxId: c.mailbox_id,
    recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
    kind: c.kind,
    senderUserId: c.sender_user_id,
    senderDeviceId: c.sender_device_id,
    body,
    tell: c.tell as DepositTell,
  };
}

/** The KDF, written out from the primitives: what the vectors' `info` and `key` say. */
function kdf(
  r: DeliveryKeyPair,
  ephSecret: Uint8Array,
  m: Uint8Array,
  mailbox: string,
  suite = 1,
): { info: Uint8Array; key: Uint8Array; ephPub: Uint8Array; ct: Uint8Array } {
  const ephPub = x25519PublicKey(ephSecret);
  const xSs = x25519SharedSecret(ephSecret, r.x25519Pub);
  const enc = mlkem768EncapsulateDerand(r.mlkemPub, m);
  const info = depositInfo({
    suite,
    keyId: r.keyId,
    ephPub,
    mlkemCt: enc.cipherText,
    mailboxId: mailbox,
    recipientX25519Pub: r.x25519Pub,
    recipientMlkemPub: r.mlkemPub,
  });
  const key = hkdfSha256(canonicalBytes([xSs, enc.sharedSecret]), new Uint8Array(0), info, 32);
  return { info, key, ephPub, ct: enc.cipherText };
}

/**
 * A deposit around ANY plaintext, sealed correctly: how the refusals of a box
 * that opens (the pad, the kind, the hint) are produced. The KDF is the one above.
 */
function rawSeal(r: DeliveryKeyPair, plaintext: Uint8Array, seed: number): Uint8Array {
  const eph = fill(32, seed);
  const nonce = fill(24, seed + 1);
  const { key, ephPub, ct } = kdf(r, eph, fill(32, seed + 2), MAILBOX);
  const box = secretboxSeal(key, nonce, plaintext);
  const out = new Uint8Array(DEPOSIT_HEADER_BYTES + box.length);
  out[0] = DEPOSIT_WIRE_VERSION;
  out[1] = 1;
  out.set(r.keyId, 2);
  out.set(ephPub, 6);
  out.set(ct, 38);
  out.set(nonce, 1126);
  out.set(box, DEPOSIT_HEADER_BYTES);
  return out;
}

/** `u32be(len(D)) ‖ D ‖ zeros` at `k` classes, with `edit` applied to the whole. */
function plaintextOf(d: Uint8Array, k: number, edit?: (p: Uint8Array) => void): Uint8Array {
  const p = new Uint8Array(depositPlaintextBytes(k));
  new DataView(p.buffer).setUint32(0, d.length);
  p.set(d, 4);
  edit?.(p);
  return p;
}

/** `kind(1) ‖ canonical(fields)`: a D of ANY shape, for the refusals of its framing. */
function dRaw(kind: number, fields: Array<string | Uint8Array>): Uint8Array {
  const framed = canonicalBytes(fields);
  const d = new Uint8Array(1 + framed.length);
  d[0] = kind;
  d.set(framed, 1);
  return d;
}

/** A D of the wire's shape; `tell` is the field's bytes, so a refusal can make it any length. */
function dOf(
  kind: number,
  user: string,
  device: string,
  body: Uint8Array,
  tell: Uint8Array = Uint8Array.of(DEPOSIT_TELL.NOTHING),
): Uint8Array {
  return dRaw(kind, [user, device, body, tell]);
}

function build(): Vectors {
  const r = recipientOf(0x41, 0x42);
  const seal: SealCase[] = [];
  const add = (
    name: string,
    kind: number,
    tell: DepositTell,
    bodyLength: number,
    i: number,
    inline: boolean,
  ) => {
    const eph = fill(32, 0x51 + i);
    const m = fill(32, 0x61 + i);
    const nonce = fill(24, 0x71 + i);
    const body = bodyFor(kind, bodyLength);
    const c: SealCase = {
      name,
      suite: 1,
      class_bytes: DEPOSIT_CLASS_BYTES,
      recipient: recipientWire(r),
      eph_x25519_secret: toHex(eph),
      mlkem_encaps_m: toHex(m),
      nonce: toHex(nonce),
      mailbox_id: MAILBOX,
      kind,
      sender_user_id: kind === DEPOSIT_KIND.DECOY ? "" : SENDER,
      sender_device_id: kind === DEPOSIT_KIND.DECOY ? "" : DEVICE,
      tell,
      ...(inline ? { body: toHex(body) } : { body_pattern_length: bodyLength }),
      expect: { key_id: "", info: "", key: "", k: 0, deposit_sha256: "" },
    };
    const deposit = sealDepositWith(inputOf(c, r), {
      ephX25519Secret: eph,
      mlkemEncapsM: m,
      nonce,
    });
    const { info, key } = kdf(r, eph, m, MAILBOX);
    c.expect = {
      key_id: toHex(r.keyId),
      info: toHex(info),
      key: toHex(key),
      k: deposit.length / DEPOSIT_CLASS_BYTES,
      ...(deposit.length <= 2 * DEPOSIT_CLASS_BYTES ? { deposit: toBase64(deposit) } : {}),
      deposit_sha256: toHex(sha256(deposit)),
    };
    seal.push(c);
    return deposit;
  };
  // Each case tells what a deposit of its kind may truly carry: a message, a
  // control (nothing), a request (only ever an intro handshake), an accept.
  const kinds: Array<[string, number, DepositTell]> = [
    ["message ratchet", DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.MESSAGE],
    ["message confirm", DEPOSIT_KIND.CONFIRM, DEPOSIT_TELL.NOTHING],
    ["message handshake", DEPOSIT_KIND.HANDSHAKE, DEPOSIT_TELL.MESSAGE],
    ["call ratchet", DEPOSIT_KIND.CALL_RATCHET, DEPOSIT_TELL.NOTHING],
    ["call confirm", DEPOSIT_KIND.CALL_CONFIRM, DEPOSIT_TELL.NOTHING],
    ["call handshake", DEPOSIT_KIND.CALL_HANDSHAKE, DEPOSIT_TELL.NOTHING],
  ];
  kinds.forEach(([name, kind, tell], i) => add(name, kind, tell, 600 + i, i, true));
  add("decoy", DEPOSIT_KIND.DECOY, DEPOSIT_TELL.NOTHING, 0, 6, true);
  // The class edges: D exactly fills one class, then one byte past it, then the most.
  const edge1 = depositPlaintextBytes(1) - 4 - D_OVERHEAD;
  const k1 = add("k = 1 at its edge", DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.MESSAGE, edge1, 7, false);
  const k2 = add(
    "k = 2 one byte past",
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.MESSAGE,
    edge1 + 1,
    8,
    false,
  );
  add(
    "k = K_MAX at its edge",
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.MESSAGE,
    depositPlaintextBytes(DEPOSIT_MAX_CLASSES) - 4 - D_OVERHEAD,
    9,
    false,
  );
  // Appended after the first cases, with seeds of its own, so theirs keep their bytes.
  add("intro handshake", DEPOSIT_KIND.INTRO_HANDSHAKE, DEPOSIT_TELL.REQUEST, 600, 10, true);
  // Wire 2: the two tells no case above carries on a contact's ratchet.
  add("a ratchet that tells an accept", DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.ACCEPT, 600, 11, true);
  add("a ratchet that tells nothing", DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.NOTHING, 600, 12, true);
  // Wire 2, PIN added with a seed of its own: the earlier cases keep their bytes.
  add("a ratchet that tells a pin", DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.PIN, 600, 13, true);

  // Group deposits, seeds of their own: every earlier case keeps its bytes. A group
  // content deposit (0x20) tells a message or a mention; an invitation rides a
  // pairwise ratchet.
  add(
    "a group deposit that tells a message",
    DEPOSIT_KIND.GROUP,
    DEPOSIT_TELL.MESSAGE,
    600,
    14,
    true,
  );
  add(
    "a group deposit that tells a mention",
    DEPOSIT_KIND.GROUP,
    DEPOSIT_TELL.MENTION,
    600,
    15,
    true,
  );
  add(
    "a group deposit that tells nothing",
    DEPOSIT_KIND.GROUP,
    DEPOSIT_TELL.NOTHING,
    600,
    17,
    true,
  );
  add(
    "a ratchet that tells an invitation",
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.INVITATION,
    600,
    16,
    true,
  );

  const ok = fromBase64(seal[0].expect.deposit as string);
  const edited = (edit: (b: Uint8Array) => void) => {
    const b = ok.slice();
    edit(b);
    return toBase64(b);
  };
  const body = bodyFor(DEPOSIT_KIND.RATCHET, 40);
  const good = dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body);
  const refusal = (name: string, deposit: string, why: string, mailbox = MAILBOX) => ({
    name,
    deposit,
    recipient: recipientWire(r),
    mailbox_id: mailbox,
    refusal: why,
  });
  const open_refusals = [
    refusal("another mailbox", toBase64(ok), "DEPOSIT_UNOPENABLE", OTHER_MAILBOX),
    refusal(
      "another key id",
      edited(b => (b[2] ^= 1)),
      "DEPOSIT_KEY_UNKNOWN",
    ),
    refusal(
      "a flipped tag",
      edited(b => (b[DEPOSIT_HEADER_BYTES] ^= 1)),
      "DEPOSIT_UNOPENABLE",
    ),
    refusal(
      "version 1 (the wire before the tell)",
      edited(b => (b[0] = 1)),
      "DEPOSIT_MALFORMED:version",
    ),
    refusal(
      "version 3",
      edited(b => (b[0] = 3)),
      "DEPOSIT_MALFORMED:version",
    ),
    refusal(
      "suite 0",
      edited(b => (b[1] = 0)),
      "no_suite",
    ),
    refusal(
      "suite 9",
      edited(b => (b[1] = 9)),
      "unsupported_suite",
    ),
    refusal(
      "a degenerate ephemeral key (all zeros)",
      edited(b => b.fill(0, 6, 38)),
      "DEPOSIT_UNOPENABLE",
    ),
    refusal(
      "a non-zero pad byte",
      toBase64(
        rawSeal(
          r,
          plaintextOf(good, 1, p => (p[p.length - 1] = 1)),
          0x81,
        ),
      ),
      "pad-not-zero",
    ),
    refusal(
      "a length past the plaintext",
      toBase64(
        rawSeal(
          r,
          plaintextOf(good, 1, p => new DataView(p.buffer).setUint32(0, p.length)),
          0x82,
        ),
      ),
      "pad-length",
    ),
    refusal("a non-minimal k", toBase64(rawSeal(r, plaintextOf(good, 2), 0x83)), "pad-class"),
    refusal(
      "kind 0x01 (the retired bootstrap)",
      toBase64(rawSeal(r, plaintextOf(dOf(0x01, SENDER, DEVICE, body), 1), 0x84)),
      "DEPOSIT_KIND_UNKNOWN",
    ),
    refusal(
      "kind 0x20 carrying a bare envelope, not a group body",
      toBase64(rawSeal(r, plaintextOf(dOf(0x20, SENDER, DEVICE, body), 1), 0x85)),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "kind 0x20 whose payload is not a JSON object",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(0x20, SENDER, DEVICE, canonicalBytes([Uint8Array.of(0x02, 1, 2), fill(4, 1)])),
            1,
          ),
          0x93,
        ),
      ),
      "DEPOSIT_KIND_MISMATCH",
    ),
    refusal(
      "kind 0x20 with a third field",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(
              0x20,
              SENDER,
              DEVICE,
              canonicalBytes([Uint8Array.of(0x7b), fill(4, 1), fill(1, 1)]),
            ),
            1,
          ),
          0x94,
        ),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "kind 0x00",
      toBase64(rawSeal(r, plaintextOf(dOf(0x00, SENDER, DEVICE, body), 1), 0x86)),
      "DEPOSIT_KIND_UNKNOWN",
    ),
    refusal(
      "a ratchet kind carrying a handshake envelope",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, bodyFor(DEPOSIT_KIND.HANDSHAKE, 40)),
            1,
          ),
          0x87,
        ),
      ),
      "DEPOSIT_KIND_MISMATCH",
    ),
    refusal(
      "a user id that is not one",
      toBase64(
        rawSeal(r, plaintextOf(dOf(DEPOSIT_KIND.RATCHET, "not-a-user-id", DEVICE, body), 1), 0x88),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "an intro handshake carrying a ratchet envelope",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(
              DEPOSIT_KIND.INTRO_HANDSHAKE,
              SENDER,
              DEVICE,
              canonicalBytes([REPLY_DOOR, bodyFor(DEPOSIT_KIND.RATCHET, 40)]),
            ),
            1,
          ),
          0x8a,
        ),
      ),
      "DEPOSIT_KIND_MISMATCH",
    ),
    refusal(
      "an intro handshake whose reply door is not a door token",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(
              DEPOSIT_KIND.INTRO_HANDSHAKE,
              SENDER,
              DEVICE,
              canonicalBytes(["not a token", bodyFor(DEPOSIT_KIND.HANDSHAKE, 40)]),
            ),
            1,
          ),
          0x8b,
        ),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "an intro handshake with a field past the envelope",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(
              DEPOSIT_KIND.INTRO_HANDSHAKE,
              SENDER,
              DEVICE,
              canonicalBytes([REPLY_DOOR, bodyFor(DEPOSIT_KIND.HANDSHAKE, 40), "more"]),
            ),
            1,
          ),
          0x8c,
        ),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "a decoy that names a sender",
      toBase64(
        rawSeal(r, plaintextOf(dOf(DEPOSIT_KIND.DECOY, SENDER, "", new Uint8Array(0)), 1), 0x89),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    // Wire 2: the fourth field, exactly one byte of a known tell.
    refusal(
      "three fields (the version-1 plaintext, no tell)",
      toBase64(
        rawSeal(r, plaintextOf(dRaw(DEPOSIT_KIND.RATCHET, [SENDER, DEVICE, body]), 1), 0x8d),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "a field past the tell",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dRaw(DEPOSIT_KIND.RATCHET, [
              SENDER,
              DEVICE,
              body,
              Uint8Array.of(DEPOSIT_TELL.MESSAGE),
              "more",
            ]),
            1,
          ),
          0x8e,
        ),
      ),
      "DEPOSIT_HINT_MALFORMED",
    ),
    refusal(
      "a tell of no bytes",
      toBase64(
        rawSeal(
          r,
          plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, new Uint8Array(0)), 1),
          0x8f,
        ),
      ),
      "DEPOSIT_TELL_UNKNOWN",
    ),
    refusal(
      "a tell of two bytes",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(DEPOSIT_TELL.MESSAGE, 0)),
            1,
          ),
          0x90,
        ),
      ),
      "DEPOSIT_TELL_UNKNOWN",
    ),
    refusal(
      "tell 0x07 (one past the known)",
      toBase64(
        rawSeal(
          r,
          plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(0x07)), 1),
          0x91,
        ),
      ),
      "DEPOSIT_TELL_UNKNOWN",
    ),
    refusal(
      "tell 0xff",
      toBase64(
        rawSeal(
          r,
          plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(0xff)), 1),
          0x92,
        ),
      ),
      "DEPOSIT_TELL_UNKNOWN",
    ),
    refusal(
      "a decoy that tells a message",
      toBase64(
        rawSeal(
          r,
          plaintextOf(
            dOf(DEPOSIT_KIND.DECOY, "", "", new Uint8Array(0), Uint8Array.of(DEPOSIT_TELL.MESSAGE)),
            1,
          ),
          0x93,
        ),
      ),
      "DEPOSIT_TELL_UNKNOWN",
    ),
  ];

  const header = (k: number, version = DEPOSIT_WIRE_VERSION, suite = 1) => {
    const b = new Uint8Array(k * DEPOSIT_CLASS_BYTES);
    b[0] = version;
    b[1] = suite;
    return toBase64(b);
  };
  const framing = [
    { name: "k = 1", blob: toBase64(k1), expect: "ok", k: 1 },
    { name: "k = 2", blob: toBase64(k2), expect: "ok", k: 2 },
    {
      name: "one byte short of a class",
      blob: toBase64(k1.slice(0, -1)),
      expect: "DEPOSIT_MALFORMED",
      reason: "size",
    },
    { name: "empty", blob: "", expect: "DEPOSIT_MALFORMED", reason: "size" },
    {
      name: "K_MAX + 1 classes",
      blob: header(DEPOSIT_MAX_CLASSES + 1),
      expect: "DEPOSIT_MALFORMED",
      reason: "size",
    },
    {
      name: "version 1 (the wire before the tell)",
      blob: header(1, 1),
      expect: "DEPOSIT_MALFORMED",
      reason: "version",
    },
    { name: "version 3", blob: header(1, 3), expect: "DEPOSIT_MALFORMED", reason: "version" },
    { name: "version 0", blob: header(1, 0), expect: "DEPOSIT_MALFORMED", reason: "version" },
    {
      name: "suite 0",
      blob: header(1, DEPOSIT_WIRE_VERSION, 0),
      expect: "VALIDATION_FAILED",
      reason: "no_suite",
    },
    {
      name: "suite 9",
      blob: header(1, DEPOSIT_WIRE_VERSION, 9),
      expect: "VALIDATION_FAILED",
      reason: "unsupported_suite",
    },
  ];

  return {
    constants: {
      wire_version: DEPOSIT_WIRE_VERSION,
      header_bytes: DEPOSIT_HEADER_BYTES,
      class_bytes: DEPOSIT_CLASS_BYTES,
      max_classes: DEPOSIT_MAX_CLASSES,
    },
    seal,
    open_refusals,
    framing,
    placement: [
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, event: "dm.request", expect: "ok" },
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, event: "door.handover", expect: "ok" },
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, event: "profile.grant", expect: "ok" },
      {
        kind: DEPOSIT_KIND.INTRO_HANDSHAKE,
        event: "profile.want",
        expect: "DEPOSIT_KIND_MISPLACED",
      },
      {
        kind: DEPOSIT_KIND.INTRO_HANDSHAKE,
        event: "message.new",
        expect: "DEPOSIT_KIND_MISPLACED",
      },
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, event: "dm.accept", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.HANDSHAKE, event: "dm.request", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.RATCHET, event: "dm.request", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.RATCHET, event: "door.handover", expect: "ok" },
      { kind: DEPOSIT_KIND.RATCHET, event: "message.new", expect: "ok" },
      { kind: DEPOSIT_KIND.HANDSHAKE, event: "message.new", expect: "ok" },
      { kind: DEPOSIT_KIND.CONFIRM, event: "session.confirm", expect: "ok" },
      // A group's content comes as 0x20 and nothing else does; its pairwise
      // controls ride a ratchet like any control.
      { kind: DEPOSIT_KIND.GROUP, event: "group.message.new", expect: "ok" },
      { kind: DEPOSIT_KIND.GROUP, event: "group.receipt", expect: "ok" },
      { kind: DEPOSIT_KIND.GROUP, event: "message.new", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.RATCHET, event: "group.message.new", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.RATCHET, event: "group.invite", expect: "ok" },
      { kind: DEPOSIT_KIND.RATCHET, event: "group.sender-key", expect: "ok" },
    ],
    door_placement: [
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, door_kind: "intro", expect: "ok" },
      { kind: DEPOSIT_KIND.INTRO_HANDSHAKE, door_kind: "qr", expect: "ok" },
      {
        kind: DEPOSIT_KIND.INTRO_HANDSHAKE,
        door_kind: "contact",
        expect: "DEPOSIT_KIND_MISPLACED",
      },
      { kind: DEPOSIT_KIND.RATCHET, door_kind: "contact", expect: "ok" },
      { kind: DEPOSIT_KIND.HANDSHAKE, door_kind: "contact", expect: "ok" },
      { kind: DEPOSIT_KIND.RATCHET, door_kind: "intro", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.HANDSHAKE, door_kind: "qr", expect: "DEPOSIT_KIND_MISPLACED" },
      { kind: DEPOSIT_KIND.GROUP, door_kind: "contact", expect: "ok" },
      { kind: DEPOSIT_KIND.GROUP, door_kind: "intro", expect: "DEPOSIT_KIND_MISPLACED" },
    ],
  };
}

if (process.env.WRITE_DEPOSIT_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: Vectors = JSON.parse(fs.readFileSync(FILE, "utf8"));

/** The name a refusal travels under, as the vectors spell it. */
function refusalName(err: unknown): string {
  if (err instanceof DepositError) return err.reason ? `${err.code}:${err.reason}` : err.code;
  if (err instanceof DepositPadError) return err.reason;
  if (err instanceof MissingSuiteError) return "no_suite";
  if (err instanceof UnsupportedSuiteError) return "unsupported_suite";
  throw err;
}

describe("deposit wire constants", () => {
  it("match the facts file", () => {
    expect(vectors.constants).toEqual({
      wire_version: DEPOSIT_WIRE_VERSION,
      header_bytes: 1150,
      class_bytes: DEPOSIT_CLASS_BYTES,
      max_classes: DEPOSIT_MAX_CLASSES,
    });
    // MUTATION: the version left at 1 with the tell added — a version-1 reader
    // refuses the new plaintext as malformed instead of by its version.
    expect(DEPOSIT_WIRE_VERSION).toBe(2);
    expect(DEPOSIT_HEADER_BYTES).toBe(1 + 1 + 4 + 32 + 1088 + 24);
  });
});

describe("seal vectors", () => {
  it("cover every kind, both class edges and K_MAX", () => {
    const kinds = new Set(vectors.seal.map(c => c.kind));
    for (const k of [0x02, 0x03, 0x04, 0x05, 0x12, 0x13, 0x14, 0x20, 0x7f]) {
      expect(kinds.has(k)).toBe(true);
    }
    const edges = vectors.seal.map(c => c.expect.k);
    expect(edges).toContain(2);
    expect(edges).toContain(DEPOSIT_MAX_CLASSES);
    // MUTATION: a tell no vector seals — the second reader (Rust) never pins its byte.
    expect([...new Set(vectors.seal.map(c => c.tell))].sort()).toEqual(
      Object.values(DEPOSIT_TELL).sort(),
    );
  });

  it.each(vectors.seal)("seals and opens: $name", c => {
    const r = recipientFrom(c.recipient);
    const input = inputOf(c, r);
    // MUTATION: any field moved in the HKDF info, or the ikm framing changed —
    // the info and key no longer match, here and in the Rust reader.
    const deposit = sealDepositWith(input, {
      ephX25519Secret: fromHex(c.eph_x25519_secret),
      mlkemEncapsM: fromHex(c.mlkem_encaps_m),
      nonce: fromHex(c.nonce),
    });
    const { info, key } = kdf(
      r,
      fromHex(c.eph_x25519_secret),
      fromHex(c.mlkem_encaps_m),
      c.mailbox_id,
    );
    expect(toHex(info)).toBe(c.expect.info);
    expect(toHex(key)).toBe(c.expect.key);
    expect(toHex(r.keyId)).toBe(c.expect.key_id);
    expect(toHex(deposit.slice(2, 6))).toBe(c.expect.key_id);
    expect(deposit.length).toBe(c.expect.k * DEPOSIT_CLASS_BYTES);
    expect(toHex(sha256(deposit))).toBe(c.expect.deposit_sha256);
    if (c.expect.deposit) expect(toBase64(deposit)).toBe(c.expect.deposit);
    const opened = openDeposit(deposit, c.mailbox_id, { current: r, previous: null });
    expect(opened.kind).toBe(c.kind);
    expect(opened.senderUserId).toBe(c.sender_user_id);
    expect(opened.senderDeviceId).toBe(c.sender_device_id);
    expect(toHex(opened.body)).toBe(toHex(input.body));
    // MUTATION: the opener answers a constant tell, or the sealer drops the
    // field — a case's tell no longer comes back.
    expect(opened.tell).toBe(c.tell);
  });

  it("k is the smallest number of classes that fits", () => {
    // MUTATION: `4 + dataBytes <= T` written `<` — the edge case takes k = 2.
    const edge = vectors.seal.find(c => c.name === "k = 1 at its edge") as SealCase;
    const past = vectors.seal.find(c => c.name === "k = 2 one byte past") as SealCase;
    expect(edge.expect.k).toBe(1);
    expect(past.expect.k).toBe(2);
    expect(depositClassesFor(depositPlaintextBytes(1) - 4)).toBe(1);
    expect(depositClassesFor(depositPlaintextBytes(1) - 3)).toBe(2);
  });

  it("opens with the previous delivery key, and refuses a key it does not hold", () => {
    const c = vectors.seal[0];
    const r = recipientFrom(c.recipient);
    const deposit = fromBase64(c.expect.deposit as string);
    const other = recipientOf(0x43, 0x44);
    // MUTATION: `keyFor` reads only `current` — a deposit sealed to the key a
    // renewal superseded is lost for the whole retention.
    expect(openDeposit(deposit, c.mailbox_id, { current: other, previous: r }).kind).toBe(c.kind);
    expect(() => openDeposit(deposit, c.mailbox_id, { current: other, previous: null })).toThrow(
      expect.objectContaining({ code: "DEPOSIT_KEY_UNKNOWN" }),
    );
  });
});

describe("the intro handshake", () => {
  it("opens to its reply door and its handshake envelope", () => {
    const c = vectors.seal.find(v => v.kind === DEPOSIT_KIND.INTRO_HANDSHAKE) as SealCase;
    const r = recipientFrom(c.recipient);
    const opened = openDeposit(fromBase64(c.expect.deposit as string), c.mailbox_id, {
      current: r,
      previous: null,
    });
    // MUTATION: the body of a 0x05 read as a bare envelope — the reply door is
    // lost and the envelope byte is the canonical length prefix.
    const body = readIntroHandshakeBody(opened.body);
    expect(body.replyDoorToken).toBe(REPLY_DOOR);
    expect(body.envelope[0]).toBe(4);
  });

  it("is sealed only around a handshake envelope", () => {
    // MUTATION: `introHandshakeBody` skips its own read — a ratchet envelope is
    // sealed as a 0x05 and refused by every opener.
    expect(() => introHandshakeBody(REPLY_DOOR, bodyFor(DEPOSIT_KIND.RATCHET, 10))).toThrow(
      expect.objectContaining({ code: "DEPOSIT_KIND_MISMATCH" }),
    );
    expect(() => introHandshakeBody("x".repeat(10), bodyFor(DEPOSIT_KIND.HANDSHAKE, 10))).toThrow(
      expect.objectContaining({ code: "DEPOSIT_HINT_MALFORMED" }),
    );
    expect(() =>
      introHandshakeBody(`a.${"b".repeat(2047)}`, bodyFor(DEPOSIT_KIND.HANDSHAKE, 10)),
    ).toThrow(expect.objectContaining({ code: "DEPOSIT_HINT_MALFORMED" }));
  });

  it.each(vectors.placement)("kind $kind carrying $event → $expect", c => {
    let caught: unknown = null;
    try {
      requireDepositPlacement(c.kind, c.event);
    } catch (err) {
      caught = err;
    }
    // MUTATION: a 0x05 allowed to carry any event, or a request taken from a
    // contact's ratchet — the placement case of that event flips.
    expect(caught === null ? "ok" : refusalName(caught)).toBe(c.expect);
  });
});

describe("the door a deposit came through", () => {
  it.each(vectors.door_placement)("kind $kind through a $door_kind door → $expect", c => {
    let caught: unknown = null;
    try {
      requireDoorPlacement(c.kind, c.door_kind);
    } catch (err) {
      caught = err;
    }
    // MUTATION: the rule judged one way only — a 0x05 through a contact door, or
    // a ratchet message through a stranger's door, is opened.
    expect(caught === null ? "ok" : refusalName(caught)).toBe(c.expect);
  });
});

describe("the group deposit body", () => {
  const payload = new TextEncoder().encode('{"type":"group","v":6}');

  it("is canonical(payload, extensions), read back exactly", () => {
    const ext = fill(9, 7);
    const body = groupDepositBody(payload, ext);
    const read = readGroupDepositBody(body);
    expect(toHex(read.payload)).toBe(toHex(payload));
    expect(toHex(read.extensions)).toBe(toHex(ext));
    expect(toHex(body)).toBe(toHex(canonicalBytes([payload, ext])));
  });

  it("seals as 0x20 and opens with its tell, the sender hint believed by nothing yet", () => {
    const r = recipientOf(0x41, 0x42);
    const body = groupDepositBody(payload, fill(5, 1));
    const rnd = { ephX25519Secret: fill(32, 1), mlkemEncapsM: fill(32, 2), nonce: fill(24, 3) };
    const opened = openDeposit(
      sealDepositWith(
        {
          suite: 1,
          mailboxId: MAILBOX,
          recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
          kind: DEPOSIT_KIND.GROUP,
          senderUserId: SENDER,
          senderDeviceId: DEVICE,
          body,
          tell: DEPOSIT_TELL.MENTION,
        },
        rnd,
      ),
      MAILBOX,
      { current: r, previous: null },
    );
    expect(opened.kind).toBe(DEPOSIT_KIND.GROUP);
    expect(opened.tell).toBe(DEPOSIT_TELL.MENTION);
    expect(toHex(opened.body)).toBe(toHex(body));
  });

  it.each([
    [
      "no payload",
      canonicalBytes([new Uint8Array(0), new Uint8Array(0)]),
      "DEPOSIT_HINT_MALFORMED",
    ],
    ["one field", canonicalBytes([payload]), "DEPOSIT_HINT_MALFORMED"],
    ["three fields", canonicalBytes([payload, fill(1, 1), fill(1, 1)]), "DEPOSIT_HINT_MALFORMED"],
    // MUTATION: the `{` check dropped — a bare envelope passes as a group payload.
    [
      "a payload that is no JSON object",
      canonicalBytes([fill(3, 2), fill(1, 1)]),
      "DEPOSIT_KIND_MISMATCH",
    ],
  ])("refuses %s, by name", (_n, body, code) => {
    expect(() => readGroupDepositBody(body)).toThrow(expect.objectContaining({ code }));
  });

  it("a group event arrives as 0x20 and nothing else does (placement)", () => {
    // MUTATION: the placement rule one way only — a pairwise ratchet carries a
    // group's content, claiming its voice without its chain.
    expect(() => requireDepositPlacement(DEPOSIT_KIND.GROUP, "group.message.new")).not.toThrow();
    expect(() => requireDepositPlacement(DEPOSIT_KIND.RATCHET, "group.message.new")).toThrow(
      expect.objectContaining({ code: "DEPOSIT_KIND_MISPLACED" }),
    );
    expect(() => requireDepositPlacement(DEPOSIT_KIND.GROUP, "message.new")).toThrow(
      expect.objectContaining({ code: "DEPOSIT_KIND_MISPLACED" }),
    );
    expect(() => requireDepositPlacement(DEPOSIT_KIND.RATCHET, "group.invite")).not.toThrow();
  });

  it("a group deposit goes through a contact door only", () => {
    expect(() => requireDoorPlacement(DEPOSIT_KIND.GROUP, "contact")).not.toThrow();
    expect(() => requireDoorPlacement(DEPOSIT_KIND.GROUP, "qr")).toThrow(
      expect.objectContaining({ code: "DEPOSIT_KIND_MISPLACED" }),
    );
  });
});

describe("open refusals, each by name", () => {
  it.each(vectors.open_refusals)("$name → $refusal", c => {
    const r = recipientFrom(c.recipient);
    let caught: unknown = null;
    try {
      openDeposit(fromBase64(c.deposit), c.mailbox_id, { current: r, previous: null });
    } catch (err) {
      caught = err;
    }
    // MUTATION: drop any one check of `openDeposit` / `readPlaintext` — its case
    // opens, or is refused under another name.
    expect(caught).not.toBeNull();
    expect(refusalName(caught)).toBe(c.refusal);
  });
});

describe("the tell (wire 2)", () => {
  const r = recipientOf(0x41, 0x42);
  const ring = { current: r, previous: null };
  const rnd = { ephX25519Secret: fill(32, 1), mlkemEncapsM: fill(32, 2), nonce: fill(24, 3) };
  const input = (over: Partial<SealDepositInput> = {}): SealDepositInput => ({
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
    kind: DEPOSIT_KIND.RATCHET,
    senderUserId: SENDER,
    senderDeviceId: DEVICE,
    body: bodyFor(DEPOSIT_KIND.RATCHET, 40),
    tell: DEPOSIT_TELL.NOTHING,
    ...over,
  });
  const decoy = (tell: number): SealDepositInput =>
    input({
      kind: DEPOSIT_KIND.DECOY,
      senderUserId: "",
      senderDeviceId: "",
      body: new Uint8Array(0),
      tell: tell as DepositTell,
    });
  const openRaw = (d: Uint8Array) =>
    openDeposit(rawSeal(r, plaintextOf(d, 1), 0x21), MAILBOX, ring);

  it("is these seven values and no other", () => {
    // MUTATION: a value renumbered — every device already installed reads another tell.
    expect(DEPOSIT_TELL).toEqual({
      NOTHING: 0x00,
      MESSAGE: 0x01,
      REQUEST: 0x02,
      ACCEPT: 0x03,
      PIN: 0x04,
      // A mention rings in a muted group; an invitation is told.
      MENTION: 0x05,
      INVITATION: 0x06,
    });
  });

  it.each(Object.entries(DEPOSIT_TELL))(
    "a round trip returns the tell sealed: %s",
    (_name, tell) => {
      const opened = openDeposit(sealDepositWith(input({ tell }), rnd), MAILBOX, ring);
      // MUTATION: the sealer writes a constant, or the opener reads another field.
      expect(opened.tell).toBe(tell);
      // The tell changes nothing else of what opens.
      expect(opened.kind).toBe(DEPOSIT_KIND.RATCHET);
      expect(toHex(opened.body)).toBe(toHex(bodyFor(DEPOSIT_KIND.RATCHET, 40)));
    },
  );

  it("is one byte in the fourth field of D, inside the seal", () => {
    const body = bodyFor(DEPOSIT_KIND.RATCHET, 40);
    const crafted = dOf(
      DEPOSIT_KIND.RATCHET,
      SENDER,
      DEVICE,
      body,
      Uint8Array.of(DEPOSIT_TELL.ACCEPT),
    );
    // MUTATION: the tell framed otherwise (a number field, a trailing byte) —
    // the plaintext written out here from the spec no longer opens to it.
    expect(openRaw(crafted)).toMatchObject({
      kind: DEPOSIT_KIND.RATCHET,
      tell: DEPOSIT_TELL.ACCEPT,
    });
    // Outside the seal two deposits that differ only in their tell have one size.
    const sizes = Object.values(DEPOSIT_TELL).map(
      tell => sealDepositWith(input({ tell }), rnd).length,
    );
    expect(new Set(sizes)).toEqual(new Set([DEPOSIT_CLASS_BYTES]));
  });

  it("refuses the version-1 plaintext: three fields are no deposit", () => {
    const body = bodyFor(DEPOSIT_KIND.RATCHET, 40);
    // MUTATION: a missing tell read as NOTHING — a second wire under one version byte.
    expect(() => openRaw(dRaw(DEPOSIT_KIND.RATCHET, [SENDER, DEVICE, body]))).toThrow(
      expect.objectContaining({ code: "DEPOSIT_HINT_MALFORMED" }),
    );
  });

  it.each([
    ["no bytes", new Uint8Array(0)],
    ["two bytes", Uint8Array.of(DEPOSIT_TELL.MESSAGE, 0)],
    ["two bytes, the known value last", Uint8Array.of(0, DEPOSIT_TELL.MESSAGE)],
    ["0x07", Uint8Array.of(0x07)],
    ["0x7f", Uint8Array.of(0x7f)],
    ["0xff", Uint8Array.of(0xff)],
  ])("refuses at open a tell of %s", (_name, tell) => {
    const d = dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, bodyFor(DEPOSIT_KIND.RATCHET, 40), tell);
    // MUTATION: `requireTell` dropped from the open, or the one-byte rule — a
    // value no build defines reaches whoever reads the tell.
    expect(() => openRaw(d)).toThrow(expect.objectContaining({ code: "DEPOSIT_TELL_UNKNOWN" }));
  });

  it.each([0x07, 0x7f, 0xff, -1, 256, 1.5])("refuses at seal the unknown tell %p", tell => {
    // MUTATION: `requireTell` dropped from the seal — a deposit every opener refuses.
    expect(() => sealDepositWith(input({ tell: tell as DepositTell }), rnd)).toThrow(
      expect.objectContaining({ code: "DEPOSIT_TELL_UNKNOWN" }),
    );
  });

  it("a decoy tells nothing: any other tell is refused at seal and at open", () => {
    const sealed = sealDepositWith(decoy(DEPOSIT_TELL.NOTHING), rnd);
    expect(openDeposit(sealed, MAILBOX, ring)).toMatchObject({
      kind: DEPOSIT_KIND.DECOY,
      tell: DEPOSIT_TELL.NOTHING,
    });
    for (const tell of [
      DEPOSIT_TELL.MESSAGE,
      DEPOSIT_TELL.REQUEST,
      DEPOSIT_TELL.ACCEPT,
      DEPOSIT_TELL.PIN,
    ]) {
      // MUTATION: the decoy rule dropped — cover traffic that rings a phone.
      expect(() => sealDepositWith(decoy(tell), rnd)).toThrow(
        expect.objectContaining({ code: "DEPOSIT_TELL_UNKNOWN" }),
      );
      const crafted = dOf(DEPOSIT_KIND.DECOY, "", "", new Uint8Array(0), Uint8Array.of(tell));
      expect(() => openRaw(crafted)).toThrow(
        expect.objectContaining({ code: "DEPOSIT_TELL_UNKNOWN" }),
      );
    }
  });

  it("the byte fits: a typical control and a short message stay one class", () => {
    // The tell is five bytes of D (its frame and the byte). The smallest class
    // held a body of up to `edge` bytes before it and `edge - 5` with it.
    const edge = depositPlaintextBytes(1) - 4 - D_OVERHEAD;
    expect(D_OVERHEAD).toBe(1 + (4 + 36) + (4 + 64) + 4 + 5);
    // MUTATION: a tell framed wider, or a class that no longer holds a short
    // message with it — these deposits take k = 2 and name themselves by size.
    expect(edge).toBeGreaterThanOrEqual(2048);
    for (const bodyBytes of [1, 64, 600, 2048]) {
      expect(depositClassesFor(D_OVERHEAD + bodyBytes)).toBe(1);
    }
    for (const [bodyBytes, tell] of [
      [64, DEPOSIT_TELL.NOTHING],
      [2048, DEPOSIT_TELL.MESSAGE],
    ] as const) {
      const sealed = sealDepositWith(
        input({ body: bodyFor(DEPOSIT_KIND.RATCHET, bodyBytes), tell }),
        rnd,
      );
      expect(sealed.length).toBe(DEPOSIT_CLASS_BYTES);
    }
  });
});

describe("framing (the server's checks, the same names)", () => {
  it.each(vectors.framing)("$name → $expect", c => {
    const blob = fromBase64(c.blob);
    if (c.expect === "ok") {
      expect(checkDepositFraming(blob)).toBe(c.k);
      return;
    }
    let caught: unknown = null;
    try {
      checkDepositFraming(blob);
    } catch (err) {
      caught = err;
    }
    const name = refusalName(caught);
    expect(name).toBe(c.expect === "VALIDATION_FAILED" ? c.reason : `${c.expect}:${c.reason}`);
  });
});

describe("the sealer refuses what no opener would read", () => {
  const r = recipientOf(0x41, 0x42);
  const base: SealDepositInput = {
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
    kind: DEPOSIT_KIND.RATCHET,
    senderUserId: SENDER,
    senderDeviceId: DEVICE,
    body: bodyFor(DEPOSIT_KIND.RATCHET, 10),
    tell: DEPOSIT_TELL.MESSAGE,
  };
  const rnd = { ephX25519Secret: fill(32, 1), mlkemEncapsM: fill(32, 2), nonce: fill(24, 3) };

  it("a body past K_MAX classes", () => {
    const tooBig = depositPlaintextBytes(DEPOSIT_MAX_CLASSES) - 4 - D_OVERHEAD + 1;
    // MUTATION: no bound on k — a deposit the server refuses for its size.
    expect(() =>
      sealDepositWith({ ...base, body: bodyFor(DEPOSIT_KIND.RATCHET, tooBig) }, rnd),
    ).toThrow(DepositTooLargeError);
  });

  it("delivery keys that are not the ones the commitment names", () => {
    const other = recipientOf(0x43, 0x44);
    // MUTATION: the sealer trusts the served keys without the commitment.
    expect(() =>
      sealDepositWith({ ...base, recipient: { ...base.recipient, mlkemPub: other.mlkemPub } }, rnd),
    ).toThrow(DeliveryKeyMismatchError);
  });

  it("a degenerate recipient key", () => {
    // A low-order point (here the identity, all zeros) nulls the X25519 half.
    const zero = new Uint8Array(32);
    const hash = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
    expect(() =>
      sealDepositWith(
        {
          ...base,
          recipient: {
            x25519Pub: zero,
            mlkemPub: hash.mlkemPub,
            deliveryKeysHash: sha256(
              canonicalBytes(["anchat-delivery-keys-v1", 1, zero, hash.mlkemPub]),
            ),
          },
        },
        rnd,
      ),
    ).toThrow(expect.objectContaining({ name: "DeliveryKeyError", reason: "degenerate" }));
  });

  it("the group kind needs a group body, a kind/body mismatch, a malformed hint", () => {
    // MUTATION: the group hint rule dropped — a 0x20 every opener refuses is sealed.
    expect(() => sealDepositWith({ ...base, kind: DEPOSIT_KIND.GROUP }, rnd)).toThrow(
      expect.objectContaining({ code: "DEPOSIT_HINT_MALFORMED" }),
    );
    expect(() =>
      sealDepositWith({ ...base, body: bodyFor(DEPOSIT_KIND.HANDSHAKE, 10) }, rnd),
    ).toThrow(expect.objectContaining({ code: "DEPOSIT_KIND_MISMATCH" }));
    expect(() => sealDepositWith({ ...base, senderDeviceId: "" }, rnd)).toThrow(
      expect.objectContaining({ code: "DEPOSIT_HINT_MALFORMED" }),
    );
  });
});
