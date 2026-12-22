/**
 * A handshake's bytes, corrupted every way a sender can write them, never throw out of the
 * opener ("named only" made safe).
 *
 * `openHandshakeEnvelope` catches the sender's faults BY NAME (`isEnvelopeFault`) and lets
 * anything else throw as it came, because anything else is this device's own fault. That is
 * only as sound as every parser a sender's bytes reach naming its refusals: one decoder that
 * let a `TypeError` out (`credentialWire`'s text reader, invalid UTF-8 in `user_id`) turned
 * one deposit into a mailbox stopped at it for good — the throw leaves the opener, leaves the
 * deposit's transaction, and `DepositPipeline.processPage` stops the page there, every page.
 *
 * So this sweep holds the contract, not one parser:
 * - every byte of a real handshake envelope flipped, and every truncation of it;
 * - the sealed layer's INSIDE (only a sender can write it: the seal authenticates it),
 *   resealed to the responder after a corruption: every byte of the header and of the
 *   credential flipped, and targeted field edits (invalid UTF-8 in every text field, every
 *   length, unknown versions, suites and session-suite sets, a broken inner framing);
 * - in both domains (a call's invite reaches the same opener, `CallCrypto.openFromMember`);
 * - and one such deposit in a page between two good ones: both good ones are applied.
 *
 * Every open answers `{ ok: false }` with a reason; none throws.
 */
import * as SecureStore from "expo-secure-store";

import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import {
  openDirectEnvelope,
  type DecryptDirectMessageResult,
} from "@/core/use-cases/messages/decryptDirectMessage";
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { openHandshake, sealHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { decodeHandshakeEnvelope, encodeHandshakeEnvelope } from "@/data/crypto/v2/directEnvelope";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { hybridEncrypt } from "@/data/crypto/hybrid/HybridKem";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import type { ReadVia, Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import {
  ALICE,
  ALICE_DEVICE,
  BOB,
  BOB_DEVICE,
  freshKeys,
  judge,
  judgeDevice,
  party,
  prekeyStore,
  type Party,
} from "../helpers/v2Party";

// Thousands of opens, each a hybrid unseal: past jest's 5 s by design.
jest.setTimeout(600_000);

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

const NOW_MS = Date.parse("2026-09-20T12:00:00.000Z");
const SERVER_TIME = { nowMs: () => NOW_MS };
const keys = freshKeys();
const utf8 = (t: string) => new TextEncoder().encode(t);
/** Not UTF-8 at all: what B-1's sender wrote into `user_id`. */
const NOT_UTF8 = new Uint8Array([0xff, 0xfe, 0xfd]);

type Domain = "msg" | "call";

let alice: Party;
let bob: Party;
let aliceDb: LocalDbFixture;
let bobDb: LocalDbFixture;
let aliceStore: RatchetSessionStore;
let bobStore: RatchetSessionStore;
let bobFloors: SuiteFloorRepository;
let bobWrap: Uint8Array;
let bobSalt: Uint8Array;
let bobPrekeys: ReturnType<typeof prekeyStore>;

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  alice = party(ALICE, ALICE_DEVICE, 0x10);
  bob = party(BOB, BOB_DEVICE, 0x40);
  aliceDb = await makeLocalDb();
  bobDb = await makeLocalDb();
  bobWrap = await getWrapKey("bob-root");
  bobSalt = deriveInstallSalt(bobWrap);
  aliceStore = new RatchetSessionStore(
    new RatchetSessionRepository(aliceDb.db as never),
    "alice-root",
    new SuiteFloorRepository(aliceDb.db as never),
  );
  bobFloors = new SuiteFloorRepository(bobDb.db as never);
  bobStore = new RatchetSessionStore(
    new RatchetSessionRepository(bobDb.db as never),
    "bob-root",
    bobFloors,
  );
});
afterEach(async () => {
  resetDeliveryRegistry();
  await aliceDb.close();
  await bobDb.close();
});

/**
 * Alice seals `n` messages to Bob in `domain`, each committed as a send commits it: the first
 * starts the session, every later one carries the same handshake, so each is a
 * handshake envelope a responder opens from nothing.
 */
