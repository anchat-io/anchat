/**
 * A ratchet header that opens and does not parse is refused by name and never stops the mailbox.
 *
 * The header box authenticates the PEER, not the layout: any contact holding a session can seal
 * bytes that do not parse. The parser reported that by throwing, and a throw inside the deposit's
 * transaction is the pipeline's signal for a fault of this device — roll back, stop the page, read
 * it again at the next pull. One contact's deposit therefore stopped every later deposit, at every
 * pull. Now the opener answers it: `ratchet-refused` with `detail: header-malformed`, the session
 * kept, the deposit settled and the page going on.
 *
 * Held here with the REAL opener (`openDirectEnvelope`, the ratchet session and its header parser),
 * the real deposit opener's mapping (`makeDepositOpener`) and the real pipeline.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MALFORMED_LAYOUTS, resealed } from "../helpers/malformedHeader";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import nacl from "tweetnacl";

import { openDirectEnvelope } from "@/core/use-cases/messages/decryptDirectMessage";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { encodeRatchetEnvelope } from "@/data/crypto/v2/directEnvelope";
import { initialHeaderKeys, openHeaderBoxS2 } from "@/data/crypto/v2/ratchetHeader";
import {
  sessionFromHandshakeS2,
  type RatchetSessionStateS2,
} from "@/data/crypto/v2/ratchetSessionS2";
import { recognisesSessionHeader } from "@/data/crypto/v2/sessionOps";
import { readS2, sayS2, suite2Pair, x25519RatchetPair } from "../helpers/suite2Session";
import type { RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { makeDepositOpener, ServedKeysCache } from "@/infrastructure/delivery/deliveryPorts";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";

const enc = new TextEncoder();
const dec = new TextDecoder();
const NOW = 1_700_000_000_000;
const ALICE = "11111111-1111-4111-8111-111111111111";
const ALICE_DEVICE = "a".repeat(64);

let seed = 0;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

/**
 * Alice (the initiator) and this device (the responder) as a handshake leaves them. `awaiting`
 * makes Alice's side wait for the responder's key-confirmation proof, as a session this device
 * started does.
 */
function pair(awaiting = false) {
  const rootKey = nacl.randomBytes(32);
  const responderKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);
  const alice = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: ratchetKeys(),
    peerKeys: {
      x25519Public: responderKeys.x25519Public,
      mlkemPublic: responderKeys.mlkemPublic,
    },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: ALICE_DEVICE,
    installSalt: nacl.randomBytes(16),
    ...(awaiting
      ? { confirmationSeal: nacl.randomBytes(32), expectConfirmation: nacl.randomBytes(32) }
      : {}),
  });
  const me = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: responderKeys,
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "me-device",
    installSalt: nacl.randomBytes(16),
  });
  return { alice, me };
}

/** The one session this device holds with `peer`, as the store would read it. */
function holding(peerDeviceId: string, held: { state: RatchetSessionState }) {
  const unused = async () => {
    throw new Error("a ratchet open asks nothing of the handshake records");
  };
  return {
    senderPurged: async () => false,
    sessionsForPeer: async () => [
      { deviceId: peerDeviceId, sessionId: held.state.sessionId, active: true },
    ],
    loadSession: async () => ({ state: held.state, version: 7 }),
    holdsSession: unused,
    handshakeAnswered: unused,
    sessionForHandshake: unused,
    answeredHandshake: unused,
  };
}

function openAs(
  peerUserId: string,
  envelope: Uint8Array,
  held: { state: RatchetSessionState },
  peerDeviceId: string,
) {
  return openDirectEnvelope(
    envelope,
    { senderUserId: peerUserId, nowMs: NOW, via: "fresh" },
    {
      sessions: holding(peerDeviceId, held) as never,
      authenticateInitiator: async () => {
        throw new Error("no handshake in a ratchet open");
      },
      judgeSendingDevice: async () => ({ ok: true }),
      prekeySecrets: {} as never,
      selfDeviceId: "me-device",
      wrapKey: new Uint8Array(32),
      installSalt: new Uint8Array(16),
      domain: "msg",
    },
  );
}

/** JSON.stringify helper: byte arrays compare as hex rather than as objects. */
const bytes = (state: RatchetSessionState) =>
  JSON.stringify(state, (_k, v: unknown) => (v instanceof Uint8Array ? toBase64(v) : v));

