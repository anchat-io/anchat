/**
 * A group's deposit, both halves: wrapped for each
 * member device without a second chain step, and opened in a fixed order.
 *
 * REAL crypto at every layer this module owns (the certificate, the deposit
 * seal, the extension slot, the group payload JSON); what C1 and C3 own (the
 * head, the chain's open) is scripted at its port.
 */
import { CURRENT_SUITE, SuiteScopeError } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets, type DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, openDeposit } from "@/data/crypto/v2/deposit";
import { readGroupDepositBody } from "@/data/crypto/v2/deposit";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { encodeGroupMessage } from "@/data/crypto/v2/groupEvent";
import { readExtensionSlot } from "@/data/crypto/v2/sealedLayer";
import { ACCEPT_WINDOW_MS, parseSenderCert } from "@/data/crypto/v2/senderCert";
import * as senderCert from "@/data/crypto/v2/senderCert";
import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { openLayer, sealLayer } from "@/data/crypto/v2/sealedLayer";
import { toHex } from "@/data/crypto/utils/encoding";
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import {
  makeGroupDepositOpener,
  makeGroupDepositSealer,
  wrapGroupDeposit,
} from "@/infrastructure/delivery/groupDeposit";
import type {
  DepositTarget,
  GroupPayloadOpening,
  GroupMembershipSource,
  SelfSealContext,
} from "@/infrastructure/delivery/interfaces";
import type { Tx } from "@/infrastructure/db";
import * as deliveryPorts from "@/infrastructure/delivery/deliveryPorts";

const SENDER = "11111111-1111-4111-8111-111111111111";
const SENDER_DEVICE = "sender-dev";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "bob-dev";
const CAT = "44444444-4444-4444-8444-444444444444";
const GROUP = "33333333-3333-4333-8333-333333333333";
const NOW = Date.parse("2026-11-12T10:00:30.000Z");
const MIN = Math.floor(NOW / 60_000);
const tx = {} as Tx;

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const signing = ed25519KeyPairFromSeed(fill(32, 9));
const mailbox = (n: number) => n.toString(16).padStart(32, "0");

function keysOf(byte: number): DeliveryKeyPair {
  return deliveryKeyFromSecrets(1, fill(32, byte), fill(64, byte + 1));
}

function targetOf(
  userId: string,
  deviceId: string,
  keys: DeliveryKeyPair,
  n: number,
): DepositTarget {
  return {
    userId,
    deviceId,
    credentialSuite: 1,
    deliveryX25519Pub: keys.x25519Pub,
    deliveryMlkemPub: keys.mlkemPub,
    deliveryKeysHash: keys.hash,
    mailboxId: mailbox(n),
    prekeyBundle: {} as never,
  };
}

const self = (nowMs = NOW): SelfSealContext => ({
  deviceSigningKey: signing.secretKey,
  ownRosterVersion: 1,
  serverNowMs: nowMs,
});

/** The group payload a chain made: a ciphertext, whatever it is, in the real JSON. */
const payload = (over: { sender?: string; device?: string; groupId?: string } = {}) =>
  new TextEncoder().encode(
    encodeGroupPayload({
      context: {
        suite: CURRENT_SUITE.id,
        groupId: over.groupId ?? GROUP,
        epoch: 1,
        senderUserId: over.sender ?? SENDER,
        senderDeviceId: over.device ?? SENDER_DEVICE,
        messageNumber: 0,
      },
      ciphertext: fill(48, 5),
      signature: fill(64, 6),
    }),
  );

const plaintext = (conversationId = GROUP, sender = SENDER) =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: sender,
      conversationId,
      messageId: "m-1",
      versionId: "a".repeat(32),
      purpose: "message",
      sentAtMs: NOW,
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "hi",
      position: NOW * 1024,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