async function aliceSeals(n: number, domain: Domain): Promise<Uint8Array[]> {
  bobPrekeys = prekeyStore(bob, bobWrap, domain);
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const run = async (sessionsVia: ReadVia) =>
      encryptDirectMessage(
        {
          plaintext: utf8(`m${i}`),
          targets: [
            {
              userId: bob.userId,
              deviceId: bob.deviceId,
              accountPublicKey: bob.account.publicKey,
              roster: bob.roster(),
            },
          ],
          nowIso: new Date(NOW_MS).toISOString(),
          nowMs: NOW_MS,
        },
        {
          prekeyBundle: rpcPrekeyBundle({
            invoke: jest.fn().mockResolvedValue(bob.bundle()),
          } as never),
          sessionsVia,
          selfDeviceId: alice.deviceId,
          selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
          selfCredential: async () => encodeCredential(alice.signedCredential),
          installSalt: deriveInstallSalt(await getWrapKey("alice-root")),
          freshRatchetKeys: keys.ratchet,
          freshRatchetKeysS2,
          freshEphemeralKeys: keys.ephemeral,
          freshOuterSealKeys: keys.outer,
          serverTime: SERVER_TIME,
          servedSignedPrekeyId: async () => ({ kind: "unknown", detail: "not asked" }),
          ...(domain === "msg"
            ? { domain: "msg" as const, sessions: aliceStore }
            : {
                domain: "call" as const,
                sessions: aliceStore,
                callFloors: new SuiteFloorRepository(aliceDb.db as never),
              }),
        },
      );
    let raise: () => Promise<void> = async () => {};
    const result = await aliceDb.db.runInTransaction(async (tx: Tx) => {
      const sealed = await run(tx);
      const adapter = new DirectMessageCryptoAdapter(
        async () => ({ sessions: aliceStore }) as never,
      );
      raise = await adapter.commitSessions(tx, sealed.sessions, new Date(NOW_MS).toISOString());
      return sealed;
    });
    // The anchors after the commit, as the deposit path's after-commit runs them.
    await raise();
    const envelope = result.envelopes.get(bob.deviceId);
    if (!envelope) throw new Error(`not sealed: ${JSON.stringify(result.refused)}`);
    out.push(envelope);
  }
  return out;
}

/** Bob opens `envelope` from Alice in his own transaction; nothing is committed. */
async function bobOpens(
  envelope: Uint8Array,
  domain: Domain,
  tx?: Tx,
): Promise<DecryptDirectMessageResult> {
  const open = (via: Tx) =>
    openDirectEnvelope(
      envelope,
      { senderUserId: alice.userId, nowMs: NOW_MS, via },
      {
        prekeySecrets: bobPrekeys,
        selfDeviceId: bob.deviceId,
        wrapKey: bobWrap,
        installSalt: bobSalt,
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
        ...(domain === "msg"
          ? { domain: "msg" as const, sessions: bobStore }
          : { domain: "call" as const, sessions: bobStore, callFloors: bobFloors }),
      },
    );
  return tx ? open(tx) : bobDb.db.runInTransaction(open);
}

/** The sealed layer's inside, as only a sender can write it. */
interface Inner {
  headerBytes: Uint8Array;
  credentialBytes: Uint8Array;
  ratchetEnvelope: Uint8Array;
}

function innerOf(envelope: Uint8Array): Inner {
  const parts = decodeHandshakeEnvelope(envelope);
  const opened = openHandshake(parts.sealedHandshake, {
    x25519SecretKey: bob.identity.secretKey,
    mlkemSecretKey: MlKem.keygenFromSeed(bob.identityMlkemSeed).secretKey,
  });
  return {
    headerBytes: opened.headerBytes,
    credentialBytes: encodeCredential(alice.signedCredential),
    ratchetEnvelope: parts.ratchetEnvelope,
  };
}

const bobSealKeys = () => ({
  x25519PublicKey: bob.identity.publicKey,
  mlkemPublicKey: bob.credential.mlkemPub,
});

