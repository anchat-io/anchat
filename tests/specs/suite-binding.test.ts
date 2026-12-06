/**
 * The cipher suite on every object, and BOUND to it.
 *
 * `cipher-suite.test.ts` holds the declaration on message payloads. This holds
 * the rest, and what that one could not: with a second suite registered
 * (`helpers/otherSuite`), an object made under suite 1 and presented as suite 2
 * must fail for the right reason: the signature does not cover those bytes, the
 * key the seal was derived through is another key, the two copies of the suite
 * disagree. Each object type has the three facts apart:
 *
 *   - STRIPPED  the object names no suite: `MissingSuiteError` / its own verdict;
 *   - UNKNOWN   it names one this build cannot read: `UnsupportedSuiteError` /
 *               its own verdict, never a decrypt failure or a bad signature;
 *   - SWAPPED   it names another KNOWN suite than the one it was made under:
 *               refused as tamper (a signature over other bytes, a seal that
 *               does not open, a named mismatch).
 *
 * RULE FOR THIS FILE: every assertion traces to a binding stated in
 * `cipherSuite.ts`; the MUTATION lines say which removal would make it fail.
 */
import nacl from "tweetnacl";

import { toBase64 } from "@/data/crypto/utils/encoding";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  CURRENT_SUITE,
  MissingSuiteError,
  SuiteMismatchError,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";