describe("the wrap: the chain's one payload, a certificate per device", () => {
  const bobKeys = keysOf(0x41);
  const catKeys = keysOf(0x51);
  const wrap = (target: DepositTarget, told = DEPOSIT_TELL.MESSAGE as never) =>
    wrapGroupDeposit({
      payload: payload(),
      target,
      self: self(),
      sender: { userId: SENDER, deviceId: SENDER_DEVICE },
      told,
    });

  it("N copies carry the same payload bytes under N outer seals and N certificates", () => {
    const targets = [
      targetOf(BOB, BOB_DEVICE, bobKeys, 1),
      targetOf(CAT, "cat-dev", catKeys, 2),
      targetOf(BOB, "bob-dev-2", bobKeys, 3),
    ];
    const opened = targets.map((t, i) => {
      const { blob, kind } = wrap(t);
      expect(kind).toBe(DEPOSIT_KIND.GROUP);
      const keys = i === 1 ? catKeys : bobKeys;
      const o = openDeposit(blob, t.mailboxId, { current: keys, previous: null });
      return { blob, body: readGroupDepositBody(o.body), opened: o };
    });
    // MUTATION: a payload re-stepped per copy — the bytes differ, and so does the message every member reads.
    expect(new Set(opened.map(o => toHex(o.body.payload))).size).toBe(1);
    expect(toHex(opened[0].body.payload)).toBe(toHex(payload()));
    // MUTATION: one certificate for all — bound to the first device, refused by the rest (check 9).
    const certs = opened.map(o => toHex(readExtensionSlot(o.body.extensions).senderCert!));
    expect(new Set(certs).size).toBe(3);
    expect(new Set(opened.map(o => toHex(o.blob))).size).toBe(3);
    expect(opened.every(o => o.opened.senderUserId === SENDER)).toBe(true);
    // The certificate proves the sender device and names its own roster.
    expect(parseSenderCert(readExtensionSlot(opened[0].body.extensions).senderCert!)).toMatchObject(
      {
        senderUserId: SENDER,
        senderDeviceId: SENDER_DEVICE,
      },
    );
  });

  it("a copy sealed again later is the same payload with no chain step, under a new certificate", () => {
    const t = targetOf(BOB, BOB_DEVICE, bobKeys, 1);
    const first = wrap(t);
    const later = wrapGroupDeposit({
      payload: payload(),
      target: t,
      self: self(NOW + 600_000),
      sender: { userId: SENDER, deviceId: SENDER_DEVICE },
      told: DEPOSIT_TELL.MESSAGE,
    });
    const body = (b: Uint8Array) =>
      readGroupDepositBody(openDeposit(b, t.mailboxId, { current: bobKeys, previous: null }).body);
    expect(toHex(body(first.blob).payload)).toBe(toHex(body(later.blob).payload));
    expect(toHex(body(first.blob).extensions)).not.toBe(toHex(body(later.blob).extensions));
  });

  it("seals the tell it is given and nothing else", () => {
    const t = targetOf(BOB, BOB_DEVICE, bobKeys, 1);
    const mention = openDeposit(wrap(t, DEPOSIT_TELL.MENTION as never).blob, t.mailboxId, {
      current: bobKeys,
      previous: null,
    });
    expect(mention.tell).toBe(DEPOSIT_TELL.MENTION);
  });

  it("the sealer refuses when this device was removed, before it wraps anything", async () => {
    const sealer = makeGroupDepositSealer({
      selfUserId: SENDER,
      selfDeviceId: async () => SENDER_DEVICE,
      refuseIfStopped: async () => {
        throw new Error("this device was removed");
      },
    });
    await expect(
      sealer.wrap(
        tx,
        payload(),
        targetOf(BOB, BOB_DEVICE, bobKeys, 1),
        self(),
        DEPOSIT_TELL.NOTHING,
      ),
    ).rejects.toThrow(/removed/);
  });
});

