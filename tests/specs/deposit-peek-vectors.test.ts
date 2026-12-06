/**
 * The outer layer of a deposit, read by two implementations:
 * `tests/vectors/deposit-peek.json`.
 *
 * The TypeScript opener (`openDeposit`, `deposit.ts`) is the specification and
 * the Rust core's `deposit_peek` (`native/crypto-core/src/deposit.rs`, read by
 * `tests/deposit_peek_vectors.rs`) is the port the iOS notification extension
 * links. Every case is a deposit the TS sealer made (`sealDepositWith`, its
 * randomness fixed) or a mutation of one, with what the TS opener answers: the
 * kind, the tell and the sender, or the refusal by name. This spec checks the TS
 * opener against the file, the Rust test checks the port against the same file,
 * so the two cannot drift.
 *
 * Regenerate only when the wire changes, deliberately:
 *
 *   WRITE_DEPOSIT_PEEK_VECTORS=1 ./node_modules/.bin/jest specs/deposit-peek-vectors --maxWorkers=1
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { MissingSuiteError, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  GroupEnvelopeError,
  encodeGroupPayload,
  parseGroupPayload,
} from "@/data/crypto/v2/groupEnvelope";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  DEPOSIT_WIRE_VERSION,
  depositInfo,
  depositPlaintextBytes,
  DepositError,
  DepositPadError,
  groupDepositBody,
  introHandshakeBody,
  openDeposit,
  rosterHandshakeBody,
  readGroupDepositBody,
  sealDepositWith,
  type DepositTell,
} from "@/data/crypto/v2/deposit";
import {
  DeliveryKeyError,
  deliveryKeyFromSecrets,
  type DeliveryKeyPair,
  type DeliveryKeyRing,
} from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_MAX_CLASSES,
} from "@/data/crypto/v2/wireSizes.gen";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { ROSTER_PROOF_LABEL } from "@/data/crypto/v2/rosterProof";
import {
  hkdfSha256,
  mlkem768EncapsulateDerand,
  secretboxSeal,
  x25519PublicKey,
  x25519SharedSecret,
} from "@/data/crypto/core";

const FILE = path.join(__dirname, "..", "vectors", "deposit-peek.json");
const MAILBOX = "0123456789abcdef0123456789abcdef";
const OTHER_MAILBOX = "fedcba9876543210fedcba9876543210";
const SENDER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "d".repeat(64);
/** The group the vectors' group payloads name in the clear. */
const GROUP_ID = "5b1c6f0e-0000-4000-8000-00000000c0de";
/** Bytes a D takes round its body: the kind, the worst-case hint and the framed tell. */
const D_OVERHEAD = 1 + (4 + SENDER.length) + (4 + DEVICE.length) + 4 + (4 + 1);
const REPLY_DOOR =
  "eyJ2IjoxLCJucyI6ImFuY2hhdC12MSIsImZuIjoicnBjLXJvdXRlciJ9.c2lnbmF0dXJlLW9mLXRoZS1kb29y";

const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

/** A ring entry as the vectors spell it: the shape `DeliveryRingKey` has in Rust. */
interface RingKeyWire {
  key_id: string;
  x25519_secret: string;
  mlkem_seed: string;
}

interface Edit {
  /** Byte offset in the base deposit. */
  at: number;
  hex: string;
}

interface Case {
  name: string;
  mailbox_id: string;
  /** Names of `keys`, in order (current first, as the app's ring is), or entries inline. */
  ring: Array<string | RingKeyWire>;
  /** A deposit whole, base64 — or a mutation of an earlier case's deposit. */
  deposit?: string;
  from?: string;
  edits?: Edit[];
  /** The mutated deposit's length (bytes past the base are zero). */
  length?: number;
  expect:
    | {
        ok: {
          kind: number;
          tell: number;
          sender_user_id: string;
          sender_device_id: string;
          /** A group deposit's `group_id` (the payload's, in the clear); "" for every other kind. */
          group_id: string;
        };
      }
    | { refusal: string };
}

interface Vectors {
  constants: {
    wire_version: number;
    header_bytes: number;
    class_bytes: number;
    max_classes: number;
  };
  keys: Record<string, RingKeyWire>;
  cases: Case[];
}

function pairOf(xByte: number, mByte: number): DeliveryKeyPair {
  return deliveryKeyFromSecrets(1, fill(32, xByte), fill(64, mByte));
}

function ringKeyWire(p: DeliveryKeyPair): RingKeyWire {
  return {
    key_id: toHex(p.keyId),
    x25519_secret: toHex(p.x25519Secret),
    mlkem_seed: toHex(p.mlkemSeed),
  };
}

/** A body that opens as its kind says: the envelope byte, then a pattern. */
function bodyFor(kind: number, length: number): Uint8Array {
  if (kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
    return introHandshakeBody(REPLY_DOOR, bodyFor(DEPOSIT_KIND.HANDSHAKE, length));
  }
  if (kind === DEPOSIT_KIND.GROUP) {
    const ciphertext = new Uint8Array(Math.max(1, length - 8 - 12 - 300));
    for (let i = 0; i < ciphertext.length; i++) ciphertext[i] = (i * 7 + kind) & 0xff;
    const payload = new TextEncoder().encode(
      encodeGroupPayload({
        context: {
          suite: 1,
          groupId: GROUP_ID,
          epoch: 3,
          senderUserId: SENDER,
          senderDeviceId: DEVICE,
          messageNumber: 7,
        },
        ciphertext,
        signature: fill(64, 0x5a),
      }),
    );
    return groupDepositBody(payload, fill(12, 0x33));
  }
  if (kind === DEPOSIT_KIND.ROSTER_HANDSHAKE) {
    // The peek reads a proof's shape, never its links: two links of a pattern stand for them.
    return rosterHandshakeBody(
      canonicalBytes([ROSTER_PROOF_LABEL, "links", fill(300, 0x6c), fill(200, 0x6d)]),
      bodyFor(DEPOSIT_KIND.HANDSHAKE, length),
    );
  }
  if (kind === DEPOSIT_KIND.DECOY) return new Uint8Array(0);
  const b = new Uint8Array(length);
  b[0] = kind & 0x0f;
  for (let i = 1; i < length; i++) b[i] = (i * 7 + kind) & 0xff;
  return b;
}