/** A handshake envelope whose seal carries this header and credential, made to Bob's keys. */
function resealed(inner: Inner, headerBytes: Uint8Array, credentialBytes: Uint8Array) {
  const sealed = sealHandshake(
    { suite: 2, headerBytes, senderCredential: credentialBytes },
    bobSealKeys(),
    keys.outer(),
  );
  return encodeHandshakeEnvelope(sealed, inner.ratchetEnvelope);
}

const u32 = (n: number) =>
  new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** A seal whose inner plaintext is `inner` as given: the inner framing is the sender's too. */
function sealedRaw(innerBytes: Uint8Array, ratchetEnvelope: Uint8Array, suite = 2) {
  const s = hybridEncrypt(innerBytes, keys.outer(), bobSealKeys(), suite);
  const sealed = cat(
    new Uint8Array([4, suite]),
    u32(s.senderX25519PublicKey.length),
    s.senderX25519PublicKey,
    u32(s.mlkemCiphertext.length),
    s.mlkemCiphertext,
    u32(s.nonce.length),
    s.nonce,
    u32(s.ciphertext.length),
    s.ciphertext,
  );
  return encodeHandshakeEnvelope(sealed, ratchetEnvelope);
}

/** The credential's fields, in its wire order, as `credentialWire` frames them. */
function credentialOf(fields: Partial<Record<CredentialField, Uint8Array>>, head = [3, 1]) {
  const c = alice.signedCredential;
  const base: Record<CredentialField, Uint8Array> = {
    user_id: utf8(c.userId),
    device_id: utf8(c.deviceId),
    ed25519_pub: c.ed25519Pub,
    x25519_pub: c.x25519Pub,
    mlkem_pub: c.mlkemPub,
    delivery_keys_hash: c.deliveryKeysHash,
    created_at: utf8(c.createdAt),
    expires_at: utf8(c.expiresAt),
    account_sig: c.accountSig,
  };
  const all = { ...base, ...fields };
  return cat(new Uint8Array(head), canonicalBytes(CREDENTIAL_FIELDS.map(f => all[f])));
}
const CREDENTIAL_FIELDS = [
  "user_id",
  "device_id",
  "ed25519_pub",
  "x25519_pub",
  "mlkem_pub",
  "delivery_keys_hash",
  "created_at",
  "expires_at",
  "account_sig",
] as const;
type CredentialField = (typeof CREDENTIAL_FIELDS)[number];
const CREDENTIAL_TEXT: readonly CredentialField[] = [
  "user_id",
  "device_id",
  "created_at",
  "expires_at",
];

/** The suite-2 header (wire version 3) from its parts, as `pqxdhWire` frames them. */
function headerOf(
  inner: Inner,
  edit: {
    head?: number[];
    ik?: Uint8Array;
    ek?: Uint8Array;
    spkId?: Uint8Array;
    ctSpk?: Uint8Array;
    opk?: { id: Uint8Array; ct: Uint8Array } | null;
    trailing?: Uint8Array;
  },
) {
  // The real header's parts, read by position (version 3: 5 bytes, then frames).
  const h = inner.headerBytes;
  const frames: Uint8Array[] = [];
  let at = 5;
  while (at < h.length) {
    const len = (h[at] << 24) | (h[at + 1] << 16) | (h[at + 2] << 8) | h[at + 3];
    frames.push(h.slice(at + 4, at + 4 + len));
    at += 4 + len;
  }
  const [ik, ek, spkId, ctSpk, opkId, ctOpk] = frames;
  const opk = edit.opk === undefined ? (opkId ? { id: opkId, ct: ctOpk } : null) : edit.opk;
  const head = edit.head ?? [h[0], h[1], opk ? 1 : 0, h[3], h[4]];
  const fields = [edit.ik ?? ik, edit.ek ?? ek, edit.spkId ?? spkId, edit.ctSpk ?? ctSpk];
  if (opk) fields.push(opk.id, opk.ct);
  return cat(new Uint8Array(head), canonicalBytes(fields), edit.trailing ?? new Uint8Array());
}