describe("the open (order, membership)", () => {
  const bobKeys = keysOf(0x41);
  let head: Array<{ userId: string; accepted: boolean }>;
  let removedAt: number | null;
  let chain: GroupPayloadOpening;
  let chainCalls: number;
  let behind: string[];
  let heldVersion: number | null;
  let standingOk: boolean;
  let waiting: boolean;
  let departuresBehind: boolean;

  beforeEach(() => {
    head = [
      { userId: SENDER, accepted: true },
      { userId: BOB, accepted: true },
    ];
    removedAt = null;
    chain = { kind: "opened", plaintext: plaintext() };
    chainCalls = 0;
    behind = [];
    heldVersion = 1;
    standingOk = true;
    waiting = false;
    departuresBehind = false;
    // The one standing rule both openers share, scripted here (its own spec:
    // group-deposit-sender-standing).
    jest
      .spyOn(deliveryPorts, "heldStandingOf")
      .mockImplementation(() =>
        standingOk
          ? { standing: true, ed25519Pub: signing.publicKey }
          : { standing: false, reason: "removed" },
      );
  });

  afterEach(() => jest.restoreAllMocks());

  const membership: GroupMembershipSource = {
    head: async () => ({
      members: head.map(m => ({ ...m, role: "MEMBER" as const, joinedAtSeq: 1 })),
    }),
    removedAtMs: async () => removedAt,
    knownBehind: async () => waiting,
    behindOnDepartures: async () => departuresBehind,
    followUpReach: async () => ({ kind: "unknown" as const }),
    position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
  };

  const opener = () =>
    makeGroupDepositOpener({
      selfUserId: BOB,
      selfDeviceId: BOB_DEVICE,
      groups: {
        sealer: {} as never,
        opener: {
          open: async () => {
            chainCalls += 1;
            return chain;
          },
        },
        membership,
      },
      servedKeys: { get: () => ({}) as never },
      clock: { nowMs: () => NOW },
      heldRosterVersion: async () => heldVersion,
      onRosterBehind: id => behind.push(id),
      ownSeal: {
        seal: async b => Buffer.from(b).toString("base64"),
        open: async s => new Uint8Array(Buffer.from(s, "base64")),
      },
    });

  async function open(
    over: {
      pl?: Uint8Array;
      hintSender?: string;
      forDevice?: string;
      sealedAt?: number;
      depositedMin?: number;
    } = {},
  ) {
    const target = targetOf(BOB, over.forDevice ?? BOB_DEVICE, bobKeys, 1);
    const { blob } = wrapGroupDeposit({
      payload: over.pl ?? payload(),
      target,
      self: self(over.sealedAt ?? NOW),
      sender: { userId: SENDER, deviceId: SENDER_DEVICE },
      told: DEPOSIT_TELL.MESSAGE,
    });
    const deposit = openDeposit(blob, target.mailboxId, { current: bobKeys, previous: null });
    return opener().open({ deposit, mailboxSeq: 7, depositedMin: over.depositedMin ?? MIN }, tx);
  }

  it("a member's message opens to an event whose sender the certificate proved", async () => {
    const out = await open();
    expect(out).toMatchObject({
      kind: "groupEvent",
      event: {
        type: "group.message.new",
        eventId: `m-1:${"a".repeat(32)}`,
        conversationId: GROUP,
        sender: { userId: SENDER, deviceId: SENDER_DEVICE },
        depositKind: DEPOSIT_KIND.GROUP,
        mailboxSeq: 7,
      },
    });
    expect(chainCalls).toBe(1);
  });

  it("a payload naming a suite this build does not know waits; one naming none is refused; the page goes on", async () => {
    const withSuite = (suite: unknown) => {
      const raw = JSON.parse(new TextDecoder().decode(payload())) as Record<string, unknown>;
      if (suite === undefined) delete raw.suite;
      else raw.suite = suite;
      return new TextEncoder().encode(JSON.stringify(raw));
    };
    // MUTATION: the suite errors rethrown — the deposit throws and stops the mailbox page.
    await expect(open({ pl: withSuite(9) })).resolves.toEqual({
      kind: "wait",
      reason: "update-required",
      senderUserId: SENDER,
    });
    await expect(open({ pl: withSuite(undefined) })).resolves.toEqual({
      kind: "refused",
      reason: "GROUP_PAYLOAD_MALFORMED",
    });
    // A group payload is never a session's object: suite 2 on one is
    // refused by name and final, as a certificate under suite 2 is.
    // MUTATION: SuiteScopeError rethrown — the page stops, or kept as "update" forever.
    await expect(open({ pl: withSuite(0) })).resolves.toEqual({
      kind: "refused",
      reason: "GROUP_PAYLOAD_MALFORMED",
    });
    await expect(open({ pl: withSuite(2) })).resolves.toEqual({
      kind: "refused",
      reason: "GROUP_PAYLOAD_WRONG_SCOPE",
    });
    expect(chainCalls).toBe(0);
  });

  it("suites 0, 2 and 9 at the certificate and at the body: each answered by name, none thrown", async () => {
    // The certificate (the real check 3 of verifySenderCert, on a parseable certificate).
    const certUnder = async (suite: number) => {
      const fields = senderCert.senderCertFields({
        suite: 1,
        senderUserId: SENDER,
        senderDeviceId: SENDER_DEVICE,
        rosterVersion: 1,
        recipientUserId: BOB,
        recipientDeviceId: BOB_DEVICE,
        nowMs: NOW,
      });
      const body = senderCert.certBody({ ...fields, suite });
      try {
        await senderCert.verifySenderCert({
          extensions: { senderCert: canonicalBytes([body, new Uint8Array(64)]), sealedAtMs: NOW },
          hint: { senderUserId: SENDER, senderDeviceId: SENDER_DEVICE },
          session: null,
          self: { userId: BOB, deviceId: BOB_DEVICE },
          depositedMin: MIN,
          senderRoster: { heldVersion: async () => 1, refresh: async () => undefined },
          senderStanding: async () => ({ standing: true, ed25519Pub: signing.publicKey }),
        });
        throw new Error(`a certificate under suite ${suite} was accepted`);
      } catch (err) {
        return err;
      }
    };
    for (const [suite, outcome] of [
      [0, { kind: "refused", reason: "SENDER_CERT_NO_SUITE" }],
      [2, { kind: "refused", reason: "SENDER_CERT_WRONG_SCOPE" }],
      [9, { kind: "wait", reason: "update-required", senderUserId: SENDER }],
    ] as const) {
      const thrown = await certUnder(suite);
      const spy = jest.spyOn(senderCert, "verifySenderCert").mockRejectedValueOnce(thrown);
      await expect(open()).resolves.toEqual(outcome);
      spy.mockRestore();
    }

    // The body the chain opened: a group body is a sender chain's, never a session's,
    // so suite 2 is the scope there (refused), an unknown suite waits for the update.
    const bodyUnder = (suite: number) => {
      const frames = parseCanonical(openLayer(plaintext(), "content"));
      frames[1] = new TextEncoder().encode(String(suite));
      return sealLayer(canonicalBytes(frames), "content");
    };
    for (const [suite, kind] of [
      [0, "refused"],
      // MUTATION: decodeBoundBody reading a group body as a session's — suite 2 kept as
      // "update the app" though no build will ever read it.
      [2, "refused"],
      [9, "keep"],
    ] as const) {
      chain = { kind: "opened", plaintext: bodyUnder(suite) };
      const out = await open();
      expect(out.kind).toBe(kind);
      if (kind === "refused") expect(out).toEqual({ kind, reason: "GROUP_EVENT_MALFORMED" });
    }
  });

  it("a group body is written under suite 1 alone: a session suite is the scope at the writer too", () => {
    // The pairwise carrier of a sender key names its session's suite; the
    // group body the chain seals is a sender chain's object and never does.
    // MUTATION: encodeGroupMessage writing through the session reader — a group body
    // under suite 2 that every member's 0x20 reader refuses.
    expect(() =>
      encodeGroupMessage(
        {
          suite: 2,
          senderUserId: SENDER,
          conversationId: GROUP,
          messageId: "m-1",
          versionId: "a".repeat(32),
          purpose: "message",
          sentAtMs: NOW,
          addressed: [],
          rosterVersions: [],
        },
        { text: "hi", position: NOW * 1024 },
      ),
    ).toThrow(SuiteScopeError);
  });

  it("the payload's sender must be the certificate's: another member's chain under this deposit is refused and steps nothing", async () => {
    const out = await open({ pl: payload({ sender: CAT }) });
    // MUTATION: the payload's sender unchecked — a member's deposit carrying another member's chain.
    expect(out).toEqual({ kind: "refused", reason: "GROUP_SENDER_MISMATCH" });
    expect(chainCalls).toBe(0);
  });

  it("a sender that is no member of the head is refused BEFORE the chain moves", async () => {
    head = [{ userId: BOB, accepted: true }];
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_NOT_MEMBER" });
    // MUTATION: membership judged after the open — a removed member's key still steps the chain.
    expect(chainCalls).toBe(0);
  });

  it("an invitee whose accept this head has not applied waits unopened, never dropped and never read", async () => {
    head = [
      { userId: SENDER, accepted: false },
      { userId: BOB, accepted: true },
    ];
    // Two accepts at once: the loser's is re-authored on the winner, and its device already
    // speaks as a member. The mailbox keeps no copy.
    // MUTATION: refused GROUP_SENDER_NOT_MEMBER — the new member's first messages are lost.
    // The group rides the wait, so leaving it releases the held deposit.
    expect(await open()).toEqual({
      kind: "wait",
      reason: "member-pending",
      senderUserId: SENDER,
      groupId: GROUP,
    });
    // Judged before the chain: nothing stepped, so the deposit itself can be opened again.
    expect(chainCalls).toBe(0);
  });

  it("a sender the head does not list waits while links of the chain wait for their parent", async () => {
    head = [{ userId: BOB, accepted: true }];
    waiting = true;
    // The head is known to be behind: the missing links may admit the sender.
    // MUTATION: the waiting check dropped — a new member's first messages lost here.
    // The group rides the wait, so leaving it releases the held deposit.
    expect(await open()).toEqual({
      kind: "wait",
      reason: "member-pending",
      senderUserId: SENDER,
      groupId: GROUP,
    });
    expect(chainCalls).toBe(0);
    waiting = false;
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_NOT_MEMBER" });
  });

  it("a listed sender waits while the head may miss a departure, and is judged once it may not: read if still a member, refused if it was removed", async () => {
    departuresBehind = true;
    // MUTATION: asked for unlisted senders only — a member removed by an entry this device
    //   holds the receipt of is read as a member.
    expect(await open()).toEqual({
      kind: "wait",
      reason: "member-pending",
      senderUserId: SENDER,
      groupId: GROUP,
    });
    expect(chainCalls).toBe(0);
    // The entry applied, the sender still listed: read.
    departuresBehind = false;
    expect(await open()).toMatchObject({ kind: "groupEvent" });
    // The entry applied, and it removed the sender before this message was sealed: refused.
    head = [{ userId: BOB, accepted: true }];
    removedAt = NOW - 10 * ACCEPT_WINDOW_MS;
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_REMOVED" });
  });

  it("a listed sender is not held by a head merely known to be behind", async () => {
    // Left out of a rekey and waiting to be wrapped again, with nothing read that says anyone
    // left: the members' messages are read on the head this device holds.
    waiting = true;
    // MUTATION: `knownBehind` asked for a listed sender — every message waits for a rejoin.
    expect(await open()).toMatchObject({ kind: "groupEvent" });
  });

  it("a removed sender is still judged as removed while links wait", async () => {
    head = [{ userId: BOB, accepted: true }];
    removedAt = NOW - 10 * ACCEPT_WINDOW_MS;
    waiting = true;
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_REMOVED" });
  });

  it("an invitee removed before it ever accepted is still judged as removed, not as pending", async () => {
    head = [
      { userId: SENDER, accepted: false },
      { userId: BOB, accepted: true },
    ];
    removedAt = NOW - 10 * ACCEPT_WINDOW_MS;
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_REMOVED" });
  });

  it("a group this device does not hold is GROUP_UNKNOWN", async () => {
    const out = await makeGroupDepositOpener({
      selfUserId: BOB,
      selfDeviceId: BOB_DEVICE,
      groups: {
        sealer: {} as never,
        opener: { open: async () => chain },
        membership: {
          head: async () => null,
          removedAtMs: async () => null,
          knownBehind: async () => false,
          behindOnDepartures: async () => false,
          followUpReach: async () => ({ kind: "unknown" as const }),
          position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
        },
      },
      servedKeys: { get: () => ({}) as never },
      clock: { nowMs: () => NOW },
      heldRosterVersion: async () => 1,
      onRosterBehind: () => undefined,
      ownSeal: { seal: async () => "", open: async () => new Uint8Array() },
    }).open(
      {
        deposit: openDeposit(
          wrapGroupDeposit({
            payload: payload(),
            target: targetOf(BOB, BOB_DEVICE, bobKeys, 1),
            self: self(),
            sender: { userId: SENDER, deviceId: SENDER_DEVICE },
            told: DEPOSIT_TELL.MESSAGE,
          }).blob,
          mailbox(1),
          { current: bobKeys, previous: null },
        ),
        mailboxSeq: 1,
        depositedMin: MIN,
      },
      tx,
    );
    expect(out).toEqual({ kind: "refused", reason: "GROUP_UNKNOWN" });
  });

  it("a message in flight when the removal landed is read; a later one is GROUP_SENDER_REMOVED", async () => {
    head = [{ userId: BOB, accepted: true }];
    removedAt = NOW - 60_000;
    // Sealed inside the window of the removal link: today's race, read.
    expect((await open()).kind).toBe("groupEvent");
    removedAt = NOW - ACCEPT_WINDOW_MS - 120_000;
    // MUTATION: the bound dropped — a removed member's later message is read.
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_REMOVED" });
  });

  it("a key that has not arrived waits unopened; the chain was not stepped", async () => {
    chain = {
      kind: "wait",
      reason: "awaiting-key",
      senderDeviceId: "d",
      epoch: 3,
      messageNumber: 7,
    };
    expect(await open()).toEqual({
      kind: "wait",
      reason: "awaiting-key",
      senderUserId: SENDER,
      groupId: GROUP,
      // The chain it waits for, kept on the held wait: what a key want names.
      keyChain: { senderDeviceId: "d", epoch: 3, messageNumber: 7 },
    });
  });

  it("a message behind a held chain waits marked behind, so its want is asked at the filing", async () => {
    chain = {
      kind: "wait",
      reason: "awaiting-key",
      senderDeviceId: "d",
      epoch: 3,
      messageNumber: 7,
      behind: true,
    };
    // MUTATION: `behind` dropped here — the pipeline waits two minutes, then ten, to ask for it.
    expect(await open()).toEqual({
      kind: "wait",
      reason: "awaiting-key",
      senderUserId: SENDER,
      groupId: GROUP,
      keyChain: { senderDeviceId: "d", epoch: 3, messageNumber: 7, behind: true },
    });
  });

  it("a roster behind the certificate waits and asks for the sender's door to be read again", async () => {
    heldVersion = 0;
    expect(await open()).toEqual({ kind: "wait", reason: "roster-ahead", senderUserId: SENDER });
    expect(behind).toEqual([SENDER]);
    expect(chainCalls).toBe(0);
  });

  it("a certificate minted for another device of mine is refused (bound to one device)", async () => {
    const target = targetOf(BOB, "other-device", bobKeys, 1);
    const { blob } = wrapGroupDeposit({
      payload: payload(),
      target,
      self: self(),
      sender: { userId: SENDER, deviceId: SENDER_DEVICE },
      told: DEPOSIT_TELL.MESSAGE,
    });
    const deposit = openDeposit(blob, target.mailboxId, { current: bobKeys, previous: null });
    const out = await opener().open({ deposit, mailboxSeq: 1, depositedMin: MIN }, tx);
    expect(out).toEqual({ kind: "refused", reason: "SENDER_CERT_MISBOUND" });
  });

  it("a deposit accepted far from when it was sealed is DEPOSIT_STALE", async () => {
    const out = await open({ depositedMin: MIN + 30 });
    expect(out).toEqual({ kind: "refused", reason: "DEPOSIT_STALE" });
  });

  it("a plaintext of another conversation than the chain's is refused", async () => {
    chain = {
      kind: "opened",
      plaintext: plaintext("99999999-9999-4999-8999-999999999999"),
    };
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_CONVERSATION_MISMATCH" });
  });

  it("a body that names another author than the chain's is refused", async () => {
    chain = { kind: "opened", plaintext: plaintext(GROUP, CAT) };
    expect(await open()).toEqual({ kind: "refused", reason: "GROUP_SENDER_MISMATCH" });
  });

  it("a device that does not stand cannot speak", async () => {
    standingOk = false;
    expect(await open()).toEqual({
      kind: "refused",
      reason: "SENDER_CERT_DEVICE_NOT_STANDING",
      detail: "removed",
    });
  });
});