describe("the DM opener answers a header that does not parse, and keeps the session", () => {
  it.each(MALFORMED_LAYOUTS)(
    "an established session, %s: ratchet-refused / header-malformed",
    async (_n, edit) => {
      const { alice, me } = pair();
      const sent = encrypt(alice, enc.encode("x"), ratchetKeys(), NOW);
      const held = { state: me };
      const before = bytes(me);
      const result = await openAs(
        ALICE,
        encodeRatchetEnvelope({
          header: resealed(sent.message.header, me.nextReceiveHeaderKey, edit),
          body: sent.message.body,
        }),
        held,
        ALICE_DEVICE,
      );
      // MUTATION: `header-malformed` read as `unknown-header` — `no-session`, which WAITS
      //   (`awaiting-session`): held for the retention instead of refused.
      expect(result).toEqual({
        ok: false,
        reason: "ratchet-refused",
        detail: "header-malformed",
        // Refused on the header key's word, before any body opened.
        authenticated: false,
      });
      expect("forgetSession" in result).toBe(false);
      expect(bytes(held.state)).toBe(before);
      // The honest envelope still opens on the same session.
      expect(
        await openAs(ALICE, encodeRatchetEnvelope(sent.message), held, ALICE_DEVICE),
      ).toMatchObject({
        ok: true,
      });
    },
  );

  it("a session waiting for its key-confirmation proof: refused by name, not key-confirmation-failed, and not forgotten", async () => {
    const { alice, me } = pair(true);
    // This device is the responder; the WAITING side is Alice's. Read from her side: the
    // responder's reply opens under her keys, carries no proof, and its header does not parse.
    const hello = encrypt(alice, enc.encode("hello"), ratchetKeys(), NOW);
    const got = decrypt(me, hello.message, NOW);
    if (!got.ok) throw new Error(`setup: ${got.reason}`);
    const reply = encrypt(got.state, enc.encode("reply"), ratchetKeys(), NOW);
    const aliceHeld = { state: hello.state };
    const before = bytes(hello.state);

    const malformed = encodeRatchetEnvelope({
      header: resealed(
        reply.message.header,
        hello.state.nextReceiveHeaderKey,
        MALFORMED_LAYOUTS[4][1],
      ),
      body: reply.message.body,
    });
    const refused = await openAs("me", malformed, aliceHeld, "me-device");
    // MUTATION: `ours-malformed` treated as `ours` — `key-confirmation-failed` with
    //   `forgetSession`: a contact deletes a healthy session with one envelope.
    expect(refused).toEqual({
      ok: false,
      reason: "ratchet-refused",
      detail: "header-malformed",
      // Refused on the header key's word, before any body opened.
      authenticated: false,
    });
    expect("forgetSession" in refused).toBe(false);
    expect(bytes(aliceHeld.state)).toBe(before);

    // The same reply, well formed and still without its proof, is key confirmation's
    // attributable failure:
    // the branch above is the one the malformed header reached.
    expect(
      await openAs("me", encodeRatchetEnvelope(reply.message), aliceHeld, "me-device"),
    ).toMatchObject({
      ok: false,
      reason: "key-confirmation-failed",
      forgetSession: { deviceId: "me-device" },
    });
  });
});

/** A suite-2 pair whose initiator ("alice") waits for the responder's key-confirmation proof. */
function suite2Awaiting() {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  const spk = x25519RatchetPair();
  const alice = sessionFromHandshakeS2({
    suite: 2,
    role: "initiator",
    rootKey,
    ourKeys: x25519RatchetPair(),
    peerRatchetPublic: spk.x25519Public,
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: ALICE_DEVICE,
    installSalt: nacl.randomBytes(16),
    confirmationSeal: nacl.randomBytes(32),
    expectConfirmation: nacl.randomBytes(32),
  });
  const me = sessionFromHandshakeS2({
    suite: 2,
    role: "responder",
    rootKey,
    ourKeys: spk,
    peerRatchetPublic: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "me-device",
    installSalt: nacl.randomBytes(16),
  });
  return { alice, me };
}

/** The key of `state`'s that opens `header` (suite 2 tries these in this order). */
function openingKeyS2(state: RatchetSessionStateS2, header: Uint8Array): Uint8Array {
  const keys = [state.receive?.headerKey, state.nextReceiveHeaderKey].filter(
    (k): k is Uint8Array => k instanceof Uint8Array,
  );
  const box = openHeaderBoxS2(header, keys);
  if (!box) throw new Error("setup: no key of the session opens the header");
  return keys[box.keyIndex];
}