/** Bob opens each; none throws, each is refused with a reason. */
async function everyRefused(cases: ReadonlyArray<[string, Uint8Array]>, domain: Domain) {
  const thrown: string[] = [];
  const opened: string[] = [];
  for (const [name, envelope] of cases) {
    let result: DecryptDirectMessageResult;
    try {
      result = await bobOpens(envelope, domain);
    } catch (err) {
      thrown.push(`${name}: ${(err as Error)?.name}: ${(err as Error)?.message}`);
      continue;
    }
    if (result.ok) opened.push(name);
    else expect(typeof result.reason).toBe("string");
  }
  // MUTATION (credentialWire's text reader unwrapped): every invalid-UTF-8 case of the
  // credential throws `TypeError` — B-1, the mailbox stopped at one deposit.
  expect(thrown).toEqual([]);
  expect(opened).toEqual([]);
}

const flipped = (bytes: Uint8Array, i: number) => {
  const out = bytes.slice();
  out[i] ^= 0x5a;
  return out;
};

function targetedCases(inner: Inner): Array<[string, Uint8Array]> {
  const cases: Array<[string, Uint8Array]> = [];
  const cred = (name: string, bytes: Uint8Array) =>
    cases.push([`credential ${name}`, resealed(inner, inner.headerBytes, bytes)]);
  const head = (name: string, bytes: Uint8Array) =>
    cases.push([`header ${name}`, resealed(inner, bytes, inner.credentialBytes)]);

  // The credential: every text field not UTF-8, empty; every field one byte short and long.
  for (const f of CREDENTIAL_TEXT) {
    cred(`${f} not UTF-8`, credentialOf({ [f]: NOT_UTF8 }));
    cred(`${f} a lone continuation byte`, credentialOf({ [f]: new Uint8Array([0x80]) }));
    cred(`${f} empty`, credentialOf({ [f]: new Uint8Array() }));
  }
  const c = alice.signedCredential;
  const fixed: Array<[CredentialField, Uint8Array]> = [
    ["ed25519_pub", c.ed25519Pub],
    ["x25519_pub", c.x25519Pub],
    ["mlkem_pub", c.mlkemPub],
    ["delivery_keys_hash", c.deliveryKeysHash],
    ["account_sig", c.accountSig],
  ];
  for (const [f, v] of fixed) {
    cred(`${f} one byte short`, credentialOf({ [f]: v.slice(1) }));
    cred(`${f} one byte long`, credentialOf({ [f]: cat(v, new Uint8Array([0])) }));
  }
  cred("created_at not a time", credentialOf({ created_at: utf8("yesterday") }));
  for (const v of [0, 1, 2, 4, 255]) cred(`version ${v}`, credentialOf({}, [v, 1]));
  for (const s of [0, 2, 3, 255]) cred(`suite ${s}`, credentialOf({}, [3, s]));
  cred("a trailing byte", cat(credentialOf({}), new Uint8Array([0])));
  cred("empty", new Uint8Array());
  cred("a length past the end", cat(new Uint8Array([3, 1]), u32(0xffffffff)));

  // The header: versions, suites, flags, session-suite sets, texts, lengths, trailing.
  const h = inner.headerBytes;
  for (const v of [0, 1, 2, 4, 255])
    head(`version ${v}`, headerOf(inner, { head: [v, ...h.slice(1, 5)] }));
  for (const s of [0, 1, 3, 255])
    head(`suite ${s}`, headerOf(inner, { head: [h[0], s, ...h.slice(2, 5)] }));
  head("an unknown flag", headerOf(inner, { head: [h[0], h[1], h[2] | 0x80, h[3], h[4]] }));
  head(
    "the one-time flag without its fields",
    headerOf(inner, { head: [h[0], h[1], 1, h[3], h[4]], opk: null }),
  );
  for (const bits of [0x0000, 0xffff, 0x8002, 0x0001, 0x0004]) {
    head(
      `session suites 0x${bits.toString(16)}`,
      headerOf(inner, { head: [h[0], h[1], h[2], bits >> 8, bits & 0xff] }),
    );
  }
  head("spk_id not UTF-8", headerOf(inner, { spkId: NOT_UTF8 }));
  head("spk_id empty", headerOf(inner, { spkId: new Uint8Array() }));
  head("opk_id not UTF-8", headerOf(inner, { opk: { id: NOT_UTF8, ct: new Uint8Array(1088) } }));
  head(
    "opk_id empty",
    headerOf(inner, { opk: { id: new Uint8Array(), ct: new Uint8Array(1088) } }),
  );
  head("IK_i short", headerOf(inner, { ik: new Uint8Array(31) }));
  head("EK long", headerOf(inner, { ek: new Uint8Array(33) }));
  head("IK_i all zero (small order)", headerOf(inner, { ik: new Uint8Array(32) }));
  head("EK all zero (small order)", headerOf(inner, { ek: new Uint8Array(32) }));
  head("CT_spk short", headerOf(inner, { ctSpk: new Uint8Array(1087) }));
  head("CT_spk all zero", headerOf(inner, { ctSpk: new Uint8Array(1088) }));
  head("a trailing byte", headerOf(inner, { trailing: new Uint8Array([0]) }));
  head("empty", new Uint8Array());
  head("truncated in its flags", h.slice(0, 2));

  // The inner framing and the seal's own declaration.
  const r = inner.ratchetEnvelope;
  const framed = (...f: Uint8Array[]) => canonicalBytes(f);
  cases.push(["inner: credential missing", sealedRaw(framed(inner.headerBytes), r)]);
  cases.push(["inner: empty", sealedRaw(new Uint8Array(), r)]);
  cases.push([
    "inner: a trailing byte",
    sealedRaw(cat(framed(inner.headerBytes, inner.credentialBytes), new Uint8Array([7])), r),
  ]);
  cases.push(["inner: a length past the end", sealedRaw(cat(u32(0x7fffffff), h), r)]);
  cases.push(["inner: a negative length", sealedRaw(cat(u32(0xfffffff0), h), r)]);
  cases.push([
    "seal declares suite 1 over a suite-2 header",
    sealedRaw(framed(inner.headerBytes, inner.credentialBytes), r, 1),
  ]);
  return cases;
}