/** The KDF, written out from the primitives (the same steps `deposit.test.ts` takes). */
function kdf(r: DeliveryKeyPair, ephSecret: Uint8Array, m: Uint8Array, mailbox: string) {
  const ephPub = x25519PublicKey(ephSecret);
  const xSs = x25519SharedSecret(ephSecret, r.x25519Pub);
  const enc = mlkem768EncapsulateDerand(r.mlkemPub, m);
  const info = depositInfo({
    suite: 1,
    keyId: r.keyId,
    ephPub,
    mlkemCt: enc.cipherText,
    mailboxId: mailbox,
    recipientX25519Pub: r.x25519Pub,
    recipientMlkemPub: r.mlkemPub,
  });
  const key = hkdfSha256(canonicalBytes([xSs, enc.sharedSecret]), new Uint8Array(0), info, 32);
  return { key, ephPub, ct: enc.cipherText };
}

/** A deposit around ANY plaintext, sealed correctly: how the refusals of a box that opens are made. */
function rawSeal(r: DeliveryKeyPair, plaintext: Uint8Array, seed: number): Uint8Array {
  const nonce = fill(24, seed + 1);
  const { key, ephPub, ct } = kdf(r, fill(32, seed), fill(32, seed + 2), MAILBOX);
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

function dRaw(kind: number, fields: Array<string | Uint8Array>): Uint8Array {
  const framed = canonicalBytes(fields);
  const d = new Uint8Array(1 + framed.length);
  d[0] = kind;
  d.set(framed, 1);
  return d;
}

function dOf(
  kind: number,
  user: string,
  device: string,
  body: Uint8Array,
  tell: Uint8Array = Uint8Array.of(DEPOSIT_TELL.NOTHING),
): Uint8Array {
  return dRaw(kind, [user, device, body, tell]);
}

/** The deposit a case stands for: its own bytes, or its base with the edits laid on. */
function resolve(c: Case, done: Map<string, Uint8Array>): Uint8Array {
  if (c.deposit !== undefined) return fromBase64(c.deposit);
  const base = done.get(c.from as string);
  if (!base) throw new Error(`${c.name}: no base case ${c.from}`);
  const out = new Uint8Array(c.length ?? base.length);
  out.set(base.subarray(0, Math.min(base.length, out.length)));
  for (const e of c.edits ?? []) out.set(fromHex(e.hex), e.at);
  return out;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * What the peek answers as `group_id`, by the TS reader: a GROUP deposit's payload parsed
 * as the opener of the group chain parses it (`parseGroupPayload`, `groupDeposit.ts`), its
 * `group_id`; "" for every other kind. A payload it refuses is `GroupEnvelopeError` (or the
 * fatal decoder's `TypeError`), named `GROUP_PAYLOAD_MALFORMED` as the opener names it.
 */
function groupIdOf(opened: { kind: number; body: Uint8Array }): string {
  if (opened.kind !== DEPOSIT_KIND.GROUP) return "";
  const { payload } = readGroupDepositBody(opened.body);
  try {
    return parseGroupPayload(strictUtf8.decode(payload)).context.groupId;
  } catch (err) {
    // By name: the fatal decoder's TypeError comes from another realm under jest.
    if (err instanceof GroupEnvelopeError || (err as Error).name === "TypeError") {
      throw new GroupPayloadMalformed();
    }
    throw err;
  }
}

class GroupPayloadMalformed extends Error {}

/** A group payload's JSON, the fields `parseGroupPayload` reads, with `over` laid on and `drop` removed. */
function groupJson(over: Record<string, unknown> = {}, drop: string[] = []): string {
  const fields: Record<string, unknown> = {
    type: "group",
    v: 6,
    suite: 1,
    group_id: GROUP_ID,
    epoch: 3,
    sender_user_id: SENDER,
    sender_device_id: DEVICE,
    n: 7,
    ciphertext: "AAEC",
    signature: "AwQF",
    ...over,
  };
  for (const k of drop) delete fields[k];
  return JSON.stringify(fields);
}

function build(): Vectors {
  const current = pairOf(0x41, 0x42);
  const previous = pairOf(0x43, 0x44);
  const keys = { current: ringKeyWire(current), previous: ringKeyWire(previous) };
  const cases: Case[] = [];
  const bytes = new Map<string, Uint8Array>();

  const ok = (
    name: string,
    deposit: Uint8Array,
    ring: Case["ring"],
    user: string,
    device: string,
  ) => {
    const opened = openDeposit(deposit, MAILBOX, {
      current,
      previous,
    } as DeliveryKeyRing);
    cases.push({
      name,
      mailbox_id: MAILBOX,
      ring,
      deposit: toBase64(deposit),
      expect: {
        ok: {
          kind: opened.kind,
          tell: opened.tell,
          sender_user_id: user,
          sender_device_id: device,
          group_id: groupIdOf(opened),
        },
      },
    });
    bytes.set(name, deposit);
  };

  let seed = 0x20;
  const seal = (
    name: string,
    to: DeliveryKeyPair,
    ring: Case["ring"],
    kind: number,
    tell: DepositTell,
    bodyLength = 600,
  ) => {
    seed += 3;
    const decoy = kind === DEPOSIT_KIND.DECOY;
    const user = decoy ? "" : SENDER;
    const device = decoy ? "" : DEVICE;
    const deposit = sealDepositWith(
      {
        suite: 1,
        mailboxId: MAILBOX,
        recipient: { x25519Pub: to.x25519Pub, mlkemPub: to.mlkemPub, deliveryKeysHash: to.hash },
        kind,
        senderUserId: user,
        senderDeviceId: device,
        body: bodyFor(kind, bodyLength),
        tell,
      },
      {
        ephX25519Secret: fill(32, seed),
        mlkemEncapsM: fill(32, seed + 1),
        nonce: fill(24, seed + 2),
      },
    );
    ok(name, deposit, ring, user, device);
  };

  const both = ["current", "previous"];
  // Every kind, and every tell at least once, to the current key and to the previous one.
  seal("ratchet tells a message", current, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.MESSAGE);
  seal("confirm tells nothing", current, both, DEPOSIT_KIND.CONFIRM, DEPOSIT_TELL.NOTHING);
  seal(
    "handshake tells a message, to the previous key",
    previous,
    both,
    DEPOSIT_KIND.HANDSHAKE,
    DEPOSIT_TELL.MESSAGE,
  );
  seal(
    "intro handshake tells a request",
    current,
    both,
    DEPOSIT_KIND.INTRO_HANDSHAKE,
    DEPOSIT_TELL.REQUEST,
  );
  seal(
    "call ratchet tells nothing, to the previous key",
    previous,
    both,
    DEPOSIT_KIND.CALL_RATCHET,
    DEPOSIT_TELL.NOTHING,
  );
  seal(
    "call confirm tells nothing",
    current,
    both,
    DEPOSIT_KIND.CALL_CONFIRM,
    DEPOSIT_TELL.NOTHING,
  );
  seal(
    "call handshake tells nothing",
    current,
    both,
    DEPOSIT_KIND.CALL_HANDSHAKE,
    DEPOSIT_TELL.NOTHING,
  );
  seal("group tells a mention", current, both, DEPOSIT_KIND.GROUP, DEPOSIT_TELL.MENTION);
  seal(
    "group tells a message, to the previous key",
    previous,
    both,
    DEPOSIT_KIND.GROUP,
    DEPOSIT_TELL.MESSAGE,
  );
  seal("decoy", current, both, DEPOSIT_KIND.DECOY, DEPOSIT_TELL.NOTHING, 0);
  seal("ratchet tells an accept", current, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.ACCEPT);
  seal("ratchet tells a pin", previous, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.PIN);
  seal("ratchet tells an invitation", current, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.INVITATION);
  seal("ratchet tells nothing", current, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.NOTHING);
  seal(
    "a ring of the current key alone",
    current,
    ["current"],
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.MESSAGE,
  );
  seal(
    "a ring of the previous key alone",
    previous,
    ["previous"],
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.MESSAGE,
  );
  seal(
    "the previous key listed first",
    previous,
    ["previous", "current"],
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.MESSAGE,
  );
  seal("k = 2 (a large body)", current, both, DEPOSIT_KIND.RATCHET, DEPOSIT_TELL.MESSAGE, 14000);
  seal(
    "k = K_MAX (the largest body)",
    current,
    both,
    DEPOSIT_KIND.RATCHET,
    DEPOSIT_TELL.NOTHING,
    depositPlaintextBytes(DEPOSIT_MAX_CLASSES) - 4 - D_OVERHEAD,
  );

  // The roster handshake: a proof of links, and a proof's door form.
  seal(
    "roster handshake tells a message",
    current,
    both,
    DEPOSIT_KIND.ROSTER_HANDSHAKE,
    DEPOSIT_TELL.MESSAGE,
  );
  ok(
    "a roster handshake carrying a door, to the previous key",
    rawSeal(
      previous,
      plaintextOf(
        dOf(
          DEPOSIT_KIND.ROSTER_HANDSHAKE,
          SENDER,
          DEVICE,
          canonicalBytes([
            canonicalBytes([ROSTER_PROOF_LABEL, "door", REPLY_DOOR]),
            bodyFor(DEPOSIT_KIND.HANDSHAKE, 40),
          ]),
        ),
        1,
      ),
      0xe0,
    ),
    both,
    SENDER,
    DEVICE,
  );

  // A door token of exactly the longest form is read.
  ok(
    "an intro handshake whose door token is 2048 characters",
    rawSeal(
      current,
      plaintextOf(
        dOf(
          DEPOSIT_KIND.INTRO_HANDSHAKE,
          SENDER,
          DEVICE,
          canonicalBytes([
            "a".repeat(1023) + "." + "b".repeat(1024),
            bodyFor(DEPOSIT_KIND.HANDSHAKE, 40),
          ]),
        ),
        1,
      ),
      0x71,
    ),
    both,
    SENDER,
    DEVICE,
  );

  const refuse = (
    name: string,
    refusal: string,
    spec: Pick<Case, "deposit" | "from" | "edits" | "length"> & {
      mailbox_id?: string;
      ring?: Case["ring"];
    },
  ) => {
    const { mailbox_id, ring, ...rest } = spec;
    const c: Case = {
      name,
      mailbox_id: mailbox_id ?? MAILBOX,
      ring: ring ?? both,
      ...rest,
      expect: { refusal },
    };
    cases.push(c);
    bytes.set(name, resolve(c, bytes));
  };
  const base = "ratchet tells a message";
  const edit = (name: string, refusal: string, edits: Edit[], length?: number) =>
    refuse(name, refusal, { from: base, edits, length });
  const baseBytes = bytes.get(base) as Uint8Array;
  const raw = (name: string, refusal: string, plaintext: Uint8Array, seedByte: number) =>
    refuse(name, refusal, { deposit: toBase64(rawSeal(current, plaintext, seedByte)) });

  // The framing and the key.
  refuse("another mailbox", "DEPOSIT_UNOPENABLE", { from: base, mailbox_id: OTHER_MAILBOX });
  refuse("a mailbox id that is not one", "mailbox_id_invalid", {
    from: base,
    mailbox_id: "not-a-mailbox",
  });
  refuse("a mailbox id in capitals", "mailbox_id_invalid", {
    from: base,
    mailbox_id: MAILBOX.toUpperCase().replace(/[0-9]/g, "A"),
  });
  edit("another key id", "DEPOSIT_KEY_UNKNOWN", [
    { at: 2, hex: toHex(Uint8Array.of(baseBytes[2] ^ 1)) },
  ]);
  refuse("sealed to the previous key, a ring of the current alone", "DEPOSIT_KEY_UNKNOWN", {
    from: "handshake tells a message, to the previous key",
    ring: ["current"],
  });
  refuse("an empty ring", "DEPOSIT_KEY_UNKNOWN", { from: base, ring: [] });
  edit("version 1 (the wire before the tell)", "DEPOSIT_MALFORMED:version", [{ at: 0, hex: "01" }]);
  edit("version 3", "DEPOSIT_MALFORMED:version", [{ at: 0, hex: "03" }]);
  edit("version 0", "DEPOSIT_MALFORMED:version", [{ at: 0, hex: "00" }]);
  edit("suite 0", "no_suite", [{ at: 1, hex: "00" }]);
  edit("suite 9", "unsupported_suite", [{ at: 1, hex: "09" }]);
  edit("one byte short of a class", "DEPOSIT_MALFORMED:size", [], baseBytes.length - 1);
  edit("one byte past a class", "DEPOSIT_MALFORMED:size", [], baseBytes.length + 1);
  edit("empty", "DEPOSIT_MALFORMED:size", [], 0);
  edit(
    "K_MAX + 1 classes",
    "DEPOSIT_MALFORMED:size",
    [],
    (DEPOSIT_MAX_CLASSES + 1) * DEPOSIT_CLASS_BYTES,
  );
  edit("truncated to the header", "DEPOSIT_MALFORMED:size", [], DEPOSIT_HEADER_BYTES);

  // The seal.
  edit("a degenerate ephemeral key (all zeros)", "DEPOSIT_UNOPENABLE", [
    { at: 6, hex: "00".repeat(32) },
  ]);
  edit("an altered ephemeral key", "DEPOSIT_UNOPENABLE", [
    { at: 6, hex: toHex(Uint8Array.of(baseBytes[6] ^ 1)) },
  ]);
  edit("an altered ML-KEM ciphertext", "DEPOSIT_UNOPENABLE", [
    { at: 100, hex: toHex(Uint8Array.of(baseBytes[100] ^ 0x80)) },
  ]);
  edit("an altered nonce", "DEPOSIT_UNOPENABLE", [
    { at: 1130, hex: toHex(Uint8Array.of(baseBytes[1130] ^ 1)) },
  ]);
  edit("a flipped tag", "DEPOSIT_UNOPENABLE", [
    { at: DEPOSIT_HEADER_BYTES, hex: toHex(Uint8Array.of(baseBytes[DEPOSIT_HEADER_BYTES] ^ 1)) },
  ]);
  edit("a flipped byte in the box", "DEPOSIT_UNOPENABLE", [
    { at: 5000, hex: toHex(Uint8Array.of(baseBytes[5000] ^ 1)) },
  ]);
  edit("a flipped last byte", "DEPOSIT_UNOPENABLE", [
    { at: baseBytes.length - 1, hex: toHex(Uint8Array.of(baseBytes[baseBytes.length - 1] ^ 1)) },
  ]);
  refuse("a ring key whose secret is 31 bytes", "ring_key_malformed", {
    from: base,
    ring: [{ ...keys.current, x25519_secret: toHex(fill(31, 0x41)) }],
  });
  refuse("a ring key whose ML-KEM seed is 32 bytes", "ring_key_malformed", {
    from: base,
    ring: [{ ...keys.current, mlkem_seed: toHex(fill(32, 0x42)) }],
  });

  // The pad and the kind.
  const body = bodyFor(DEPOSIT_KIND.RATCHET, 40);
  const good = dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body);
  raw(
    "a non-zero pad byte",
    "pad-not-zero",
    plaintextOf(good, 1, p => (p[p.length - 1] = 1)),
    0x81,
  );
  raw(
    "a length past the plaintext",
    "pad-length",
    plaintextOf(good, 1, p => new DataView(p.buffer).setUint32(0, p.length)),
    0x82,
  );
  raw(
    "a length of 0xffffffff",
    "pad-length",
    plaintextOf(good, 1, p => new DataView(p.buffer).setUint32(0, 0xffffffff)),
    0x83,
  );
  raw("a non-minimal k", "pad-class", plaintextOf(good, 2), 0x84);
  raw("no data at all", "DEPOSIT_KIND_UNKNOWN", plaintextOf(new Uint8Array(0), 1), 0x85);
  raw(
    "kind 0x01 (the retired bootstrap)",
    "DEPOSIT_KIND_UNKNOWN",
    plaintextOf(dOf(0x01, SENDER, DEVICE, body), 1),
    0x86,
  );
  raw("kind 0x00", "DEPOSIT_KIND_UNKNOWN", plaintextOf(dOf(0x00, SENDER, DEVICE, body), 1), 0x87);
  raw("kind 0xff", "DEPOSIT_KIND_UNKNOWN", plaintextOf(dOf(0xff, SENDER, DEVICE, body), 1), 0x88);

  // The canonical fields.
  raw(
    "a frame running past the end",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(Uint8Array.of(DEPOSIT_KIND.RATCHET, 0, 0, 0, 9, 1, 2), 1),
    0x89,
  );
  raw(
    "a truncated frame header",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(Uint8Array.of(DEPOSIT_KIND.RATCHET, 0, 0), 1),
    0x8a,
  );
  raw(
    "three fields (the version-1 plaintext, no tell)",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dRaw(DEPOSIT_KIND.RATCHET, [SENDER, DEVICE, body]), 1),
    0x8b,
  );
  raw(
    "a field past the tell",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dRaw(DEPOSIT_KIND.RATCHET, [SENDER, DEVICE, body, Uint8Array.of(1), "more"]), 1),
    0x8c,
  );
  raw(
    "a sender id that is not UTF-8",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(
      dRaw(DEPOSIT_KIND.RATCHET, [Uint8Array.of(0xff, 0xfe), DEVICE, body, Uint8Array.of(1)]),
      1,
    ),
    0x8d,
  );
  raw(
    "a device id that is not UTF-8",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(
      dRaw(DEPOSIT_KIND.RATCHET, [SENDER, Uint8Array.of(0xc3, 0x28), body, Uint8Array.of(1)]),
      1,
    ),
    0x8e,
  );
  raw(
    "a user id that is not one",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, "not-a-user-id", DEVICE, body), 1),
    0x8f,
  );
  // The decoder keeps a leading byte-order mark (ignoreBOM): an id with one is not the id without it.
  raw(
    "a user id with a leading byte-order mark",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, "\ufeff" + SENDER, DEVICE, body), 1),
    0xb2,
  );
  raw(
    "a device id with a leading byte-order mark",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, "\ufeff" + DEVICE, body), 1),
    0xb3,
  );
  raw(
    "a decoy whose sender is only a byte-order mark",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.DECOY, "\ufeff", "", new Uint8Array(0)), 1),
    0xb4,
  );
  raw(
    "a user id in capitals",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(
      dOf(DEPOSIT_KIND.RATCHET, SENDER.toUpperCase().replace(/[0-9]/g, "A"), DEVICE, body),
      1,
    ),
    0x90,
  );
  raw(
    "a user id that is not version 4",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, "11111111-1111-1111-8111-111111111111", DEVICE, body), 1),
    0x91,
  );
  raw(
    "a device id of 65 characters",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, "d".repeat(65), body), 1),
    0x92,
  );
  raw(
    "an empty device id",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, "", body), 1),
    0x93,
  );
  raw(
    "a device id with a space",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, "a b", body), 1),
    0x94,
  );
  raw(
    "an empty body",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, new Uint8Array(0)), 1),
    0x95,
  );
  raw(
    "a ratchet kind carrying a handshake envelope",
    "DEPOSIT_KIND_MISMATCH",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, bodyFor(DEPOSIT_KIND.HANDSHAKE, 40)), 1),
    0x96,
  );
  raw(
    "a call confirm kind carrying a ratchet envelope",
    "DEPOSIT_KIND_MISMATCH",
    plaintextOf(dOf(DEPOSIT_KIND.CALL_CONFIRM, SENDER, DEVICE, body), 1),
    0x97,
  );
  raw(
    "a call handshake kind carrying an envelope byte of 0",
    "DEPOSIT_KIND_MISMATCH",
    plaintextOf(dOf(DEPOSIT_KIND.CALL_HANDSHAKE, SENDER, DEVICE, Uint8Array.of(0, 1, 2)), 1),
    0x98,
  );

  // The intro handshake and the group body.
  const intro = (fields: Array<string | Uint8Array>) =>
    plaintextOf(dOf(DEPOSIT_KIND.INTRO_HANDSHAKE, SENDER, DEVICE, canonicalBytes(fields)), 1);
  const handshake = bodyFor(DEPOSIT_KIND.HANDSHAKE, 40);
  raw(
    "an intro handshake carrying a ratchet envelope",
    "DEPOSIT_KIND_MISMATCH",
    intro([REPLY_DOOR, body]),
    0x99,
  );
  raw(
    "an intro handshake carrying no envelope",
    "DEPOSIT_KIND_MISMATCH",
    intro([REPLY_DOOR, new Uint8Array(0)]),
    0x9a,
  );
  raw(
    "an intro handshake whose reply door is not a door token",
    "DEPOSIT_HINT_MALFORMED",
    intro(["not a token", handshake]),
    0x9b,
  );
  raw(
    "an intro handshake whose door token has a leading byte-order mark",
    "DEPOSIT_HINT_MALFORMED",
    intro(["\ufeff" + REPLY_DOOR, handshake]),
    0xb5,
  );
  raw(
    "an intro handshake whose door token has no dot",
    "DEPOSIT_HINT_MALFORMED",
    intro(["abcdef", handshake]),
    0x9c,
  );
  raw(
    "an intro handshake whose door token has two dots",
    "DEPOSIT_HINT_MALFORMED",
    intro(["a.b.c", handshake]),
    0x9d,
  );
  raw(
    "an intro handshake whose door token is 2049 characters",
    "DEPOSIT_HINT_MALFORMED",
    intro(["a".repeat(1024) + "." + "b".repeat(1024), handshake]),
    0x9e,
  );
  raw(
    "an intro handshake with a field past the envelope",
    "DEPOSIT_HINT_MALFORMED",
    intro([REPLY_DOOR, handshake, "more"]),
    0xa0,
  );
  raw("an intro handshake with one field", "DEPOSIT_HINT_MALFORMED", intro([REPLY_DOOR]), 0xa1);
  raw(
    "an intro handshake whose door is not UTF-8",
    "DEPOSIT_HINT_MALFORMED",
    intro([Uint8Array.of(0xff, 0x2e, 0x61), handshake]),
    0xa2,
  );
  // The roster handshake's body: its proof's shape and its envelope.
  const rosterHs = (fields: Array<string | Uint8Array>) =>
    plaintextOf(dOf(DEPOSIT_KIND.ROSTER_HANDSHAKE, SENDER, DEVICE, canonicalBytes(fields)), 1);
  const proof = (fields: Array<string | Uint8Array>) => canonicalBytes(fields);
  const links = proof([ROSTER_PROOF_LABEL, "links", fill(40, 0x6c)]);
  raw(
    "a roster handshake carrying a ratchet envelope",
    "DEPOSIT_KIND_MISMATCH",
    rosterHs([links, body]),
    0xe1,
  );
  raw("a roster handshake with one field", "DEPOSIT_HINT_MALFORMED", rosterHs([links]), 0xe2);
  raw(
    "a roster handshake whose proof is not labelled",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof(["anchat-roster-proof-v2", "links", fill(40, 0x6c)]), handshake]),
    0xe3,
  );
  raw(
    "a roster handshake whose proof has an unknown form",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof([ROSTER_PROOF_LABEL, "chain", fill(40, 0x6c)]), handshake]),
    0xe4,
  );
  raw(
    "a roster handshake whose proof has no link",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof([ROSTER_PROOF_LABEL, "links"]), handshake]),
    0xe5,
  );
  raw(
    "a roster handshake whose proof has an empty link",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof([ROSTER_PROOF_LABEL, "links", fill(40, 0x6c), new Uint8Array(0)]), handshake]),
    0xe6,
  );
  raw(
    "a roster handshake whose proof has 65 links",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([
      proof([ROSTER_PROOF_LABEL, "links", ...Array.from({ length: 65 }, () => fill(4, 0x6c))]),
      handshake,
    ]),
    0xe7,
  );
  raw(
    "a roster handshake whose door is not a door token",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof([ROSTER_PROOF_LABEL, "door", "not a token"]), handshake]),
    0xe8,
  );
  raw(
    "a roster handshake whose door form names two doors",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([proof([ROSTER_PROOF_LABEL, "door", REPLY_DOOR, REPLY_DOOR]), handshake]),
    0xe9,
  );
  raw(
    "a roster handshake whose proof does not frame",
    "DEPOSIT_HINT_MALFORMED",
    rosterHs([Uint8Array.of(0, 0, 0, 9, 1), handshake]),
    0xea,
  );
  const group = (fields: Array<string | Uint8Array>) =>
    plaintextOf(dOf(DEPOSIT_KIND.GROUP, SENDER, DEVICE, canonicalBytes(fields)), 1);
  raw(
    "a group deposit carrying a bare envelope, not a group body",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.GROUP, SENDER, DEVICE, body), 1),
    0xa3,
  );
  raw(
    "a group deposit whose payload is not a JSON object",
    "DEPOSIT_KIND_MISMATCH",
    group([Uint8Array.of(0x02, 1, 2), fill(4, 1)]),
    0xa4,
  );
  raw(
    "a group deposit with an empty payload",
    "DEPOSIT_HINT_MALFORMED",
    group([new Uint8Array(0), fill(4, 1)]),
    0xa5,
  );
  raw(
    "a group deposit with a third field",
    "DEPOSIT_HINT_MALFORMED",
    group([Uint8Array.of(0x7b), fill(4, 1), fill(1, 1)]),
    0xa6,
  );
  raw(
    "a group deposit with one field",
    "DEPOSIT_HINT_MALFORMED",
    group([Uint8Array.of(0x7b)]),
    0xa7,
  );
  // The group payload, read as `parseGroupPayload` reads it: the peek answers its group id.
  const enc = (text: string) => new TextEncoder().encode(text);
  const groupPayload = (payload: Uint8Array) => group([payload, fill(12, 0x33)]);
  const badPayload = (name: string, refusal: string, payload: Uint8Array, seedByte: number) =>
    raw(name, refusal, groupPayload(payload), seedByte);
  const SELF_TOLD = "a group payload";
  badPayload(`${SELF_TOLD} that is not JSON`, "GROUP_PAYLOAD_MALFORMED", enc("{not json"), 0xc0);
  badPayload(
    `${SELF_TOLD} that is not UTF-8`,
    "GROUP_PAYLOAD_MALFORMED",
    Uint8Array.of(0x7b, 0xff, 0xfe, 0x7d),
    0xc1,
  );
  badPayload(
    `${SELF_TOLD} of another type`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ type: "direct" })),
    0xc2,
  );
  badPayload(
    `${SELF_TOLD} with no type`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({}, ["type"])),
    0xc3,
  );
  badPayload(
    `${SELF_TOLD} of version 5`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ v: 5 })),
    0xc4,
  );
  badPayload(
    `${SELF_TOLD} whose version is a string`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ v: "6" })),
    0xc5,
  );
  badPayload(`${SELF_TOLD} with no suite`, "no_suite", enc(groupJson({}, ["suite"])), 0xc6);
  badPayload(`${SELF_TOLD} with suite 0`, "no_suite", enc(groupJson({ suite: 0 })), 0xc7);
  badPayload(
    `${SELF_TOLD} whose suite is a string`,
    "no_suite",
    enc(groupJson({ suite: "1" })),
    0xc8,
  );
  badPayload(`${SELF_TOLD} whose suite is 1.5`, "no_suite", enc(groupJson({ suite: 1.5 })), 0xc9);
  badPayload(`${SELF_TOLD} with suite 9`, "unsupported_suite", enc(groupJson({ suite: 9 })), 0xca);
  badPayload(
    `${SELF_TOLD} with a bad suite and a bad group id: the suite is named`,
    "unsupported_suite",
    enc(groupJson({ suite: 9, group_id: "" })),
    0xcb,
  );
  badPayload(
    `${SELF_TOLD} with no group id`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({}, ["group_id"])),
    0xcc,
  );
  badPayload(
    `${SELF_TOLD} with an empty group id`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ group_id: "" })),
    0xcd,
  );
  badPayload(
    `${SELF_TOLD} whose group id is a number`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ group_id: 42 })),
    0xce,
  );
  badPayload(
    `${SELF_TOLD} with a negative epoch`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ epoch: -1 })),
    0xcf,
  );
  badPayload(
    `${SELF_TOLD} with a fractional epoch`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ epoch: 1.5 })),
    0xd0,
  );
  badPayload(
    `${SELF_TOLD} with no sender user id`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({}, ["sender_user_id"])),
    0xd1,
  );
  badPayload(
    `${SELF_TOLD} with an empty sender device id`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ sender_device_id: "" })),
    0xd2,
  );
  badPayload(
    `${SELF_TOLD} with no message number`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({}, ["n"])),
    0xd3,
  );
  badPayload(
    `${SELF_TOLD} with an empty ciphertext`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({ ciphertext: "" })),
    0xd4,
  );
  badPayload(
    `${SELF_TOLD} with no signature`,
    "GROUP_PAYLOAD_MALFORMED",
    enc(groupJson({}, ["signature"])),
    0xd5,
  );
  // What the parser reads and the peek must read the same: spellings of a number, extra keys,
  // a group id that is any non-empty string.
  const okPayload = (name: string, payload: Uint8Array, seedByte: number) =>
    ok(name, rawSeal(current, groupPayload(payload), seedByte), both, SENDER, DEVICE);
  okPayload(
    "a group payload spelling its version 6.0 and its counters 1e0",
    enc(groupJson().replace('"v":6', '"v":6.0').replace('"epoch":3', '"epoch":1e0')),
    0xd6,
  );
  okPayload(
    "a group payload with a key this build does not know",
    enc(groupJson({ later: { x: [1, 2] } })),
    0xd7,
  );
  okPayload(
    "a group payload whose group id is not a uuid",
    enc(groupJson({ group_id: 'Gröup 🚀 "quoted" \\ end' })),
    0xd8,
  );
  okPayload(
    "a group payload that names its group twice: the last wins",
    enc(groupJson().replace('"type":"group"', `"group_id":"first","type":"group"`)),
    0xd9,
  );

  // The decoy.
  raw(
    "a decoy that names a sender",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.DECOY, SENDER, "", new Uint8Array(0)), 1),
    0xa8,
  );
  raw(
    "a decoy that names a device",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.DECOY, "", DEVICE, new Uint8Array(0)), 1),
    0xa9,
  );
  raw(
    "a decoy that carries a body",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.DECOY, "", "", Uint8Array.of(1)), 1),
    0xaa,
  );
  raw(
    "a decoy that tells a message",
    "DEPOSIT_TELL_UNKNOWN",
    plaintextOf(
      dOf(DEPOSIT_KIND.DECOY, "", "", new Uint8Array(0), Uint8Array.of(DEPOSIT_TELL.MESSAGE)),
      1,
    ),
    0xab,
  );

  // The tell.
  raw(
    "a tell of no bytes",
    "DEPOSIT_TELL_UNKNOWN",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, new Uint8Array(0)), 1),
    0xac,
  );
  raw(
    "a tell of two bytes",
    "DEPOSIT_TELL_UNKNOWN",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(1, 0)), 1),
    0xad,
  );
  raw(
    "tell 0x07 (one past the known)",
    "DEPOSIT_TELL_UNKNOWN",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(0x07)), 1),
    0xae,
  );
  raw(
    "tell 0xff",
    "DEPOSIT_TELL_UNKNOWN",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, SENDER, DEVICE, body, Uint8Array.of(0xff)), 1),
    0xaf,
  );
  // A tell of one byte beside a malformed hint: the hint is judged first (the order the TS reader has).
  raw(
    "a bad user id and a bad tell: the hint is named",
    "DEPOSIT_HINT_MALFORMED",
    plaintextOf(dOf(DEPOSIT_KIND.RATCHET, "x", DEVICE, body, Uint8Array.of(0xff)), 1),
    0xb0,
  );
  raw(
    "a bad kind and a bad tell: the kind is named",
    "DEPOSIT_KIND_UNKNOWN",
    plaintextOf(dOf(0x33, SENDER, DEVICE, body, Uint8Array.of(0xff)), 1),
    0xb1,
  );

  return {
    constants: {
      wire_version: DEPOSIT_WIRE_VERSION,
      header_bytes: DEPOSIT_HEADER_BYTES,
      class_bytes: DEPOSIT_CLASS_BYTES,
      max_classes: DEPOSIT_MAX_CLASSES,
    },
    keys,
    cases,
  };
}

