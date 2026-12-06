/**
 * The group log's wire, one set of vectors for both sides.
 *
 * The wire is the client's (src/data/crypto/v2/glogWire.ts); the server reads it
 * byte for byte (serverless/oramahost/glog.go). This spec WRITES
 * tests/vectors/glog-wire.json from glogWire.ts itself — entries assembled by
 * `assembleEntry`, every hashed message, and clear halves that must be refused —
 * and holds the file to what glogWire.ts builds now, so a change on either side
 * fails one of the two: here, or `TestGlog_clientWireVectors` in oramahost.
 *
 *   WRITE_GLOG_VECTORS=1 ./node_modules/.bin/jest specs/glog-wire-vectors   (after a deliberate wire change)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519PublicKey, ed25519Sign, sha256 } from "@/data/crypto/core";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  adminSigMessage,
  appendMessage,
  assembleEntry,
  boxIdOf,
  boxPutMessage,
  encodeClearWire,
  entryHash,
  hexOf,
  ownerCallMessage,
  ownerSigMessage,
  receiptMessage,
  slotMessage,
  slotReceiptMessage,
  GLOG_MAX_CLASS_NO_SET,
  GLOG_MAX_CLASS_SET,
  MLKEM768_PUBLIC_BYTES,
  ZERO_HASH,
  type AssembledEntry,
  type GlogClear,
} from "@/data/crypto/v2/glogWire";

const FILE = join(__dirname, "..", "vectors", "glog-wire.json");
const seed = (b: number) => new Uint8Array(32).fill(b);
const pub = (b: number) => ed25519PublicKey(seed(b));
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const RECEIPT_SEED = 0x5e;

const LOG_ID = new Uint8Array(32).fill(0x07);
const kem = (b: number) => ({
  x25519: new Uint8Array(32).fill(b),
  mlkem: new Uint8Array(MLKEM768_PUBLIC_BYTES).fill(b),
});

type Built = { name: string; e: AssembledEntry; admin?: number; owner?: number };

function build(
  name: string,
  clear: Omit<GlogClear, "sealedLen">,
  opts: { admin?: number; owner?: number; removal?: Uint8Array; max?: number } = {},
): Built {
  const e = assembleEntry({
    clear,
    body: new TextEncoder().encode(`body of ${name}`),
    stateKey: new Uint8Array(32).fill(0x33),
    removal: opts.removal
      ? {
          link: opts.removal,
          stateKeyOld: new Uint8Array(32).fill(0x34),
          nonce: new Uint8Array(24).fill(0x35),
        }
      : undefined,
    signAdmin: opts.admin !== undefined ? m => ed25519Sign(seed(opts.admin!), m) : undefined,
    signOwner: opts.owner !== undefined ? m => ed25519Sign(seed(opts.owner!), m) : undefined,
    maxClass: opts.max ?? (clear.set ? GLOG_MAX_CLASS_SET : GLOG_MAX_CLASS_NO_SET),
  });
  return { name, e, admin: opts.admin, owner: opts.owner };
}

function vectors() {
  const genesis = build(
    "genesis",
    {
      v: 1,
      logId: LOG_ID,
      rev: 0,
      prevHash: ZERO_HASH,
      nonce: new Uint8Array(24).fill(1),
      set: {
        setGen: 0,
        tokens: [pub(1), pub(2)],
        wraps: [new Uint8Array(40).fill(9)],
        ownerWrap: new Uint8Array(48).fill(8),
      },
      admin: { adminGen: 0, adminPubNext: pub(3) },
      owner: { ownerGen: 0, ownerPubNext: pub(4), ownerKemNext: kem(0x44) },
      root: { rootSeq: 0, prevRootHash: ZERO_HASH, adminsCommit: new Uint8Array(32).fill(0xac) },
    },
    { admin: 3, owner: 4 },
  );
  const g = genesis.e;
  const prev1 = entryHash(LOG_ID, 0, ZERO_HASH, g.parts);
  const keys = build("member keys", {
    v: 1,
    logId: LOG_ID,
    rev: 1,
    prevHash: prev1,
    nonce: new Uint8Array(24).fill(2),
    keys: true,
  });
  const prev2 = entryHash(LOG_ID, 1, prev1, keys.e.parts);
  const removal = build(
    "removal rekey",
    {
      v: 1,
      logId: LOG_ID,
      rev: 2,
      prevHash: prev2,
      nonce: new Uint8Array(24).fill(3),
      set: { setGen: 1, tokens: [pub(11)], wraps: [], ownerWrap: new Uint8Array(0) },
      admin: { adminGen: 1, adminPubNext: pub(5) },
    },
    { admin: 3, removal: new TextEncoder().encode("the removal link") },
  );
  const prev3 = entryHash(LOG_ID, 2, prev2, removal.e.parts);
  const transfer = build(
    "owner transfer root",
    {
      v: 1,
      logId: LOG_ID,
      rev: 3,
      prevHash: prev3,
      nonce: new Uint8Array(24).fill(4),
      set: {
        setGen: 2,
        tokens: [pub(12), pub(13)],
        wraps: [new Uint8Array(10).fill(1), new Uint8Array(11).fill(2)],
        ownerWrap: new Uint8Array(20).fill(3),
      },
      owner: { ownerGen: 1, ownerPubNext: pub(6), ownerKemNext: kem(0x66) },
      root: { rootSeq: 1, prevRootHash: prev1, adminsCommit: new Uint8Array(32).fill(0xad) },
      restate: true,
    },
    { owner: 4 },
  );
  const prev4 = entryHash(LOG_ID, 3, prev3, transfer.e.parts);
  const leave = build("leave", {
    v: 1,
    logId: LOG_ID,
    rev: 4,
    prevHash: prev4,
    nonce: new Uint8Array(24).fill(5),
    endsSelf: true,
  });
  const prev5 = entryHash(LOG_ID, 4, prev4, leave.e.parts);
  // A FULL checkpoint: `full` right after `set`, the one rekey the
  // server lets use the 2 MiB class (a light rekey stops at 512 KiB).
  const full = build(
    "full checkpoint",
    {
      v: 1,
      logId: LOG_ID,
      rev: 5,
      prevHash: prev5,
      nonce: new Uint8Array(24).fill(7),
      set: {
        setGen: 3,
        tokens: [pub(14)],
        wraps: [new Uint8Array(12).fill(4)],
        ownerWrap: new Uint8Array(0),
      },
      full: true,
    },
    { admin: 5 },
  );
  const prev6 = entryHash(LOG_ID, 5, prev5, full.e.parts);
  // Only the owner deletes: under the owner key the transfer made the log's.
  const del = build(
    "owner delete",
    {
      v: 1,
      logId: LOG_ID,
      rev: 6,
      prevHash: prev6,
      nonce: new Uint8Array(24).fill(6),
      final: "delete",
    },
    { owner: 6 },
  );

  const entries = [genesis, keys, removal, transfer, leave, full, del].map(
    ({ name, e, admin, owner }) => {
      const h = entryHash(LOG_ID, e.rev, e.prevHash, e.parts);
      const c = e.clear;
      return {
        name,
        log_id: hexOf(LOG_ID),
        rev: e.rev,
        prev_hash: hexOf(e.prevHash),
        clear: b64(e.parts.clear),
        sealed: b64(e.parts.sealed),
        removal_sealed: e.parts.removalSealed ? b64(e.parts.removalSealed) : "",
        class: e.entryClass,
        append_msg: hexOf(appendMessage(LOG_ID, e.rev, e.prevHash, e.parts)),
        entry_hash: hexOf(h),
        receipt: b64(ed25519Sign(seed(RECEIPT_SEED), receiptMessage(LOG_ID, e.rev, h))),
        owner_call_msg: hexOf(
          ownerCallMessage(
            "group-log-append",
            LOG_ID,
            sha256(appendMessage(LOG_ID, e.rev, e.prevHash, e.parts)),
            29912400,
            3,
          ),
        ),
        admin_pub: admin !== undefined ? hexOf(pub(admin)) : "",
        owner_pub: owner !== undefined ? hexOf(pub(owner)) : "",
        // What the server must read from the clear.
        want: {
          sealed_len: c.sealedLen,
          set_gen: c.set ? c.set.setGen : -1,
          tokens: c.set ? c.set.tokens.map(hexOf) : [],
          wraps: c.set ? c.set.wraps.length : 0,
          owner_wrap: c.set ? hexOf(c.set.ownerWrap) : "",
          admin_gen: c.admin ? c.admin.adminGen : -1,
          admin_pub_next: c.admin ? hexOf(c.admin.adminPubNext) : "",
          owner_gen: c.owner ? c.owner.ownerGen : -1,
          owner_pub_next: c.owner ? hexOf(c.owner.ownerPubNext) : "",
          root_seq: c.root ? c.root.rootSeq : -1,
          restate: !!c.restate,
          ends_self: !!c.endsSelf,
          keys: !!c.keys,
          final: c.final ?? "",
          full: !!c.full,
          sig_admin: admin !== undefined,
          sig_owner: owner !== undefined,
        },
      };
    },
  );

  const blob = new Uint8Array(16384).fill(5);
  const box = new Uint8Array(561).fill(6);
  const messages = {
    receipt_pub: hexOf(pub(RECEIPT_SEED)),
    admin_sig_msg: hexOf(adminSigMessage(new TextEncoder().encode("body"))),
    owner_sig_msg: hexOf(ownerSigMessage(new TextEncoder().encode("body"))),
    slot_msg: hexOf(slotMessage(LOG_ID, 2, 7, blob)),
    slot_receipt_msg: hexOf(slotReceiptMessage(LOG_ID, pub(1), 2, 8, sha256(blob))),
    box_put_msg: hexOf(boxPutMessage(LOG_ID, 2, box)),
    box_id: hexOf(boxIdOf(box)),
    owner_call_msg: hexOf(
      ownerCallMessage("group-log-read", LOG_ID, new Uint8Array(32).fill(0xee), 29912400, 9),
    ),
  };

  // Clear halves the server must refuse (GLOG_MALFORMED), each one fault.
  const head = (v = "1", rev = "1"): Array<string | Uint8Array> => [
    "anchat-glog-clear-v1",
    v,
    LOG_ID,
    rev,
    prev1,
    new Uint8Array(24).fill(2),
    new Uint8Array([0, 0, 0, 16]),
  ];
  const wire = (body: Uint8Array) => b64(encodeClearWire({ body, sigAdmin: null, sigOwner: null }));
  const body = (f: Array<string | Uint8Array>) => canonicalBytes(f);
  const malformed = {
    "version 2": wire(body(head("2"))),
    "a rev with a leading zero": wire(body(head("1", "01"))),
    "tags out of order": wire(body([...head(), "keys", "ends_self"])),
    "a tag twice": wire(body([...head(), "keys", "keys"])),
    "an unknown tag": wire(body([...head(), "kick"])),
    "a final that is neither": wire(body([...head(), "final", "vanish"])),
    "a token of 31 bytes": wire(
      body([...head(), "set", "1", "1", new Uint8Array(31), "0", new Uint8Array(0)]),
    ),
    "full without set": wire(body([...head(), "full"])),
    "full before set": wire(
      body([...head(), "full", "set", "1", "1", pub(1), "0", new Uint8Array(0)]),
    ),
    "a set cut short": wire(body([...head(), "set", "1", "2", pub(1)])),
    "a byte after the last frame": wire(new Uint8Array([...body(head()), 0])),
    "a signature of 63 bytes": b64(
      canonicalBytes([
        "anchat-glog-clear-wire-v1",
        body(head()),
        new Uint8Array(63),
        new Uint8Array(0),
      ]),
    ),
    "the wire's label": b64(
      canonicalBytes(["anchat-glog-clear-v1", body(head()), new Uint8Array(0), new Uint8Array(0)]),
    ),
  };
  return { entries, messages, malformed };
}

describe("glog-wire.json is what glogWire.ts builds", () => {
  it("holds (WRITE_GLOG_VECTORS=1 writes it)", () => {
    const text = `${JSON.stringify(vectors(), null, 2)}\n`;
    if (process.env.WRITE_GLOG_VECTORS === "1") writeFileSync(FILE, text);
    // MUTATION: a change to the wire on the client side with the file left as it
    // was — the server would refuse every entry the app writes.
    expect(readFileSync(FILE, "utf8")).toBe(text);
  });
});