import {
  canonicalDeviceCredential,
  canonicalDeviceRemoval,
  canonicalGroupStateLink,
  canonicalRosterBase,
  canonicalSignedPrekey,
  deviceKeysHash,
} from "@/data/crypto/v2/canonical";
import { acceptGenesis, extendChain } from "@/data/crypto/v2/rosterChain";
import { cosignedBytes } from "@/data/crypto/v2/roster";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  parseGroupStateLinkBlob,
  serializeGroupStateLinkBlob,
} from "@/data/crypto/v2/groupStateWire";
import {
  signGroupStateLink,
  verifyGroupStateLink,
  GENESIS_PREV_HASH,
} from "@/data/crypto/v2/groupState";
import { verifyPrekeyBundle, type PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { decodeCredential, encodeCredential } from "@/data/crypto/v2/credentialWire";
import { recoveryCancelBytes, vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { joinChallengeBytes, joinDenyBytes } from "@/data/crypto/v2/joinProtocol";
import { retryRequestBytes } from "@/data/crypto/v2/retryRequest";
import { initiateHandshake, respondToHandshake, transcriptHash } from "@/data/crypto/v2/pqxdh";
import { encodeHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { openHandshake, sealHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import {
  initialHeaderKeys,
  openHeader,
  sealHeader,
  type RatchetHeader,
} from "@/data/crypto/v2/ratchetHeader";
import { decrypt, encrypt, sessionFromHandshake } from "@/data/crypto/v2/ratchetSession";
import {
  decryptGroupMessage,
  encryptGroupMessage,
  mintSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import { archiveKeyId, openArchiveMessage, sealArchiveMessage } from "@/data/crypto/v2/archiveKey";
import { openRecoveryVault, sealRecoveryVault } from "@/data/crypto/v2/recoveryVault";
import {
  openMessageContent,
  sealMessageContent,
  sealSessionState,
  openSessionState,
} from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  encodeRemovalEvidence,
  verifyRemovalEvidence,
} from "@/infrastructure/auth/revocationEvidence";
import { parseOwedSession } from "@/infrastructure/auth/sessionBindingProof";
import { OTHER_SUITE, registerOtherSuite } from "../helpers/otherSuite";
import { genesis, next, renewed, testAccount, testDevice } from "../helpers/rosterChain";

let unregister: () => void;
beforeAll(() => {
  runRngHealthCheck();
  unregister = registerOtherSuite();
});
afterAll(() => unregister());

const UNKNOWN = 9;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
const phone = testDevice(alice, "ios-phone", 0x21);

describe("every signed object carries the suite in the bytes that are signed", () => {
  const roster = genesis(alice, phone);
  const credential = phone.credential;
  const spk = {
    suite: CURRENT_SUITE.id,
    sessionSuites: 1,
    deviceId: "ios-phone",
    spkId: "spk-1",
    spkSeq: 1,
    x25519SpkPub: new Uint8Array(32).fill(3),
    mlkemSpkPub: new Uint8Array(1184).fill(4),
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  const link = {
    suite: CURRENT_SUITE.id,
    conversationId: "c-1",
    seq: 0,
    prevStateHash: GENESIS_PREV_HASH,
    members: [
      { userId: "alice", accountPublicKey: alice.identity.publicKey, role: "OWNER" as const },
    ],
    proof: null,
    authorUserId: "alice",
    createdAt: "2026-09-04T10:00:00.000Z",
  };
  const removal = {
    suite: CURRENT_SUITE.id,
    namespace: "example-ns",
    userId: alice.userId,
    gatewayDeviceId: "did",
    deviceId: "ios-phone",
    rosterVersion: 2,
    signedAt: "2026-10-31T12:00:00.000Z",
  };

  it.each([
    ["a roster link", (s: number) => canonicalRosterBase({ ...roster, suite: s })],
    ["a device credential", (s: number) => canonicalDeviceCredential({ ...credential, suite: s })],
    ["a device's keys hash", (s: number) => deviceKeysHash({ ...credential, suite: s })],
    ["a signed prekey", (s: number) => canonicalSignedPrekey({ ...spk, suite: s })],
    ["a group-state link", (s: number) => canonicalGroupStateLink({ ...link, suite: s })],
    ["a device removal", (s: number) => canonicalDeviceRemoval({ ...removal, suite: s })],
    [
      "a vanish",
      (s: number) =>
        vanishBytes({
          suite: s,
          userId: "u",
          rosterVersion: 2,
          nonce: new Uint8Array(16),
          timestamp: "t",
        }),
    ],
    [
      "a recovery cancel",
      (s: number) =>
        recoveryCancelBytes({
          suite: s,
          userId: "u",
          pendingRosterHash: new Uint8Array(32),
          createdAt: "t",
        }),
    ],
    [
      "an approver's challenge",
      (s: number) =>
        joinChallengeBytes({
          suite: s,
          userId: "u",
          deviceId: "d",
          nonceA: new Uint8Array(32),
          createdAt: "t",
        }),
    ],
    [
      "an approver's denial",
      (s: number) => joinDenyBytes({ suite: s, userId: "u", deviceId: "d", createdAt: "t" }),
    ],
    [
      "a retry request",
      (s: number) =>
        retryRequestBytes({
          suite: s,
          requestId: "r",
          userId: "u",
          deviceId: "d",
          conversationId: "c",
          senderUserId: "s",
          retryClass: "session",
          items: [],
          requestedAt: "t",
        }),
    ],
  ])("%s: the bytes under suite 2 are not the bytes under suite 1", (_name, bytesUnder) => {
    // MUTATION: the suite left out of the canonical bytes — a signature made
    // under one suite verifies under another.
    expect(hex(bytesUnder(CURRENT_SUITE.id))).not.toBe(hex(bytesUnder(OTHER_SUITE)));
  });

  it.each([
    ["a roster link", (s: number) => canonicalRosterBase({ ...roster, suite: s })],
    ["a device credential", (s: number) => canonicalDeviceCredential({ ...credential, suite: s })],
    ["a signed prekey", (s: number) => canonicalSignedPrekey({ ...spk, suite: s })],
    ["a group-state link", (s: number) => canonicalGroupStateLink({ ...link, suite: s })],
    ["a device removal", (s: number) => canonicalDeviceRemoval({ ...removal, suite: s })],
  ])(
    "%s is not written under a suite this build cannot read, or under none",
    (_name, bytesUnder) => {
      expect(() => bytesUnder(UNKNOWN)).toThrow(UnsupportedSuiteError);
      expect(() => bytesUnder(0)).toThrow(MissingSuiteError);
    },
  );
});

describe("a roster link", () => {
  const g = genesis(alice, phone);
  const blob = () => JSON.parse(serializeRosterBlob(g)) as Record<string, unknown>;
  const parse = (b: Record<string, unknown>) =>
    parseRosterBlob(JSON.stringify(b), toBase64(g.accountSig), toBase64(g.cosig));

  it("is accepted as signed", () => {
    expect(acceptGenesis(g, alice.userId, alice.identity.publicKey, null).kind).toBe("extended");
  });

  it("swapped to another known suite after signing, is refused as a signature that fails", () => {
    const swapped = parse({ ...blob(), suite: OTHER_SUITE });
    expect(swapped.suite).toBe(OTHER_SUITE);
    // MUTATION: the suite outside the signed bytes — the swap is accepted.
    expect(acceptGenesis(swapped, alice.userId, alice.identity.publicKey, null)).toMatchObject({
      kind: "refused",
      reason: "bad-cosignature",
    });
    // The co-signed bytes themselves differ.
    expect(hex(cosignedBytes(swapped))).not.toBe(hex(cosignedBytes(g)));
  });

  it("stripped, is refused by name, not as a malformed blob", () => {
    const b = blob();
    delete b.suite;
    expect(() => parse(b)).toThrow(MissingSuiteError);
  });

  it("under a suite nobody knows, is refused by name", () => {
    expect(() => parse({ ...blob(), suite: UNKNOWN })).toThrow(UnsupportedSuiteError);
  });

  it("carries the suite of the credential it embeds, signed with it", () => {
    const b = blob();
    const auth = b.authorization as { credential: Record<string, unknown> };
    delete auth.credential.suite;
    expect(() => parse(b)).toThrow(MissingSuiteError);
    auth.credential.suite = UNKNOWN;
    expect(() => parse(b)).toThrow(UnsupportedSuiteError);
  });
});

describe("a credential renewal", () => {
  it("moves the window and nothing else: a renewal that also changes the suite is refused", () => {
    const g = genesis(alice, phone);
    const later = "2026-09-26T00:00:00.000Z";
    const honest = renewed(phone, later);
    const head = acceptGenesis(g, alice.userId, alice.identity.publicKey, null);
    if (head.kind !== "extended") throw new Error("the genesis must be accepted");
    const renewing = (credential: typeof honest.credential) =>
      next(alice, g, { renew: { ...honest, credential }, by: phone, issuedAt: later });
    expect(
      extendChain(head.head, renewing(honest.credential), alice.identity.publicKey),
    ).toMatchObject({
      kind: "extended",
    });
    // MUTATION: the suite left out of the renewal rule — a renewal that changes
    // the primitives the keys are for is read as the same device.
    expect(
      extendChain(
        head.head,
        renewing({ ...honest.credential, suite: OTHER_SUITE }),
        alice.identity.publicKey,
      ),
    ).toMatchObject({ kind: "refused", reason: "renewal-malformed" });
  });
});

describe("a device credential", () => {
  const signed = signDeviceCredential(phone.credential, alice.identity);

  it("is a binary object whose suite byte is declared and signed", () => {
    const wire = encodeCredential(signed);
    expect(wire[1]).toBe(CURRENT_SUITE.id);
    const swapped = encodeCredential(signed);
    swapped[1] = OTHER_SUITE;
    // Parses (a known suite), and the account's signature does not cover it.
    const read = decodeCredential(swapped);
    expect(read.suite).toBe(OTHER_SUITE);
    expect(
      nacl.sign.detached.verify(
        canonicalDeviceCredential(read),
        read.accountSig,
        alice.identity.publicKey,
      ),
    ).toBe(false);
  });
});

describe("a prekey bundle", () => {
  const credential = signDeviceCredential(phone.credential, alice.identity);
  const spkFields = {
    suite: CURRENT_SUITE.id,
    sessionSuites: 1,
    deviceId: phone.deviceId,
    spkId: "spk-1",
    spkSeq: 1,
    x25519SpkPub: new Uint8Array(32).fill(3),
    mlkemSpkPub: new Uint8Array(1184).fill(4),
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  const good = (): PrekeyBundle => ({
    credential,
    deliveryKeys: { x25519Pub: phone.delivery.x25519Pub, mlkemPub: phone.delivery.mlkemPub },
    signedPrekey: {
      ...spkFields,
      deviceSig: nacl.sign.detached(canonicalSignedPrekey(spkFields), phone.secretKey),
    },
  });
  const verdict = (b: PrekeyBundle) =>
    verifyPrekeyBundle(
      b,
      alice.identity.publicKey,
      genesis(alice, phone),
      Date.parse("2026-09-26T00:00:00.000Z"),
    );

  it("is accepted as signed", () => {
    expect(verdict(good())).toEqual({ ok: true });
  });

  it("a credential relabelled to another known suite fails the account's signature", () => {
    const b = good();
    b.credential = { ...b.credential, suite: OTHER_SUITE };
    // MUTATION: the credential suite outside the signed bytes — accepted.
    expect(verdict(b)).toEqual({ ok: false, reason: "bad-credential-signature" });
  });

  it("a signed prekey relabelled to another known suite fails the device's signature", () => {
    const b = good();
    b.signedPrekey = { ...b.signedPrekey, suite: OTHER_SUITE };
    expect(verdict(b)).toEqual({ ok: false, reason: "bad-prekey-signature" });
  });

  it("names an unknown or absent suite as that, on the credential and on the prekey", () => {
    for (const [suite, reason] of [
      [UNKNOWN, "unsupported-suite"],
      [0, "no-suite"],
    ] as const) {
      const c = good();
      c.credential = { ...c.credential, suite };
      expect(verdict(c)).toMatchObject({ ok: false, reason });
      const s = good();
      s.signedPrekey = { ...s.signedPrekey, suite };
      expect(verdict(s)).toMatchObject({ ok: false, reason });
    }
  });
});

describe("a group-state link", () => {
  const fields = {
    suite: CURRENT_SUITE.id,
    conversationId: "c-1",
    seq: 0,
    prevStateHash: GENESIS_PREV_HASH,
    members: [
      { userId: "alice", accountPublicKey: alice.identity.publicKey, role: "OWNER" as const },
    ],
    proof: null,
    authorUserId: "alice",
    createdAt: "2026-09-04T10:00:00.000Z",
  };
  const signed = signGroupStateLink(fields, alice.identity);

  it("verifies as signed, and not under another suite", () => {
    expect(verifyGroupStateLink(signed, alice.identity.publicKey)).toEqual({ ok: true });
    // MUTATION: the suite outside the signed bytes.
    expect(
      verifyGroupStateLink({ ...signed, suite: OTHER_SUITE }, alice.identity.publicKey),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("is read from a blob only with a suite this build knows", () => {
    const blob = JSON.parse(serializeGroupStateLinkBlob(fields)) as Record<string, unknown>;
    const sig = toBase64(signed.authorSig);
    const parse = (b: Record<string, unknown>) => parseGroupStateLinkBlob(JSON.stringify(b), sig);
    expect(parse(blob).suite).toBe(CURRENT_SUITE.id);
    const stripped = { ...blob };
    delete stripped.suite;
    expect(() => parse(stripped)).toThrow(MissingSuiteError);
    expect(() => parse({ ...blob, suite: UNKNOWN })).toThrow(UnsupportedSuiteError);
  });
});

describe("a handshake", () => {
  const x = (b: number) => nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(b));
  const idI = x(1);
  const idR = x(2);
  const eph = x(3);
  const spk = x(4);
  const spkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(5));
  const bundle = () => ({
    sessionSuites: 1,
    identityPub: idR.publicKey,
    spkId: "spk-1",
    signedPrekeyPub: spk.publicKey,
    signedPrekeyMlkemPub: spkMlkem.publicKey,
  });
  const self = {
    identitySecret: idI.secretKey,
    identityPub: idI.publicKey,
    ephemeralSecret: eph.secretKey,
    ephemeralPub: eph.publicKey,
  };
  const responder = {
    identitySecret: idR.secretKey,
    identityPub: idR.publicKey,
    signedPrekeySecret: spk.secretKey,
    signedPrekeyPub: spk.publicKey,
    signedPrekeyMlkemSecret: spkMlkem.secretKey,
    signedPrekeyMlkemPub: spkMlkem.publicKey,
  };

  const S1 = { suite: CURRENT_SUITE.id, initiatorSuites: 1 };
  const ADMIT = { accepted: 1, floor: 1, responderSuites: 1 };

  it("derives another root under another suite: the transcript binds it", () => {
    const initiated = initiateHandshake(bundle(), self, "msg", S1);
    // The same offer, its suite edited in flight to another known one: the
    // responder refuses a suite it does not accept before deriving anything, and the transcript under it is another one.
    expect(() =>
      respondToHandshake({ ...initiated.offer, suite: OTHER_SUITE }, responder, "msg", ADMIT),
    ).toThrow(/suite-not-accepted/);
    const transcriptUnder = (suite: number) =>
      transcriptHash({
        domain: "msg",
        suite,
        initiatorIdentityPub: idI.publicKey,
        responderIdentityPub: idR.publicKey,
        ephemeralPub: eph.publicKey,
        signedPrekeyPub: spk.publicKey,
        signedPrekeyMlkemPub: spkMlkem.publicKey,
        signedPrekeyCiphertext: initiated.offer.signedPrekeyCiphertext,
      });
    // MUTATION: the suite left out of the transcript — both sides agree on a
    // root whichever suite the header names.
    expect(hex(transcriptUnder(OTHER_SUITE))).not.toBe(hex(transcriptUnder(CURRENT_SUITE.id)));
    expect(hex(transcriptUnder(CURRENT_SUITE.id))).toBe(hex(initiated.transcript));
    expect(hex(respondToHandshake(initiated.offer, responder, "msg", ADMIT).rootKey)).toBe(
      hex(initiated.rootKey),
    );
  });

  it("is never started on a suite this build cannot read", () => {
    expect(() =>
      initiateHandshake(bundle(), self, "msg", { suite: UNKNOWN, initiatorSuites: 1 }),
    ).toThrow(UnsupportedSuiteError);
    expect(() =>
      transcriptHash({
        domain: "msg",
        suite: 0,
        initiatorIdentityPub: idI.publicKey,
        responderIdentityPub: idR.publicKey,
        ephemeralPub: eph.publicKey,
        signedPrekeyPub: spk.publicKey,
        signedPrekeyMlkemPub: spkMlkem.publicKey,
        signedPrekeyCiphertext: new Uint8Array(1088),
      }),
    ).toThrow(MissingSuiteError);
  });

  describe("sealed to the recipient device", () => {
    const rx = x(6);
    const rm = MlKem.keygenFromSeed(new Uint8Array(64).fill(7));
    const outer = x(8);
    const initiated = initiateHandshake(bundle(), self, "msg", S1);
    const headerBytes = encodeHandshakeOffer(initiated.offer);
    const credential = encodeCredential(signDeviceCredential(phone.credential, alice.identity));
    const seal = (suite = CURRENT_SUITE.id) =>
      sealHandshake(
        { suite, headerBytes, senderCredential: credential },
        { x25519PublicKey: rx.publicKey, mlkemPublicKey: rm.publicKey },
        { x25519SecretKey: outer.secretKey, x25519PublicKey: outer.publicKey },
      );
    const open = (bytes: Uint8Array) =>
      openHandshake(bytes, { x25519SecretKey: rx.secretKey, mlkemSecretKey: rm.secretKey });

    it("opens as sealed", () => {
      expect(open(seal()).headerBytes).toEqual(headerBytes);
    });

    it("the key is derived through the suite: an edited byte opens nothing", () => {
      const edited = seal();
      edited[1] = OTHER_SUITE;
      // MUTATION: the suite not in the KDF info — the edited byte changes nothing.
      expect(() => open(edited)).toThrow(/did not open/);
    });

    it("names an unknown or absent suite before anything is derived", () => {
      const unknown = seal();
      unknown[1] = UNKNOWN;
      expect(() => open(unknown)).toThrow(UnsupportedSuiteError);
      const none = seal();
      none[1] = 0;
      expect(() => open(none)).toThrow(MissingSuiteError);
    });

    it("a seal and a header that name different suites are a mismatch", () => {
      expect(() => open(seal(OTHER_SUITE))).toThrow(SuiteMismatchError);
    });
  });
});

describe("a ratchet header", () => {
  const header = (suite: number): RatchetHeader => ({
    suite,
    ratchetPublic: new Uint8Array(32).fill(1),
    mlkemRatchetPublic: new Uint8Array(1184).fill(2),
    kemCiphertext: new Uint8Array(1088).fill(3),
    previousChainLength: 0,
    messageNumber: 0,
    senderDeviceId: "ios-device",
  });
  const key = new Uint8Array(32).fill(9);

  it("names its suite inside the box, and refuses an unknown or absent one by name", () => {
    expect(openHeader(sealHeader(header(CURRENT_SUITE.id), key), [key])?.header.suite).toBe(
      CURRENT_SUITE.id,
    );
    expect(() => sealHeader(header(UNKNOWN), key)).toThrow(UnsupportedSuiteError);
    expect(() => sealHeader(header(0), key)).toThrow(MissingSuiteError);
  });

  it("a session refuses a header of another suite, as its own fact", () => {
    const rootKey = nacl.randomBytes(32);
    const hk = initialHeaderKeys(rootKey);
    const keys = (b: number) => {
      const x25519Secret = new Uint8Array(32).fill(b);
      const mlkemSeed = new Uint8Array(64).fill(b);
      return {
        x25519Secret,
        x25519Public: nacl.scalarMult.base(x25519Secret),
        mlkemSeed,
        mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
      };
    };
    const bobKeys = keys(2);
    const alice = sessionFromHandshake({
      suite: CURRENT_SUITE.id,
      rootKey,
      ourKeys: keys(1),
      peerKeys: { x25519Public: bobKeys.x25519Public, mlkemPublic: bobKeys.mlkemPublic },
      sendHeaderKey: hk.initiatorToResponder,
      receiveHeaderKey: hk.responderToInitiator,
      senderDeviceId: "alice-device",
      installSalt: nacl.randomBytes(16),
    });
    const bob = sessionFromHandshake({
      suite: CURRENT_SUITE.id,
      rootKey,
      ourKeys: bobKeys,
      peerKeys: null,
      sendHeaderKey: hk.responderToInitiator,
      receiveHeaderKey: hk.initiatorToResponder,
      senderDeviceId: "bob-device",
      installSalt: nacl.randomBytes(16),
    });
    const sent = encrypt(alice, new TextEncoder().encode("hi"), keys(3), 1_700_000_000_000);
    expect(decrypt(bob, sent.message, 1_700_000_000_000)).toMatchObject({ ok: true });
    // MUTATION: the header's suite not compared with the session's.
    expect(decrypt({ ...bob, suite: OTHER_SUITE }, sent.message, 1_700_000_000_000)).toEqual({
      ok: false,
      reason: "suite-mismatch",
    });
  });
});

describe("a group message", () => {
  it("is bound to its suite by the key it is derived through and by the signature", () => {
    const sender = mintSenderKey({
      groupId: "g",
      senderUserId: "u",
      senderDeviceId: "d",
      epoch: 1,
      groupStateHash: new Uint8Array(32).fill(5),
      chainKey: new Uint8Array(32).fill(1),
      signingSeed: new Uint8Array(32).fill(2),
      mintedAtMs: 1,
    });
    const sent = encryptGroupMessage(
      sender,
      new TextEncoder().encode("hello"),
      sender.groupStateHash,
    );
    const peer: PeerSenderKey = {
      groupId: "g",
      senderUserId: "u",
      senderDeviceId: "d",
      epoch: 1,
      chainKey: new Uint8Array(32).fill(1),
      signingPublicKey: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(2)).publicKey,
      messageNumber: 0,
      skipped: [],
    };
    expect(sent.message.context.suite).toBe(CURRENT_SUITE.id);
    expect(decryptGroupMessage(peer, sent.message, 1)).toMatchObject({ ok: true });
    const relabelled = {
      ...sent.message,
      context: { ...sent.message.context, suite: OTHER_SUITE },
    };
    // MUTATION: the suite outside the context — the relabelled message opens.
    expect(decryptGroupMessage(peer, relabelled, 1)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });
});

describe("an archive message", () => {
  it("is bound to its suite by the key it is derived through and by the signature", () => {
    const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
    const raw = new Uint8Array(32).fill(8);
    const key = { groupId: "g", keyId: archiveKeyId(raw), key: raw };
    const sealed = sealArchiveMessage({
      key,
      senderUserId: "u",
      senderDeviceId: "d",
      plaintext: new TextEncoder().encode("hello"),
      signingSecretKey: account.secretKey,
      nonce: new Uint8Array(24).fill(1),
    });
    expect(sealed.context.suite).toBe(CURRENT_SUITE.id);
    expect(
      openArchiveMessage({ key, message: sealed, signerPublicKey: account.publicKey }),
    ).toMatchObject({
      ok: true,
    });
    const relabelled = { ...sealed, context: { ...sealed.context, suite: OTHER_SUITE } };
    expect(
      openArchiveMessage({ key, message: relabelled, signerPublicKey: account.publicKey }),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });
});

describe("a local sealed blob", () => {
  const wrapKey = new Uint8Array(32).fill(0x42);
  const raw = (sealed: string) => Uint8Array.from(Buffer.from(sealed, "base64"));
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  it("is suite(1) ‖ nonce(24) ‖ box(suite(1) ‖ data), the suite twice", () => {
    const sealed = raw(sealSessionState("state", wrapKey));
    expect(sealed[0]).toBe(CURRENT_SUITE.id);
    expect(sealed.length).toBe(1 + 24 + (1 + 5) + 16);
    expect(openSessionState(b64(sealed), wrapKey)).toBe("state");
  });

  it("an outer byte edited to another known suite is a named mismatch, not a decrypt failure", () => {
    const sealed = raw(sealSessionState("state", wrapKey));
    sealed[0] = OTHER_SUITE;
    // MUTATION: the inner byte not compared with the outer one.
    expect(() => openSessionState(b64(sealed), wrapKey)).toThrow(SuiteMismatchError);
  });

  it("an unknown outer byte is the reader's fact, an absent one an older blob's", () => {
    const sealed = raw(sealSessionState("state", wrapKey));
    sealed[0] = UNKNOWN;
    expect(() => openSessionState(b64(sealed), wrapKey)).toThrow(UnsupportedSuiteError);
    sealed[0] = 0;
    expect(() => openSessionState(b64(sealed), wrapKey)).toThrow(MissingSuiteError);
  });

  it("a blob of the shape before the suite (nonce ‖ box) is refused, not read", () => {
    const nonce = nacl.randomBytes(24);
    const old = new Uint8Array([
      ...nonce,
      ...nacl.secretbox(new TextEncoder().encode("state"), nonce, wrapKey),
    ]);
    expect(() => openSessionState(b64(old), wrapKey)).toThrow();
  });

  it("the own-copy prefix keeps its role and takes the same body", () => {
    const sealed = sealMessageContent("hello", wrapKey);
    expect(sealed.startsWith("anc3:")).toBe(true);
    expect(raw(sealed.slice(5))[0]).toBe(CURRENT_SUITE.id);
    expect(openMessageContent(sealed, wrapKey)).toBe("hello");
    const edited = raw(sealed.slice(5));
    edited[0] = OTHER_SUITE;
    expect(() => openMessageContent("anc3:" + b64(edited), wrapKey)).toThrow(SuiteMismatchError);
  });
});

describe("the recovery vault", () => {
  const vaultKey = new Uint8Array(32).fill(0x33);
  const seed = new Uint8Array(32).fill(0x44);

  it("is suite(1) ‖ box(suite(1) ‖ R_seed), and opens as sealed", () => {
    const sealed = sealRecoveryVault(seed, vaultKey);
    expect(sealed.vault[0]).toBe(CURRENT_SUITE.id);
    expect(sealed.vault.length).toBe(1 + 1 + 32 + 16);
    expect(openRecoveryVault(sealed, vaultKey)).toEqual(seed);
  });

  it("an edited outer byte, an unknown one and an absent one are each named", () => {
    const sealed = sealRecoveryVault(seed, vaultKey);
    const withByte = (b: number) => ({
      ...sealed,
      vault: new Uint8Array([b, ...sealed.vault.slice(1)]),
    });
    expect(() => openRecoveryVault(withByte(OTHER_SUITE), vaultKey)).toThrow(SuiteMismatchError);
    expect(() => openRecoveryVault(withByte(UNKNOWN), vaultKey)).toThrow(UnsupportedSuiteError);
    expect(() => openRecoveryVault(withByte(0), vaultKey)).toThrow(MissingSuiteError);
  });
});

describe("a removal statement", () => {
  const g = genesis(alice, phone);
  const removal = (over: Record<string, unknown> = {}) => {
    const text = encodeRemovalEvidence(
      {
        namespace: "example-ns",
        userId: alice.userId,
        gatewayDeviceId: "did",
        deviceId: "ios-gone",
        head: {
          roster_blob: serializeRosterBlob({
            ...g,
            devices: [],
            revoked: [
              {
                deviceId: "ios-gone",
                revokedAt: g.issuedAt,
                profileAtRemoval: { state: "none" as const },
              },
            ],
            primaryDeviceId: "",
          }),
          account_sig: toBase64(g.accountSig),
          cosig: toBase64(g.cosig),
        },
        removal: "in-head",
        signedAt: "2026-10-31T12:00:00.000Z",
      },
      alice.identity,
    );
    return JSON.stringify({ ...(JSON.parse(text) as object), ...over });
  };
  const own = {
    namespace: "example-ns",
    gatewayDeviceId: "did",
    accountPublicKey: alice.identity.publicKey,
    userId: null,
    deviceId: null,
  };

  it("holds as signed, and not with the suite swapped, stripped or unknown", () => {
    expect(verifyRemovalEvidence(removal(), own)).toMatchObject({ ok: true });
    expect(verifyRemovalEvidence(removal({ suite: OTHER_SUITE }), own)).toMatchObject({
      ok: false,
      kind: "invalid",
      reason: expect.stringContaining("does not verify"),
    });
    // The reader's fact is not the gateway's fault.
    expect(verifyRemovalEvidence(removal({ suite: UNKNOWN }), own)).toMatchObject({
      ok: false,
      kind: "unsupported-suite",
    });
    expect(verifyRemovalEvidence(removal({ suite: undefined }), own)).toMatchObject({
      ok: false,
      kind: "invalid",
      reason: expect.stringContaining("no cipher suite"),
    });
  });
});

describe("the keys a server kept for a removed device", () => {
  it("are read only with a suite this build knows", () => {
    const wire = (suite: unknown) => ({
      device_id: "ios-gone",
      session_device_id: "A".repeat(43),
      binding_sig: toBase64(new Uint8Array(64).fill(1)),
      session_key_sig: "sig",
      session_key_jwk: "jwk",
      device_keys: {
        suite,
        ed25519_pub: toBase64(new Uint8Array(32).fill(1)),
        x25519_pub: toBase64(new Uint8Array(32).fill(2)),
        mlkem_pub: toBase64(new Uint8Array(1184).fill(3)),
      },
    });
    expect(parseOwedSession(wire(CURRENT_SUITE.id))).toMatchObject({ ok: true });
    expect(parseOwedSession(wire(undefined))).toMatchObject({ ok: false });
    expect(parseOwedSession(wire(UNKNOWN))).toMatchObject({ ok: false });
  });
});