if (process.env.WRITE_DEPOSIT_PEEK_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: Vectors = JSON.parse(fs.readFileSync(FILE, "utf8"));

/** The name a refusal travels under, as the vectors spell it. */
function refusalName(err: unknown): string {
  if (err instanceof DepositError) return err.reason ? `${err.code}:${err.reason}` : err.code;
  if (err instanceof DepositPadError) return err.reason;
  if (err instanceof MissingSuiteError) return "no_suite";
  if (err instanceof UnsupportedSuiteError) return "unsupported_suite";
  if (err instanceof DeliveryKeyError) return "ring_key_malformed";
  if (err instanceof GroupPayloadMalformed) return "GROUP_PAYLOAD_MALFORMED";
  if (err instanceof Error && /mailbox_id is 32 lowercase hex/.test(err.message)) {
    return "mailbox_id_invalid";
  }
  throw err;
}

function pairFrom(w: RingKeyWire): DeliveryKeyPair {
  const pair = deliveryKeyFromSecrets(1, fromHex(w.x25519_secret), fromHex(w.mlkem_seed));
  // The id a ring entry carries is the id of the keys it holds.
  expect(toHex(pair.keyId)).toBe(w.key_id);
  return pair;
}

/** The TS ring the Rust `Vec<DeliveryRingKey>` stands for: the first entry current, the second previous. */
function ringOf(c: Case): DeliveryKeyRing | null {
  const entries = c.ring.map(r => (typeof r === "string" ? vectors.keys[r] : r));
  if (entries.length === 0) return null;
  return {
    current: pairFrom(entries[0]),
    previous: entries[1] ? pairFrom(entries[1]) : null,
  };
}

describe("deposit-peek vectors: the TS opener answers what the file says", () => {
  it("states the wire constants the Rust port hard-codes", () => {
    expect(vectors.constants).toEqual({
      wire_version: DEPOSIT_WIRE_VERSION,
      header_bytes: DEPOSIT_HEADER_BYTES,
      class_bytes: DEPOSIT_CLASS_BYTES,
      max_classes: DEPOSIT_MAX_CLASSES,
    });
  });

  it("a group deposit answers its group id and nothing else does", () => {
    const oks = vectors.cases.flatMap(c => ("ok" in c.expect ? [c.expect.ok] : []));
    const groups = oks.filter(o => o.kind === DEPOSIT_KIND.GROUP);
    expect(groups.length).toBeGreaterThanOrEqual(6);
    expect(groups.map(o => o.group_id)).toContain(GROUP_ID);
    for (const o of groups) expect(o.group_id).not.toBe("");
    for (const o of oks.filter(o => o.kind !== DEPOSIT_KIND.GROUP)) expect(o.group_id).toBe("");
  });

  it("covers every kind, every tell, both keys and every refusal the opener makes", () => {
    const oks = vectors.cases.flatMap(c => ("ok" in c.expect ? [c.expect.ok] : []));
    expect(new Set(oks.map(o => o.kind))).toEqual(
      new Set([0x02, 0x03, 0x04, 0x05, 0x06, 0x12, 0x13, 0x14, 0x20, 0x7f]),
    );
    expect(new Set(oks.map(o => o.tell))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6]));
    const refusals = new Set(
      vectors.cases.flatMap(c => ("refusal" in c.expect ? [c.expect.refusal] : [])),
    );
    for (const name of [
      "DEPOSIT_MALFORMED:size",
      "DEPOSIT_MALFORMED:version",
      "no_suite",
      "unsupported_suite",
      "DEPOSIT_KEY_UNKNOWN",
      "DEPOSIT_UNOPENABLE",
      "pad-length",
      "pad-not-zero",
      "pad-class",
      "DEPOSIT_KIND_UNKNOWN",
      "DEPOSIT_TELL_UNKNOWN",
      "DEPOSIT_KIND_MISMATCH",
      "DEPOSIT_HINT_MALFORMED",
      "GROUP_PAYLOAD_MALFORMED",
      "mailbox_id_invalid",
      "ring_key_malformed",
    ]) {
      expect(refusals).toContain(name);
    }
  });

  const done = new Map<string, Uint8Array>();
  for (const c of vectors.cases) {
    it(c.name, () => {
      const deposit = resolve(c, done);
      done.set(c.name, deposit);
      let result: unknown;
      try {
        const ring = ringOf(c);
        // An empty ring holds no key: the TS opener cannot be built one, so it is the refusal by definition.
        if (ring === null) throw new DepositError("DEPOSIT_KEY_UNKNOWN", "an empty ring");
        const opened = openDeposit(deposit, c.mailbox_id, ring);
        result = {
          ok: {
            kind: opened.kind,
            tell: opened.tell,
            sender_user_id: opened.senderUserId,
            sender_device_id: opened.senderDeviceId,
            group_id: groupIdOf(opened),
          },
        };
      } catch (err) {
        result = { refusal: refusalName(err) };
      }
      expect(result).toEqual(c.expect);
    });
  }
});