describe("a handshake envelope corrupted by its sender never throws out of the opener", () => {
  it("every byte of the envelope flipped, and every truncation", async () => {
    const [envelope] = await aliceSeals(1, "msg");
    const cases: Array<[string, Uint8Array]> = [];
    for (let i = 0; i < envelope.length; i++) cases.push([`flip ${i}`, flipped(envelope, i)]);
    for (let n = 0; n < envelope.length; n++) cases.push([`first ${n}`, envelope.slice(0, n)]);
    cases.push(["a trailing byte", cat(envelope, new Uint8Array([0]))]);
    await everyRefused(cases, "msg");
    // The envelope as sealed still opens: the sweep refused corruptions, not everything.
    expect(await bobOpens(envelope, "msg")).toMatchObject({ ok: true });
  });

  it("every byte of the sealed header and of the credential flipped, resealed by the sender", async () => {
    const [envelope] = await aliceSeals(1, "msg");
    const inner = innerOf(envelope);
    const cases: Array<[string, Uint8Array]> = [];
    for (let i = 0; i < inner.headerBytes.length; i++) {
      cases.push([
        `header flip ${i}`,
        resealed(inner, flipped(inner.headerBytes, i), inner.credentialBytes),
      ]);
    }
    for (let i = 0; i < inner.credentialBytes.length; i++) {
      cases.push([
        `credential flip ${i}`,
        resealed(inner, inner.headerBytes, flipped(inner.credentialBytes, i)),
      ]);
    }
    await everyRefused(cases, "msg");
  });

  it.each(["msg", "call"] as const)(
    "%s: invalid UTF-8 in every text field, every length, unknown versions, suites and sets",
    async domain => {
      const [envelope] = await aliceSeals(1, domain);
      const inner = innerOf(envelope);
      // The credential the sender sealed reads back exactly (the builder above is the wire's).
      expect(credentialOf({})).toEqual(inner.credentialBytes);
      expect(headerOf(inner, {})).toEqual(inner.headerBytes);
      await everyRefused(targetedCases(inner), domain);
    },
  );
});