describe("suite 2 answers the same three values as suite 1", () => {
  /** Suite 2's header ends in its device-id pad, as suite 1's does: its last byte set is malformed. */
  const padNotZero = (p: Uint8Array) => {
    const out = Uint8Array.from(p);
    out[out.length - 1] = 1;
    return out;
  };

  it("a session waiting for its proof: header-malformed, session kept, not key-confirmation-failed", async () => {
    const { alice, me } = suite2Awaiting();
    const hello = sayS2(alice, "hello", NOW);
    const got = readS2(me, hello.message, NOW);
    const reply = sayS2(got.state, "reply", NOW);
    const key = openingKeyS2(hello.state, reply.message.header);
    const malformedHeader = resealed(reply.message.header, key, padNotZero);

    // The reader's own answer: it opened under this session's key and does not parse.
    // MUTATION: `recognisesHeaderS2` asking the box only — "ours", and the opener below blames
    //   and forgets the session.
    expect(
      recognisesSessionHeader(hello.state, { header: malformedHeader, body: reply.message.body }),
    ).toBe("ours-malformed");
    expect(recognisesSessionHeader(hello.state, reply.message)).toBe("ours");
    expect(recognisesSessionHeader(suite2Pair().alice, reply.message)).toBe("not-ours");

    const aliceHeld = { state: hello.state as unknown as RatchetSessionState };
    const before = bytes(aliceHeld.state);
    const refused = await openAs(
      "me",
      encodeRatchetEnvelope({ header: malformedHeader, body: reply.message.body }),
      aliceHeld,
      "me-device",
    );
    // MUTATION: `ours-malformed` treated as `ours` — `key-confirmation-failed` with
    //   `forgetSession`: a contact deletes a healthy suite-2 session with one envelope.
    expect(refused).toEqual({
      ok: false,
      reason: "ratchet-refused",
      detail: "header-malformed",
      authenticated: false,
    });
    expect("forgetSession" in refused).toBe(false);
    expect(bytes(aliceHeld.state)).toBe(before);

    // The same reply, well formed and still without its proof, is key confirmation's
    // attributable failure.
    expect(
      await openAs("me", encodeRatchetEnvelope(reply.message), aliceHeld, "me-device"),
    ).toMatchObject({
      ok: false,
      reason: "key-confirmation-failed",
      forgetSession: { deviceId: "me-device" },
    });
  });
});

/** The turn header's ratchet key (`p[6..38)`) edited to a small-order point: all zeros. */
const smallOrderKey = (p: Uint8Array) => {
  p.fill(0, 6, 38);
  return p;
};

/** A ratchet key pair whose ML-KEM public key fails FIPS 203's modulus check. */
function poisonedKeys(): RatchetKeyPair {
  return { ...ratchetKeys(), mlkemPublic: new Uint8Array(1184).fill(0xff) };
}

