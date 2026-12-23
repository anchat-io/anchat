/**
 * One deposit sealed to one device (`sealDepositFor`).
 *
 * What is real: the sender certificate (minted with the device's signing key,
 * for the recipient device and this moment), the sealed layer it goes into,
 * and the deposit's outer seal to the recipient's delivery key, opened here
 * with that key's private half. What is scripted: the pairwise ratchet step
 * (`encryptDirectMessage`), so the test can see what it was handed — the
 * door's bundle as the only source of prekeys, the deposit's own transaction
 * as the only road to the sessions.
 */
jest.mock("@/core/use-cases/messages/encryptDirectMessage", () => ({
  encryptDirectMessage: jest.fn(),
}));
jest.mock("@/core/use-cases/deviceIdentity/memberTrust", () => ({
  ...jest.requireActual("@/core/use-cases/deviceIdentity/memberTrust"),
  localMemberTrust: jest.fn(),
}));

import {
  DirectMessageCryptoAdapter,
  FirstContactNotHandshakeError,
  HandoverSessionAnsweredError,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { RosterProofUnfitError } from "@/infrastructure/delivery/rosterProofSource";
import * as depositModule from "@/data/crypto/v2/deposit";
import { parseCanonical } from "@/data/crypto/v2/canonical";
import type { DepositTarget } from "@/infrastructure/crypto/DirectMessageCrypto";
import { NoDeviceSealedError } from "@/infrastructure/crypto/directTargets";
import { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import {
  encryptDirectMessage,
  type EncryptDirectMessageDeps,
} from "@/core/use-cases/messages/encryptDirectMessage";
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import {
  rpcPrekeyBundle,
  servedPrekeyBundle,
  verifiedAdvertisement,
} from "@/core/use-cases/session/establishSession";
import type { PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { DEPOSIT_KIND, DEPOSIT_TELL, openDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE, ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { encodeDmReceipt, openDmEventLayer, readDmEvent } from "@/data/crypto/v2/dmEvent";
import { parseSenderCert, recipientBinding } from "@/data/crypto/v2/senderCert";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { ALICE, ALICE_DEVICE, BOB, BOB_DEVICE, party } from "../helpers/v2Party";

const mockEncrypt = encryptDirectMessage as jest.MockedFunction<typeof encryptDirectMessage>;
const mockTrust = localMemberTrust as jest.MockedFunction<typeof localMemberTrust>;

const alice = party(ALICE, ALICE_DEVICE, 10);
const bob = party(BOB, BOB_DEVICE, 40);
const MAILBOX = "0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-10-28T10:00:00.000Z");
const TX = { marker: "the deposit's transaction" } as never;

/** Bob's bundle as the door served it, read into its typed form (the transport's job). */
let bobBundle: PrekeyBundle;
beforeAll(async () => {
  const answer = await rpcPrekeyBundle({ invoke: (async () => bob.bundle()) as never })(
    BOB,
    BOB_DEVICE,
    "msg",
  );
  if (!answer.ok) throw new Error("fixture bundle unreadable");
  bobBundle = answer.bundle;
});

const target = (): DepositTarget => ({
  userId: BOB,
  deviceId: BOB_DEVICE,
  credentialSuite: CURRENT_SUITE.id,
  deliveryX25519Pub: bob.delivery.x25519Pub,
  deliveryMlkemPub: bob.delivery.mlkemPub,
  deliveryKeysHash: bob.delivery.hash,
  mailboxId: MAILBOX,
  prekeyBundle: bobBundle,
});

const self = () => ({
  deviceSigningKey: alice.deviceSigning.secretKey,
  ownRosterVersion: 1,
  serverNowMs: NOW,
});

let sealedInto: unknown[];
let rpcCalls: number;
/** What the store's view for a held key (`holding`) was handed, and what was saved through it. */
let heldViews: unknown[];
let savedThroughView: unknown[];

function adapter() {
  sealedInto = [];
  rpcCalls = 0;
  heldViews = [];
  savedThroughView = [];
  return new DirectMessageCryptoAdapter(
    async () =>
      ({
        selfUserId: ALICE,
        selfDeviceId: ALICE_DEVICE,
        selfAccountPublicKey: alice.account.publicKey,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        serverTime: { nowMs: () => NOW },
        ownRoster: { find: async () => ({ roster_version: 1, self_revoked_at: null }) },
        peerTrust: {},
        // The account plane must not be reached by a deposit seal.
        rpc: {
          invoke: async () => {
            rpcCalls += 1;
            throw new Error("rpc called");
          },
        },
        sessions: {
          sealInto: async (tx: unknown) => {
            sealedInto.push(tx);
            return { raise: async () => {} };
          },
          holding: (held: unknown) => {
            heldViews.push(held);
            return {
              view: held,
              sealInto: async (tx: unknown) => {
                savedThroughView.push(tx);
                return { raise: async () => {} };
              },
            };
          },
        },
        loadDeviceSigningKey: async () => alice.deviceSigning.secretKey,
      }) as never,
  );
}

/** A reply door as a first contact carries it. */
const REPLY_DOOR = {
  replyDoorToken: "Y2xhaW1z.bWFj",
  replyDoorId: "door-1",
  replyDoorExpiresAtMin: 1,
};
/** The body below is a receipt, a control: its copies tell nothing (`tellOf`). */
const CONTROL = { tell: DEPOSIT_TELL.NOTHING };
/** A request is the event a first contact carries: what its deposit tells. */
const REQUEST = { tell: DEPOSIT_TELL.REQUEST, firstContact: REPLY_DOOR };

const body = encodeDmReceipt({
  eventId: "0".repeat(32),
  conversationId: "33333333-3333-4333-8333-333333333333",
  readThrough: NOW * 1024,
});

beforeEach(() => {
  mockTrust.mockResolvedValue({
    userId: BOB,
    accountPublicKey: bob.account.publicKey,
    roster: bob.roster(),
  });
  mockEncrypt.mockReset();
});

/** The encryption, in a session of `suite`: it resolves the plaintext with that suite. */
function sealsAs(envelopeKind: number, suite = 1) {
  mockEncrypt.mockImplementation(async input => ({
    envelopes: new Map([
      [
        BOB_DEVICE,
        new Uint8Array([
          envelopeKind,
          ...(typeof input.plaintext === "function" ? input.plaintext(suite) : input.plaintext),
        ]),
      ],
    ]),
    sessions: [
      { peerUserId: BOB, peerDeviceId: BOB_DEVICE, state: {} as never, expected: "absent" },
    ],
    refused: [],
    oneTimePrekeyExhausted: [],
    timing: { load_ms: 0, handshake_ms: 0, crypto_ms: 0, handshakes: 1, ratchets: 0 },
  }));
}

describe("sealDepositFor", () => {
  it("seals one device's deposit, its certificate bound to that device and this moment", async () => {
    sealsAs(ENVELOPE_HANDSHAKE);
    const out = await adapter().sealDepositFor(TX, body, target(), self(), CONTROL);
    expect(out.kind).toBe(DEPOSIT_KIND.HANDSHAKE);

    // The recipient opens the outer seal with its delivery key.
    const opened = openDeposit(out.blob, MAILBOX, { current: bob.delivery, previous: null });
    expect(opened).toMatchObject({
      kind: DEPOSIT_KIND.HANDSHAKE,
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      tell: DEPOSIT_TELL.NOTHING,
    });
    // Inside the envelope: the event, with the certificate and sealed_at put in.
    const plaintext = opened.body.subarray(1);
    expect(readDmEvent(plaintext, 1).type).toBe("receipt");
    const { extensions } = openDmEventLayer(plaintext);
    expect(extensions.sealedAtMs).toBe(NOW);
    const cert = parseSenderCert(extensions.senderCert!);
    expect(cert).toMatchObject({
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      rosterVersion: 1,
    });
    // MUTATION: the certificate bound to the account, not the device — any of
    // Bob's devices, or another account's, would accept it.
    expect(
      Buffer.from(cert.recipientBinding).equals(
        Buffer.from(recipientBinding(BOB, BOB_DEVICE, cert.epoch)),
      ),
    ).toBe(true);
    expect(verifyEd25519Strict(cert.signature, cert.body, alice.deviceSigning.publicKey)).toBe(
      true,
    );
  });

  it("loads and saves the session with the wrap key the seal's turn holds", async () => {
    sealsAs(ENVELOPE_RATCHET);
    const held = new HeldWrapKey("root", new Uint8Array(32).fill(3));
    await adapter().sealDepositFor(TX, body, target(), self(), CONTROL, held);
    // MUTATION (`held` ignored): the store itself, which reads the Keychain inside `tx`.
    expect(heldViews).toEqual([held]);
    expect((mockEncrypt.mock.calls[0][1].sessions as unknown as { view: unknown }).view).toBe(held);
    expect(savedThroughView).toEqual([TX]);
    expect(sealedInto).toEqual([]);
  });

  it("names the suite of the session it is sealed in, never the plan form's", async () => {
    sealsAs(ENVELOPE_RATCHET, 2);
    const out = await adapter().sealDepositFor(TX, body, target(), self(), CONTROL);
    const plaintext = openDeposit(out.blob, MAILBOX, {
      current: bob.delivery,
      previous: null,
    }).body.subarray(1);
    // MUTATION: the plan form's suite sealed — a suite-2 session's reader refuses every event.
    expect(readDmEvent(plaintext, 2).type).toBe("receipt");
    expect(() => readDmEvent(plaintext, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
    // The certificate keeps suite 1 (not a session's object).
    const cert = parseSenderCert(openDmEventLayer(plaintext).extensions.senderCert!);
    expect(cert.suite).toBe(1);
  });

  it("takes prekeys from the door's bundle only, and reads and commits the session in the deposit's transaction", async () => {
    sealsAs(ENVELOPE_RATCHET);
    const out = await adapter().sealDepositFor(TX, body, target(), self(), CONTROL);
    expect(out.kind).toBe(DEPOSIT_KIND.RATCHET);
    const deps = mockEncrypt.mock.calls[0][1] as EncryptDirectMessageDeps;
    // MUTATION: `prekeys.fetch` as the source — the server learns the pair.
    const answer = await deps.prekeyBundle(BOB, BOB_DEVICE, "msg");
    expect(answer).toEqual({ ok: true, bundle: target().prekeyBundle });
    await expect(deps.prekeyBundle(BOB, "another-device", "msg")).rejects.toThrow(
      /served for android-bob/,
    );
    // The door's whole bundle, not its id alone: the advertisement an
    // established session is compared with on this path, and it verifies.
    // MUTATION: `{ kind: "served", spkId }` — a DM never compares the advertisement.
    const served = await deps.servedSignedPrekeyId(BOB, BOB_DEVICE);
    expect(served).toEqual({ kind: "advertised", spkId: "spk-1", bundle: target().prekeyBundle });
    if (served.kind !== "advertised") throw new Error("unreachable");
    expect(
      verifiedAdvertisement(
        served.bundle,
        { accountPublicKey: bob.account.publicKey, roster: bob.roster() },
        NOW,
      ),
    ).toEqual({ ok: true, spkId: "spk-1", sessionSuites: ACCEPTED_SESSION_SUITE_BITS });
    expect(rpcCalls).toBe(0);
    // MUTATION: sessions read "fresh" — inside the deposit's transaction that
    // read waits behind it and never settles.
    expect(deps.sessionsVia).toBe(TX);
    expect(sealedInto).toEqual([TX]);
    // The roster the bundle must belong to is read through the same transaction.
    expect(mockTrust.mock.calls[0][2]).toBe(TX);
  });

  it("refuses by name a device it could not seal to, and deposits nothing", async () => {
    mockEncrypt.mockResolvedValue({
      envelopes: new Map(),
      sessions: [],
      refused: [{ userId: BOB, deviceId: BOB_DEVICE, reason: "bad-prekey-signature" }],
      oneTimePrekeyExhausted: [],
      timing: { load_ms: 0, handshake_ms: 0, crypto_ms: 0, handshakes: 0, ratchets: 0 },
    });
    const err = await adapter()
      .sealDepositFor(TX, body, target(), self(), CONTROL)
      .catch(e => e);
    expect(err).toBeInstanceOf(NoDeviceSealedError);
    expect((err as NoDeviceSealedError).isFinal).toBe(true);
    expect(sealedInto).toEqual([]);
  });

  it("seals a first contact as an intro handshake, the reply door beside the handshake inside the seal", async () => {
    sealsAs(ENVELOPE_HANDSHAKE);
    // `sealDeposit` in this clone does not know kind 0x05 yet (C1's change to
    // deposit.ts teaches it): its arguments are what is checked here.
    const seal = jest.spyOn(depositModule, "sealDeposit").mockReturnValue(new Uint8Array([0x05]));
    const { replyDoorToken } = REPLY_DOOR;
    const out = await adapter().sealDepositFor(TX, body, target(), self(), REQUEST);
    expect(out.kind).toBe(0x05);
    const args = seal.mock.calls[0][0];
    expect(args.kind).toBe(0x05);
    // MUTATION: the reply door left out — the recipient cannot read the sender's
    // roster, and cannot judge the handshake or answer it.
    const [token, envelope] = parseCanonical(args.body);
    expect(new TextDecoder().decode(token)).toBe(replyDoorToken);
    expect(envelope[0]).toBe(ENVELOPE_HANDSHAKE);
    // MUTATION: the first contact sealed with a tell of its own — a request
    // that tells nothing, whatever the scheduler decided.
    expect(args.tell).toBe(DEPOSIT_TELL.REQUEST);
    seal.mockRestore();
  });

  it.each(Object.entries(DEPOSIT_TELL))(
    "seals the tell it was handed, which the opened deposit reports: %s",
    async (_name, tell) => {
      sealsAs(ENVELOPE_RATCHET);
      const out = await adapter().sealDepositFor(TX, body, target(), self(), { tell });
      const opened = openDeposit(out.blob, MAILBOX, { current: bob.delivery, previous: null });
      // MUTATION: the adapter seals a constant, or derives a tell from the body
      // or the kind — the decision is `tellOf`'s alone, made by the scheduler.
      expect(opened.tell).toBe(tell);
      expect(opened.kind).toBe(DEPOSIT_KIND.RATCHET);
    },
  );

  it("a first contact carries its tell inside the real seal, beside the reply door", async () => {
    sealsAs(ENVELOPE_HANDSHAKE);
    const out = await adapter().sealDepositFor(TX, body, target(), self(), REQUEST);
    const opened = openDeposit(out.blob, MAILBOX, { current: bob.delivery, previous: null });
    expect(opened).toMatchObject({
      kind: DEPOSIT_KIND.INTRO_HANDSHAKE,
      tell: DEPOSIT_TELL.REQUEST,
    });
    expect(depositModule.readIntroHandshakeBody(opened.body).replyDoorToken).toBe(
      REPLY_DOOR.replyDoorToken,
    );
  });

  it("asks for a new session on a first contact, and none on a contact's deposit", async () => {
    // A request after a cancelled one found the earlier
    // session and was refused `first-contact-has-session`.
    // MUTATION: drop `replaceSessionsWith` from the first contact's seal.
    sealsAs(ENVELOPE_HANDSHAKE);
    const seal = jest.spyOn(depositModule, "sealDeposit").mockReturnValue(new Uint8Array([0x05]));
    await adapter().sealDepositFor(TX, body, target(), self(), REQUEST);
    expect(mockEncrypt.mock.calls.at(-1)![0].replaceSessionsWith).toEqual(new Set([BOB_DEVICE]));
    await adapter().sealDepositFor(TX, body, target(), self(), CONTROL);
    expect(mockEncrypt.mock.calls.at(-1)![0].replaceSessionsWith).toBeUndefined();
    seal.mockRestore();
  });

  it("refuses a first contact the encryption did not seal as a handshake", async () => {
    sealsAs(ENVELOPE_RATCHET);
    await expect(
      adapter().sealDepositFor(TX, body, target(), self(), REQUEST),
    ).rejects.toBeInstanceOf(FirstContactNotHandshakeError);
    // Nothing of the attempt is written: the session stays as it was.
    expect(sealedInto).toEqual([]);
  });

  describe("a hand-over that must prove our roster", () => {
    const PROOF = { links: [], doorToken: "rotated-door.mac", floor: 2, head: 2 };
    const FORCED = {
      tell: DEPOSIT_TELL.NOTHING,
      rosterProof: PROOF,
      proofRequired: true as const,
      newSession: true as const,
    };
    const RESUMED = {
      tell: DEPOSIT_TELL.NOTHING,
      rosterProof: PROOF,
      proofRequired: true as const,
    };

    it("forced: a new session whatever is held, riding as 0x06 with its own door, the door form", async () => {
      sealsAs(ENVELOPE_HANDSHAKE);
      const out = await adapter().sealDepositFor(TX, body, target(), self(), FORCED);
      // MUTATION (`replaceSessionsWith` for a first contact only): the held session steps, a
      //   ratchet goes, the proof is dropped, and the peer waits `sender-unknown` for good.
      expect(mockEncrypt.mock.calls.at(-1)![0].replaceSessionsWith).toEqual(new Set([BOB_DEVICE]));
      expect(out.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
      const opened = openDeposit(out.blob, MAILBOX, { current: bob.delivery, previous: null });
      expect(depositModule.readRosterHandshakeBody(opened.body).proof).toEqual({
        form: "door",
        doorToken: "rotated-door.mac",
      });
    });

    it("on our unanswered session: nothing replaced, its handshake carried again with the proof", async () => {
      sealsAs(ENVELOPE_HANDSHAKE);
      const out = await adapter().sealDepositFor(TX, body, target(), self(), RESUMED);
      // MUTATION (replaced anyway): a second session and a second one-time prekey.
      expect(mockEncrypt.mock.calls.at(-1)![0].replaceSessionsWith).toBeUndefined();
      expect(out.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
    });

    it("the unanswered session answered under the seal: named, nothing written; a forced one that is no handshake refused", async () => {
      sealsAs(ENVELOPE_RATCHET);
      // MUTATION (not held): a ratchet goes out as the hand-over and waits `sender-unknown`.
      await expect(
        adapter().sealDepositFor(TX, body, target(), self(), RESUMED),
      ).rejects.toBeInstanceOf(HandoverSessionAnsweredError);
      expect(sealedInto).toEqual([]);
      await expect(adapter().sealDepositFor(TX, body, target(), self(), FORCED)).rejects.toThrow(
        /no handshake/,
      );
      expect(sealedInto).toEqual([]);
    });

    it("a required proof that cannot ride is RosterProofUnfitError with nothing written; asked with no proof, refused", async () => {
      sealsAs(ENVELOPE_HANDSHAKE);
      // MUTATION (the bare 0x04 fallback): the hand-over goes as a handshake the peer cannot judge.
      await expect(
        adapter().sealDepositFor(TX, body, target(), self(), {
          ...FORCED,
          rosterProof: { ...PROOF, doorToken: null },
        }),
      ).rejects.toBeInstanceOf(RosterProofUnfitError);
      expect(sealedInto).toEqual([]);
      await expect(
        adapter().sealDepositFor(TX, body, target(), self(), {
          tell: DEPOSIT_TELL.NOTHING,
          proofRequired: true,
          newSession: true,
        }),
      ).rejects.toThrow(/no roster proof/);
      await expect(
        adapter().sealDepositFor(TX, body, target(), self(), {
          tell: DEPOSIT_TELL.NOTHING,
          rosterProof: PROOF,
          newSession: true,
        }),
      ).rejects.toThrow(/required proof alone/);
    });

    it("a reseal riding the unanswered session after the peer served a new signed prekey seals a NEW session, and an exhausted one-time pool still seals — both as 0x06", async () => {
      // The encryption replaces an unanswered session on that evidence itself (`direct-message-v2`: "replaces an unanswered session when the server serves another signed
      // prekey"); the hand-over's seal takes what it sealed, a handshake, and never refuses it.
      mockEncrypt.mockImplementation(async input => ({
        envelopes: new Map([
          [
            BOB_DEVICE,
            new Uint8Array([
              ENVELOPE_HANDSHAKE,
              ...(typeof input.plaintext === "function" ? input.plaintext(1) : input.plaintext),
            ]),
          ],
        ]),
        sessions: [
          {
            peerUserId: BOB,
            peerDeviceId: BOB_DEVICE,
            state: {} as never,
            expected: { replaces: 1 },
          },
        ],
        refused: [],
        // The device's one-time pool ran out: the handshake goes with the signed prekey alone.
        oneTimePrekeyExhausted: [BOB_DEVICE],
        timing: { load_ms: 0, handshake_ms: 0, crypto_ms: 0, handshakes: 1, ratchets: 0 },
      }));
      const out = await adapter().sealDepositFor(TX, body, target(), self(), RESUMED);
      // MUTATION (a replaced or prekey-less session refused at the seal): the forced hand-over
      //   rides an unanswerable session for good.
      expect(mockEncrypt.mock.calls.at(-1)![0].replaceSessionsWith).toBeUndefined();
      expect(out.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
      expect(sealedInto).toHaveLength(1);
    });

    it("wants a one-time prekey whatever session is held", async () => {
      expect(await adapter().needsOneTimePrekey(BOB, BOB_DEVICE, true)).toBe(true);
    });

    it("holdsUnansweredSession: only a session we started, awaiting its confirmation, its handshake kept", async () => {
      const withSession = (state: unknown) =>
        new DirectMessageCryptoAdapter(
          async () =>
            ({
              sessions: {
                loadVersioned: async () => (state === undefined ? null : { state, version: 1 }),
              },
            }) as never,
        );
      const pending = { startedAtMs: 1 };
      expect(
        await withSession({
          expectConfirmation: new Uint8Array(1),
          pendingHandshake: pending,
        }).holdsUnansweredSession(BOB, BOB_DEVICE),
      ).toBe(true);
      // Answered (the proof checked clears both), none held, or unreadable: not unanswered.
      expect(
        await withSession({
          expectConfirmation: null,
          pendingHandshake: null,
        }).holdsUnansweredSession(BOB, BOB_DEVICE),
      ).toBe(false);
      expect(await withSession(undefined).holdsUnansweredSession(BOB, BOB_DEVICE)).toBe(false);
      expect(await withSession(null).holdsUnansweredSession(BOB, BOB_DEVICE)).toBe(false);
    });
  });

  it("hands the signing key out for one seal, loaded from the identity row each time", async () => {
    const ctx = await adapter().selfSealContext();
    expect(ctx).toEqual({
      deviceSigningKey: alice.deviceSigning.secretKey,
      ownRosterVersion: 1,
      serverNowMs: NOW,
    });
  });

  it("a served bundle answers only for the device it was served for", async () => {
    const source = servedPrekeyBundle({ userId: BOB, deviceId: BOB_DEVICE }, target().prekeyBundle);
    await expect(source(BOB, BOB_DEVICE, "msg")).resolves.toMatchObject({ ok: true });
    await expect(source(ALICE, BOB_DEVICE, "msg")).rejects.toThrow(/asked for/);
  });
});