describe("a page with such a deposit between two good ones applies both", () => {
  const MAILBOX = "0123456789abcdef0123456789abcdef";
  const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
  const delivery = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));

  /** A deposit carrying `envelope` from Alice's device. */
  const served = (seq: number, envelope: Uint8Array): ServedDeposit =>
    ({
      seq,
      blob: toBase64(
        sealDeposit({
          suite: 1,
          mailboxId: MAILBOX,
          recipient: {
            x25519Pub: delivery.x25519Pub,
            mlkemPub: delivery.mlkemPub,
            deliveryKeysHash: delivery.hash,
          },
          kind: DEPOSIT_KIND.HANDSHAKE,
          senderUserId: ALICE,
          senderDeviceId: ALICE_DEVICE,
          body: envelope,
          tell: DEPOSIT_TELL.NOTHING,
        }),
      ),
      deposited_min: Math.floor(NOW_MS / 60_000),
      door_kind: "contact",
    }) as ServedDeposit;

  it.each([
    ["the credential's user_id not UTF-8 (B-1)", "user_id"],
    ["the credential's expires_at not UTF-8", "expires_at"],
  ] as const)("%s", async (_name, field) => {
    const [good1, , good2] = await aliceSeals(3, "msg");
    const inner = innerOf(good1);
    const bad = resealed(inner, inner.headerBytes, credentialOf({ [field]: NOT_UTF8 }));

    const applied: number[] = [];
    resetDeliveryRegistry();
    registerDmEvent("message.new", { apply: async e => void applied.push(e.mailboxSeq) });
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const errors = jest.spyOn(logger, "error").mockImplementation(() => undefined);

    const byte = new Map<number, Uint8Array>([
      [10, good1],
      [11, bad],
      [12, good2],
    ]);
    const server = new FakeMailboxServer(MAILBOX);
    const pipeline = new DepositPipeline({
      db: bobDb.db,
      // The production opener's shape (`openEnvelopeRaw` → the outcome): the open in the
      // deposit's transaction, its session committed there; a refusal settles by name; a
      // throw leaves the opener as it came.
      opener: {
        open: async ({ mailboxSeq, depositedMin, deposit }, tx): Promise<OpenOutcome> => {
          const opened = await bobOpens(byte.get(mailboxSeq)!, "msg", tx);
          if (!opened.ok) {
            return { kind: "refused", reason: `open:${opened.reason}`, detail: opened.detail };
          }
          const pending = await bobStore.sealInto(tx, {
            peerUserId: opened.session.peerUserId,
            peerDeviceId: opened.session.peerDeviceId,
            state: opened.session.state,
            nowIso: new Date(NOW_MS).toISOString(),
            write:
              opened.session.target.kind === "handshake"
                ? { kind: "handshake", activate: true }
                : {
                    kind: "receive",
                    sessionId: opened.session.state.sessionId,
                    version: opened.session.target.version,
                    activate: true,
                  },
            handshakes: opened.session.handshakes,
          });
          void pending;
          if (opened.consumedOneTimePrekeyId) bobPrekeys.consume(opened.consumedOneTimePrekeyId);
          return {
            kind: "event",
            event: {
              type: "message.new",
              eventId: `e${mailboxSeq}`,
              body: {} as never,
              sender: { userId: ALICE, deviceId: ALICE_DEVICE },
              depositedMin,
              mailboxSeq,
              depositKind: deposit.kind,
            },
          };
        },
        reverify: async () => {
          throw new Error("nothing was kept opened");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender's roster is held");
      },
      rosters: {
        isFresh: async () => true,
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async () => true,
        readReplyDoor: async () => ({ userId: ALICE, rosterCurrent: true }),
      },
      waiting: new DepositWaitingRepository(bobDb.db as never),
      seen: new DmEventsSeenRepository(bobDb.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: delivery, previous: null }),
      readHeld: async (seqs: readonly number[]) =>
        server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
    });
    const page = [10, 11, 12].map(seq => served(seq, byte.get(seq)!));
    server.deposits.push(...page);

    // MUTATION (credentialWire's text reader unwrapped): the page stops at 11
    // (`mailbox.deposit_failed`), 12 is never applied, and every later page stops there too.
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(12);
    expect(applied).toEqual([10, 12]);
    expect(errors).not.toHaveBeenCalledWith("mailbox.deposit_failed", expect.anything());
  });
});