describe("a turn whose ratchet key no turn can be made with is refused by name", () => {
  it("a small-order X25519 ratchet key: ratchet-key-invalid, the session untouched", async () => {
    const { alice, me } = pair();
    const sent = encrypt(alice, enc.encode("x"), ratchetKeys(), NOW);
    const before = bytes(me);
    const bad = {
      header: resealed(sent.message.header, me.nextReceiveHeaderKey, smallOrderKey),
      body: sent.message.body,
    };
    // MUTATION: `RatchetKeyInvalidError` rethrown from `stageTurn` — this throws, and the
    //   deposit pipeline stops the page at every pull.
    expect(decrypt(me, bad, NOW)).toEqual({ ok: false, reason: "ratchet-key-invalid" });
    expect(bytes(me)).toBe(before);

    const held = { state: me };
    const result = await openAs(ALICE, encodeRatchetEnvelope(bad), held, ALICE_DEVICE);
    expect(result).toEqual({
      ok: false,
      reason: "ratchet-refused",
      detail: "ratchet-key-invalid",
      // Refused on the header key's word, before any body opened.
      authenticated: false,
    });
    expect("forgetSession" in result).toBe(false);
    expect(bytes(held.state)).toBe(before);
    // The honest envelope still opens on the same session.
    expect(
      await openAs(ALICE, encodeRatchetEnvelope(sent.message), held, ALICE_DEVICE),
    ).toMatchObject({ ok: true });
  });

  it("an ML-KEM ratchet key that fails the modulus check is refused on receipt, never stored", () => {
    const { alice, me } = pair();
    // A genuine message: the peer's own header carries the bad key, and its body authenticates.
    const sent = encrypt(alice, enc.encode("x"), poisonedKeys(), NOW);
    const before = bytes(me);
    // MUTATION: the check in `stageTurn` removed — this opens, the 0xFF key is stored as
    //   `peerKeys.mlkemPublic`, and this device's next send to that device throws.
    expect(decrypt(me, sent.message, NOW)).toEqual({ ok: false, reason: "ratchet-key-invalid" });
    expect(bytes(me)).toBe(before);
    // The same message with a well-formed key opens: the refusal is the key's alone.
    const honest = encrypt(alice, enc.encode("x"), ratchetKeys(), NOW);
    const got = decrypt(me, honest.message, NOW);
    expect(got.ok).toBe(true);
    if (got.ok)
      expect(() => encrypt(got.state, enc.encode("reply"), ratchetKeys(), NOW)).not.toThrow();
  });
});

describe("through the mailbox: a malformed deposit between two good ones", () => {
  const MAILBOX = "0123456789abcdef0123456789abcdef";
  const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
  const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
  const NOW_MIN = Math.floor(Date.now() / 60_000);
  let f: LocalDbFixture;
  let server: FakeMailboxServer;
  let applied: string[];

  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  beforeEach(async () => {
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
    applied = [];
    resetDeliveryRegistry();
    registerDmEvent("message.new", {
      apply: async e => void applied.push((e.body as unknown as { text: string }).text),
    });
  });
  afterEach(async () => {
    resetDeliveryRegistry();
    await f.close();
  });

  const deposit = (seq: number, envelope: Uint8Array): ServedDeposit => ({
    seq,
    deposited_min: NOW_MIN,
    door_kind: "contact",
    blob: toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: keys.x25519Pub,
          mlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
        },
        kind: DEPOSIT_KIND.RATCHET,
        senderUserId: ALICE,
        senderDeviceId: ALICE_DEVICE,
        body: envelope,
        tell: DEPOSIT_TELL.NOTHING,
      }),
    ),
  });

  function pipelineHolding(held: { state: RatchetSessionState }) {
    const opener = {
      async open(
        j: Parameters<ReturnType<typeof makeDepositOpener>["open"]>[0],
        tx: Parameters<ReturnType<typeof makeDepositOpener>["open"]>[1],
      ): Promise<OpenOutcome> {
        const opened = await openAs(ALICE, j.deposit.body, held, ALICE_DEVICE);
        if (opened.ok) {
          // Committed with the deposit, as the real opener's `commit` saves the stepped session.
          // A suite-1 session in, a suite-1 session out: a session never changes suite.
          held.state = opened.session.state as RatchetSessionState;
          return {
            kind: "event",
            event: {
              type: "message.new",
              eventId: `e${j.mailboxSeq}`,
              body: { text: dec.decode(opened.plaintext) } as never,
              sender: { userId: ALICE, deviceId: ALICE_DEVICE },
              depositedMin: j.depositedMin,
              mailboxSeq: j.mailboxSeq,
              depositKind: j.deposit.kind,
            },
          };
        }
        // A refusal goes through the real deposit opener's mapping (refused, or a wait).
        return makeDepositOpener({
          selfUserId: "me",
          selfDeviceId: "me-device",
          openEnvelope: async () => opened as never,
          cache: new ServedKeysCache(),
          heldRosterVersion: async () => 1,
          onRosterBehind: () => undefined,
          afterCommit: () => undefined,
          ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
          clock: { nowMs: () => NOW },
        }).open(j, tx);
      },
      reverify: async () => {
        throw new Error("nothing was kept to be reverified");
      },
    };
    return new DepositPipeline({
      db: f.db,
      opener,
      senderUnknown: () => {
        throw new Error("the sender's roster is held: it is not unknown");
      },
      rosters: {
        isFresh: async () => true,
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async () => true,
        readReplyDoor: async () => ({ userId: ALICE, rosterCurrent: true }),
      },
      waiting: new DepositWaitingRepository(f.db as never),
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async (seqs: readonly number[]) =>
        server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
    });
  }

  it("both good ones land, the bad one is refused by name, on every redelivery too", async () => {
    const warn = jest.spyOn(logger, "warn");
    const { alice, me } = pair();
    const first = encrypt(alice, enc.encode("first"), ratchetKeys(), NOW);
    const middle = encrypt(first.state, enc.encode("middle"), ratchetKeys(), NOW);
    const third = encrypt(middle.state, enc.encode("third"), ratchetKeys(), NOW);
    const page = [
      deposit(1, encodeRatchetEnvelope(first.message)),
      deposit(
        2,
        encodeRatchetEnvelope({
          header: resealed(middle.message.header, me.nextReceiveHeaderKey, MALFORMED_LAYOUTS[2][1]),
          body: middle.message.body,
        }),
      ),
      deposit(3, encodeRatchetEnvelope(third.message)),
    ];
    server.deposits.push(...page);
    const held = { state: me };
    const pipeline = pipelineHolding(held);

    // MUTATION: the parser's throw restored — the page rolls back at seq 2, the cursor stops at 1
    //   and "third" never lands, at this pull and every later one.
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(3);
    expect(applied).toEqual(["first", "third"]);
    const refusedSeq2 = () =>
      warn.mock.calls.filter(
        ([event, fields]) =>
          event === "mailbox.deposit_refused" && (fields as { seq?: number }).seq === 2,
      );
    expect(refusedSeq2()).toEqual([
      [
        "mailbox.deposit_refused",
        // The session's own refusal and whether it is the peer's authenticated word, named
        // beside the deposit's.
        {
          seq: 2,
          reason: "open:ratchet-refused",
          detail: "header-malformed",
          session_refusal: "header-malformed",
          attributable: false,
        },
      ],
    ]);
    // Settled, not waiting: nothing is held for it, so the ack passes it and no pull serves it again.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });

    // The same page delivered again (an ack lost on the way): the bad one is refused by name
    // again, the page still goes through, and nothing lands twice.
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(3);
    expect(refusedSeq2()).toHaveLength(2);
    expect(refusedSeq2()[1][1]).toEqual({
      seq: 2,
      reason: "open:ratchet-refused",
      detail: "header-malformed",
      session_refusal: "header-malformed",
      attributable: false,
    });
    expect(applied).toEqual(["first", "third"]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    warn.mockRestore();
  });
  it("a small-order ratchet key and a poisoned ML-KEM key never stop the page", async () => {
    const warn = jest.spyOn(logger, "warn");
    const { alice, me } = pair();
    const first = encrypt(alice, enc.encode("first"), ratchetKeys(), NOW);
    const second = encrypt(first.state, enc.encode("second"), ratchetKeys(), NOW);
    // The poisoned one is Alice's turn on a branch of her state this device never takes.
    const poisoned = encrypt(alice, enc.encode("poisoned"), poisonedKeys(), NOW);
    const page = [
      deposit(
        1,
        encodeRatchetEnvelope({
          header: resealed(first.message.header, me.nextReceiveHeaderKey, smallOrderKey),
          body: first.message.body,
        }),
      ),
      deposit(2, encodeRatchetEnvelope(poisoned.message)),
      deposit(3, encodeRatchetEnvelope(first.message)),
      deposit(4, encodeRatchetEnvelope(second.message)),
    ];
    server.deposits.push(...page);
    const pipeline = pipelineHolding({ state: me });

    // MUTATION: either refusal thrown — the page rolls back at seq 1 (`null`), and "first"
    //   and "second" never land, at this pull and every later one (the reviewer's repro).
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(4);
    expect(applied).toEqual(["first", "second"]);
    const refused = warn.mock.calls
      .filter(([event]) => event === "mailbox.deposit_refused")
      .map(([, fields]) => fields);
    expect(refused).toEqual([
      {
        seq: 1,
        reason: "open:ratchet-refused",
        detail: "ratchet-key-invalid",
        session_refusal: "ratchet-key-invalid",
        attributable: false,
      },
      {
        seq: 2,
        reason: "open:ratchet-refused",
        detail: "ratchet-key-invalid",
        session_refusal: "ratchet-key-invalid",
        attributable: false,
      },
    ]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    warn.mockRestore();
  });
});
