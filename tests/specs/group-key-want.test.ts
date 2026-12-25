/**
 * A receiver asks a sender device for the key it does not hold (`group.key-want`; seen on a
 * phone: a key lost on receipt left every later message of its sender waiting until the sender's
 * next epoch).
 *
 * REAL: the pipeline and the waiting repository over SQLite (the wait, its first ask after two
 * minutes, the want queued in the wait's transaction, the durable hourly bound), `queueKeyWant`,
 * the row's plan and its wire (`planKeyWant` → `decodeDmEvent`), the sender's `keyWantApplier`,
 * `SenderKeyRecipientRepository` over SQLite (`oweAgain`, `record`), `owedSenderKeyDevices`,
 * `owedKeyDevices`, the carrier's `grp.control` planner. Scripted: the outer opens, the chain
 * verdicts, the sender's own key and the rosters, and the re-hand's sealing.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  groupDepositBody,
  readGroupDepositBody,
  sealDeposit,
} from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  encryptGroupMessage,
  mintSenderKey,
  senderKeyPublicHalf,
  type OwnSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { openArchiveKeyBytes, sealArchiveKeyBytes } from "@/data/crypto/v2/secretStore";
import { GroupMessageOneShotKeyRepository } from "@/data/repositories/GroupMessageOneShotKeyRepository";
import { makeGroupPayloadOpener } from "@/infrastructure/crypto/groupPayloadOpener";
import { SENDER_KEY_LANDED } from "@/infrastructure/delivery/senderKeyLanded";
import { decodeDmEvent } from "@/data/crypto/v2/dmEvent";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { GroupCopyKeyRepository } from "@/data/repositories/GroupCopyKeyRepository";
import { owedSenderKeyDevices } from "@/core/use-cases/groups/owedSenderKeyDevices";
import { owedKeyDevices } from "@/infrastructure/crypto/groupBodySealer";
import { DepositPipeline, type PulledDeposit } from "@/infrastructure/delivery/depositPipeline";
import {
  KEY_WANT_AFTER_MS,
  KEY_WANT_ANSWER_EVERY_MS,
  KEY_WANT_EVERY_MS,
  keyWantApplier,
  keyWantRowOf,
  makeHeldCopyKeys,
  messageKeysApplier,
  messageKeysRowOf,
  planKeyWant,
  planMessageKeys,
  queueKeyWant,
  UNASKED_KEYS_MAX,
  type MessageKeysRow,
  type KeyWantApplierDeps,
} from "@/infrastructure/delivery/groupKeyWant";
import { groupControlPlanner } from "@/infrastructure/delivery/senderKeyCarrier";
import {
  registerGroupEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
  type OpenedDmEvent,
  type OpenedGroupEvent,
} from "@/infrastructure/delivery/interfaces";
import type { OutboxOpInput, OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
/** The sender (the 13) and its device. */
const SENDER = "c2e8a1d4-0f58-4e9c-a69b-52b11a8afe16";
const SENDER_DEVICE = "d13";
/** The receiver: the XR, a sibling device of the same account here. */
const RECEIVER = SENDER;
const RECEIVER_DEVICE = "dxr";
const GROUP = "f0dcd067-2349-4a1e-ba80-595de75eb043";
const EPOCH = 4;
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const T0 = Date.parse("2026-11-22T10:00:00.000Z");
const EXPIRES = "2027-11-22T00:00:00.000Z";
/** The membership hash the sender's key is bound to. */
const HEAD = fill(32, 7);
/** This device's own wrap key (what seals a kept key at rest). */
const WRAP = fill(32, 0x77);
/** A sender's own chain, for the sender-side cases (its signing key is what keys are kept under). */
const OWN = mintSenderKey({
  groupId: GROUP,
  senderUserId: SENDER,
  senderDeviceId: SENDER_DEVICE,
  epoch: EPOCH,
  groupStateHash: fill(32, 7),
  chainKey: fill(32, 0x21),
  signingSeed: fill(32, 0x22),
  mintedAtMs: T0,
});
const OWN_SIGNING = toBase64(senderKeyPublicHalf(OWN).signingPublicKey);

const verifiedWith = (members: Array<{ userId: string; status: string }>): ChainVerdict =>
  ({
    kind: "verified",
    head: fill(32, 7),
    hashes: [fill(32, 7)],
    members,
    membersAt: [members.map(m => ({ userId: m.userId }))],
    headAuthorUserId: SENDER,
    log: { revs: [0], headRev: 5 },
  }) as unknown as ChainVerdict;
const VERIFIED = verifiedWith([{ userId: SENDER, status: "ACCEPTED" }]);

// ── The receiver ────────────────────────────────────────────────────────────

/** The sender's real chain (epoch 4): every message it sealed, and the key it kept of each. */
function senderChain(count: number) {
  let own: OwnSenderKey = mintSenderKey({
    groupId: GROUP,
    senderUserId: SENDER,
    senderDeviceId: SENDER_DEVICE,
    epoch: EPOCH,
    groupStateHash: HEAD,
    chainKey: fill(32, 0x31),
    signingSeed: fill(32, 0x32),
    mintedAtMs: T0,
  });
  const payloads: Uint8Array[] = [];
  const kept = new Map<number, string>();
  /** The chain as it stood before message n was sealed. */
  const ownAt: OwnSenderKey[] = [];
  for (let n = 0; n < count; n++) {
    ownAt.push(own);
    const sent = encryptGroupMessage(own, new TextEncoder().encode(`message ${n}`), HEAD);
    own = sent.state;
    payloads.push(new TextEncoder().encode(encodeGroupPayload(sent.message)));
    kept.set(n, sealArchiveKeyBytes(sent.messageKey, WRAP));
  }
  return { own, ownAt, payloads, kept };
}

describe("the receiver: a message waiting on its key asks the sender device", () => {
  let f: LocalDbFixture;
  let waiting: DepositWaitingRepository;
  let server: FakeMailboxServer;
  let clock: number;
  let chain: ChainVerdict;
  let queued: OutboxOpInput[];
  /** The peer chain this device holds of the sender (epoch 4), or none. */
  let held: PeerSenderKey | null;
  let journal: string[];
  let sender: ReturnType<typeof senderChain>;
  const oneShot = new GroupMessageOneShotKeyRepository();
  const numberOf = new Map<number, number>();

  /** The chain store the real opener reads (in memory: the sealed table is not the subject). */
  const peerKeys = {
    loadPeer: async (_g: string, _u: string, _d: string, epoch: number) =>
      held && held.epoch === epoch ? held : null,
    latestEpochFor: async () => held?.epoch ?? null,
    save: async (k: { key: PeerSenderKey }) => void (held = k.key),
  };
  const opener = makeGroupPayloadOpener({
    keys: peerKeys as never,
    nowIso: () => new Date(clock).toISOString(),
    oneShot,
    openKey: sealed => openArchiveKeyBytes(sealed, WRAP),
  });

  const deposit = (seq: number, n: number): PulledDeposit => {
    numberOf.set(seq, n);
    return {
      seq,
      deposited_min: Math.floor(clock / 60_000),
      door_kind: "contact",
      deposit_id: seq.toString(16).padStart(32, "0"),
      blob: toBase64(
        sealDeposit({
          suite: 1,
          mailboxId: MAILBOX,
          recipient: {
            x25519Pub: keys.x25519Pub,
            mlkemPub: keys.mlkemPub,
            deliveryKeysHash: keys.hash,
          },
          kind: DEPOSIT_KIND.GROUP,
          senderUserId: SENDER,
          senderDeviceId: SENDER_DEVICE,
          body: groupDepositBody(sender.payloads[n], new Uint8Array([1])),
          tell: DEPOSIT_TELL.MESSAGE,
        }),
      ),
    };
  };
  const pageOf = (p: DepositPipeline, deposits: PulledDeposit[]) => {
    server.deposits.push(...deposits);
    return p.processPage(MAILBOX, deposits);
  };

  function build(): DepositPipeline {
    return new DepositPipeline({
      db: f.db,
      now: () => clock,
      opener: {
        open: async () => {
          throw new Error("no pairwise deposit here");
        },
        reverify: async () => {
          throw new Error("nothing here is reverified");
        },
      },
      // The group deposit's own half as `groupDeposit.ts` maps it; the chain reader is REAL
      // (`makeGroupPayloadOpener`: the chain, the one-shot keys, the signature checks).
      groupOpener: {
        open: async ({ deposit: d, mailboxSeq }, tx): Promise<OpenOutcome> => {
          const { payload } = readGroupDepositBody(d.body);
          const o = await opener.open(
            { payload, sender: { userId: SENDER, deviceId: SENDER_DEVICE } },
            tx,
          );
          if (o.kind === "wait") {
            return {
              kind: "wait",
              reason: o.reason,
              senderUserId: SENDER,
              groupId: GROUP,
              keyChain: {
                senderDeviceId: o.senderDeviceId,
                epoch: o.epoch,
                messageNumber: o.messageNumber,
                ...(o.behind ? { behind: true as const } : {}),
              },
            };
          }
          if (o.kind === "refused") return { kind: "refused", reason: o.reason };
          return {
            kind: "groupEvent",
            event: {
              type: "group.message.new",
              eventId: mailboxSeq.toString(16).padStart(32, "0"),
              conversationId: GROUP,
              position: clock * 1024,
              depositKind: DEPOSIT_KIND.GROUP,
              body: { text: new TextDecoder().decode(o.plaintext) } as never,
              sender: { userId: SENDER, deviceId: SENDER_DEVICE },
              sealedAtMs: clock,
              depositedMin: Math.floor(clock / 60_000),
              mailboxSeq,
            } as OpenedGroupEvent,
          };
        },
        reverify: async () => {
          throw new Error("nothing here is reverified");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender is known here");
      },
      rosters: {
        isFresh: async () => true,
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async () => false,
        readReplyDoor: async () => ({ userId: SENDER, rosterCurrent: true }),
      },
      waiting,
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: {
        seal: async bytes => `own:${Buffer.from(bytes).toString("base64")}`,
        open: async sealed => new Uint8Array(Buffer.from(sealed.slice(4), "base64")),
      },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
      keyWanted: (wait, tx) =>
        queueKeyWant(
          {
            chainFor: async () => chain,
            waiting,
            outbox: { enqueue: async (_tx, op) => (queued.push(op), { outbox_id: "o" }) },
            nowMs: () => clock,
            holdsChain: async w => held !== null && held.epoch === w.epoch,
          },
          wait,
          tx,
        ).then(() => undefined),
    });
  }

  const waits = () =>
    f.raw
      .prepare(
        `SELECT mailbox_seq, reason, next_try_ms, json_extract(payload, '$.message_number') AS n
           FROM deposits_waiting ORDER BY mailbox_seq`,
      )
      .all() as Array<{ mailbox_seq: number; reason: string; next_try_ms: number; n: number }>;
  const oneShotCount = () =>
    (f.raw.prepare(`SELECT COUNT(*) AS c FROM group_message_one_shot_keys`).get() as { c: number })
      .c;

  /** The receiver's applier of the author's answer, over this device's database. */
  const keysApplier = () =>
    messageKeysApplier({
      oneShot,
      chainFor: async () => chain,
      sealKey: key => sealArchiveKeyBytes(key, WRAP),
      nowMs: () => clock,
    });

  /** The re-hand reaching this device: the sender's chain at its CURRENT position. */
  const rehandAt = (own: OwnSenderKey) => {
    const half = senderKeyPublicHalf(own);
    held = {
      groupId: GROUP,
      senderUserId: SENDER,
      senderDeviceId: SENDER_DEVICE,
      epoch: EPOCH,
      chainKey: half.chainKey,
      signingPublicKey: half.signingPublicKey,
      messageNumber: half.messageNumber,
      skipped: [],
    };
  };

  /**
   * What the author answers (`planMessageKeys`), read back as the DM path reads it: the keys of
   * `withKeys`, and the want's `numbers` it answers (absent: an older build's answer).
   */
  const answerOf = (
    withKeys: number[],
    opts: { numbers?: number[]; signingPublic?: Uint8Array } = {},
  ) => {
    const { numbers, signingPublic } = opts;
    const row: MessageKeysRow = {
      type: "group.message-keys",
      peer_user_id: RECEIVER,
      to_device_id: RECEIVER_DEVICE,
      event_id: "a".repeat(32),
      own_copy: false,
      body: {
        conversation_id: GROUP,
        sender_device_id: SENDER_DEVICE,
        epoch: EPOCH,
        signing_public: toBase64(signingPublic ?? senderKeyPublicHalf(sender.own).signingPublicKey),
        keys: withKeys.map(n => ({ message_number: n, sealed_key: sender.kept.get(n)! })),
        ...(numbers !== undefined ? { numbers } : {}),
      },
    };
    const plan = planMessageKeys(row, sealed => openArchiveKeyBytes(sealed, WRAP));
    return eventOf(decodeDmEvent(plan.event.body as Uint8Array, 1), {
      userId: SENDER,
      deviceId: SENDER_DEVICE,
    });
  };

  beforeEach(async () => {
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
    f.emitter.declareCommand(SENDER_KEY_LANDED);
    waiting = new DepositWaitingRepository(f.db as never);
    clock = T0;
    chain = VERIFIED;
    queued = [];
    held = null;
    numberOf.clear();
    journal = [];
    sender = senderChain(14);
    resetDeliveryRegistry();
    registerGroupEvent("group.message.new", {
      apply: async e => void journal.push((e.body as unknown as { text: string }).text),
    });
  });

  afterEach(async () => {
    resetDeliveryRegistry();
    await f.close();
  });

  it("files the wait with its chain, asks again after two minutes, and then asks the sender once an hour", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7), deposit(11, 9)]);
    // MUTATION: the first ask at ten minutes — a lost key is asked for no sooner than the round.
    expect(waits()).toEqual([
      { mailbox_seq: 10, reason: "group-key-pending", next_try_ms: T0 + KEY_WANT_AFTER_MS, n: 7 },
      { mailbox_seq: 11, reason: "group-key-pending", next_try_ms: T0 + KEY_WANT_AFTER_MS, n: 9 },
    ]);
    expect(queued).toEqual([]);

    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    // MUTATION: never asked — the key lost on receipt is lost until the sender's next epoch.
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      op: "grp.control",
      conversation_id: GROUP,
      payload: {
        type: "group.key-want",
        peer_user_id: SENDER,
        to_device_id: SENDER_DEVICE,
        own_copy: false,
        body: {
          conversation_id: GROUP,
          sender_device_id: SENDER_DEVICE,
          epoch: EPOCH,
          min_message_number: 7,
          // The numbers that wait (B7.1): a held deposit's ids are sealed.
          numbers: [7, 9],
        },
      },
    });

    // Asked again inside the hour (the next round): bounded, durably.
    clock += 11 * 60_000;
    await pipeline.retryWaiting();
    // MUTATION: no bound — every re-filed wait asks again, ten minutes apart.
    expect(queued).toHaveLength(1);
    clock = T0 + KEY_WANT_AFTER_MS + KEY_WANT_EVERY_MS;
    await pipeline.retryWaiting();
    expect(queued).toHaveLength(2);
  });

  it("asks nothing against a chain it has not verified", async () => {
    chain = { kind: "empty" };
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    // MUTATION: asked on any chain — a device that never read the group asks for what it cannot judge.
    expect(queued).toEqual([]);
    expect(waits()).toHaveLength(1);
  });

  it("end to end: after a want, the messages that waited OPEN, and so does what is sent next", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7), deposit(11, 9)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(queued).toHaveLength(1);

    // THE SENDER: its record says the XR holds the key (handed at 0, the hand-over "paid").
    const s = await makeLocalDb();
    const recipients = new SenderKeyRecipientRepository(s.db as never);
    const handOver = (at: number, from: number) => ({
      conversation_id: GROUP,
      epoch: EPOCH,
      user_id: RECEIVER,
      device_id: RECEIVER_DEVICE,
      session_id: "deposit",
      distributed_at: new Date(at).toISOString(),
      refused_at: null,
      from_message_number: from,
    });
    await s.db.runInTransaction(tx => recipients.record([handOver(T0 - 3_600_000, 0)], tx));
    const owedNow = async () =>
      owedSenderKeyDevices(
        [`${RECEIVER}:${RECEIVER_DEVICE}`],
        await recipients.sessionsFor(GROUP, EPOCH, "fresh"),
        clock,
      );
    expect(await owedNow()).toEqual(new Set());

    const answers: OutboxOpInput[] = [];
    const afterCommit: Array<() => Promise<void>> = [];
    const info = jest.spyOn(logger, "info");
    const applier = keyWantApplier({
      selfUserId: SENDER,
      selfDeviceId: SENDER_DEVICE,
      chainFor: async () => VERIFIED,
      trustOf: async (userId: string) =>
        trustListing(userId, [SENDER_DEVICE, RECEIVER_DEVICE]) as never,
      // The sender's chain stands at 13: it sent 0..12, the XR waits on 7 and 9.
      keys: { loadOwn: async () => ({ key: sender.ownAt[13], version: 1 }) },
      recipients,
      messageKeys: {
        atPosition: async (_c: string, epoch: number, n: number) =>
          epoch === EPOCH && sender.kept.has(n)
            ? ({
                sealed_key: sender.kept.get(n)!,
                signing_public: toBase64(senderKeyPublicHalf(sender.own).signingPublicKey),
              } as never)
            : null,
      },
      outbox: {
        enqueue: async (_t: Tx, op: OutboxOpInput) => (answers.push(op), { outbox_id: "k" }),
      },
      answers: new GroupCopyKeyRepository(),
      nowMs: () => clock,
      afterCommit: (_tx: Tx, work: () => Promise<void>) => void afterCommit.push(work),
      // The re-hand: what is owed is handed at the chain's CURRENT position, recorded as the
      // reconcile records it.
      rehandAnswering: async (_c: string, device: string) => {
        if (!(await owedNow()).has(device)) return false;
        await s.db.runInTransaction(tx => recipients.record([handOver(clock, 13)], tx));
        return true;
      },
    });
    const want = planKeyWant(keyWantRowOf(rowOf(queued[0]))!);
    expect(want.toDevice).toEqual({ userId: SENDER, deviceId: SENDER_DEVICE });
    await s.db.runInTransaction(tx =>
      applier.apply(
        eventOf(decodeDmEvent(want.event.body as Uint8Array, 1), {
          userId: RECEIVER,
          deviceId: RECEIVER_DEVICE,
        }),
        tx,
      ),
    );
    // The keys answer is queued in the want's transaction, before the re-hand (B7.2).
    expect(answers).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("groupCrypto.message_keys_answered", {
      conversationId: GROUP,
      epoch: EPOCH,
      asked: 2,
      given: 2,
      given_by_copy: 0,
      skipped_below_entitlement: 0,
      missing: 0,
      chain_held: false,
    });
    expect(await owedNow()).toEqual(new Set([`${RECEIVER}:${RECEIVER_DEVICE}`]));
    for (const work of afterCommit) await work();
    // Paid again, the entitlement still from 0.
    expect(await owedNow()).toEqual(new Set());
    expect(
      await s.db.runInTransaction(tx =>
        recipients.handedFrom(GROUP, EPOCH, RECEIVER, RECEIVER_DEVICE, tx),
      ),
    ).toBe(0);
    await s.close();

    // THE RECEIVER: the answer arrives (planned from the queued row, over the wire), then the
    // re-handed chain at 13.
    const answerRow = messageKeysRowOf(rowOf(answers[0]))!;
    const plan = planMessageKeys(answerRow, sealed => openArchiveKeyBytes(sealed, WRAP));
    expect(plan.toDevice).toEqual({ userId: RECEIVER, deviceId: RECEIVER_DEVICE });
    await f.db.runInTransaction(tx =>
      keysApplier().apply(
        eventOf(decodeDmEvent(plan.event.body as Uint8Array, 1), {
          userId: SENDER,
          deviceId: SENDER_DEVICE,
        }),
        tx,
      ),
    );
    expect(oneShotCount()).toBe(2);
    rehandAt(sender.ownAt[13]);
    // MUTATION: woken inside the applier's transaction — the listener wakes nothing, no pass runs.
    expect(await waiting.makeDueFor(SENDER, clock)).toBeGreaterThan(0);
    await pipeline.retryWaiting();
    // MUTATION: the one-shot key not consulted before `replayed` — both are refused for good.
    expect(journal.sort()).toEqual(["message 7", "message 9"]);
    expect(waits()).toEqual([]);
    // One-shot: each key gone with the message it opened.
    // MUTATION: not removed — the key stays and opens a replay of the message again.
    expect(oneShotCount()).toBe(0);

    // What the sender sends next opens under the re-handed chain.
    await pageOf(pipeline, [deposit(12, 13)]);
    expect(journal).toContain("message 13");
    info.mockRestore();
  });

  it("a key whose signer is not the held chain's is refused by name, and nothing opens", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    // The answer names a signing key that is not the chain this device holds.
    await f.db.runInTransaction(tx =>
      keysApplier().apply(answerOf([7], { numbers: [7], signingPublic: fill(32, 0x66) }), tx),
    );
    rehandAt(sender.own);
    const warn = jest.spyOn(logger, "warn");
    await waiting.makeDueFor(SENDER, clock);
    await pipeline.retryWaiting();
    // MUTATION: the carried signing key trusted — the message opens on the author's word alone.
    expect(journal).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "mailbox.deposit_refused",
      expect.objectContaining({ reason: "message_key_foreign_signer" }),
    );
    expect(oneShotCount()).toBe(0);
    warn.mockRestore();
  });

  it("a behind-chain wait is kept while its want is unanswered, and refused by name once answered without its key", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(queued).toHaveLength(1);
    // The re-hand lands before any answer: message 7 is behind the chain.
    rehandAt(sender.own);
    await waiting.makeDueFor(SENDER, clock);
    await pipeline.retryWaiting();
    // MUTATION: refused at once as `replayed` — the message is lost before its key could come.
    expect(waits()).toEqual([
      expect.objectContaining({ mailbox_seq: 10, reason: "group-key-pending", n: 7 }),
    ]);
    // Answered with no key (7 is below the asker's entitlement, say): 7 listed, no key for it.
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([], { numbers: [7] }), tx));
    // The landed-key listener wakes what waits and starts a pass only when it woke a row.
    // MUTATION: woken inside the applier's transaction — the listener wakes nothing, no pass runs.
    expect(await waiting.makeDueFor(SENDER, clock)).toBeGreaterThan(0);
    const warn = jest.spyOn(logger, "warn");
    await pipeline.retryWaiting();
    // MUTATION: kept waiting after the answer — a message no key will ever open waits a month.
    expect(waits()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "mailbox.deposit_refused",
      expect.objectContaining({ reason: "message_key_not_given" }),
    );
    expect(journal).toEqual([]);
    warn.mockRestore();
  });

  it("keys from a device the want did not name, or for a number no want named, are not stored", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    const other = {
      ...answerOf([7], { numbers: [7] }),
      sender: { userId: SENDER, deviceId: "another-device" },
    };
    await f.db.runInTransaction(tx => keysApplier().apply(other as OpenedDmEvent, tx));
    // MUTATION: the payload's device believed — another device answers for a chain it never held.
    expect(oneShotCount()).toBe(0);
    // 9, which no want named, from a device whose account is no member of the chain here: not
    // stored (an unasked key is taken only from an accepted member).
    chain = verifiedWith([{ userId: "someone-else", status: "ACCEPTED" }]);
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([7, 9], { numbers: [7] }), tx));
    // MUTATION: stored for any number — no want of this device named 9.
    expect(oneShotCount()).toBe(1);
  });

  // ── Per number: what the author answers is a NUMBER ──

  /** The numbers a want of this device named, with whether each was answered. */
  const numberRows = () =>
    f.raw
      .prepare(
        `SELECT message_number AS n, asked_ms, answered_ms FROM group_key_want_numbers
          ORDER BY message_number`,
      )
      .all() as Array<{ n: number; asked_ms: number; answered_ms: number | null }>;
  const wantNumbers = (i: number) =>
    (queued[i].payload as unknown as { body: { numbers: number[] } }).body.numbers;

  it("a message behind the chain that no want named waits and is asked for at once, not refused", async () => {
    const pipeline = build();
    // The XR case: only 3 waits on its key when the want goes.
    await pageOf(pipeline, [deposit(10, 3)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(wantNumbers(0)).toEqual([3]);
    // The 13 answers [3] with its key and re-hands its chain past 13.
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([3], { numbers: [3] }), tx));
    rehandAt(sender.own);
    // 4 comes out of another wait after the sender's spacing: behind the chain, never asked.
    clock = T0 + KEY_WANT_AFTER_MS + KEY_WANT_ANSWER_EVERY_MS;
    const warn = jest.spyOn(logger, "warn");
    await pageOf(pipeline, [deposit(11, 4)]);
    // MUTATION: the chain's answer read — 4 is refused `message_key_not_given`, never asked for.
    expect(warn).not.toHaveBeenCalledWith(
      "mailbox.deposit_refused",
      expect.objectContaining({ reason: "message_key_not_given" }),
    );
    expect(waits()).toEqual([
      expect.objectContaining({ mailbox_seq: 10, n: 3 }),
      expect.objectContaining({ mailbox_seq: 11, reason: "group-key-pending", n: 4 }),
    ]);
    // Asked at its first filing, the clock not moved: no two-minute wait behind a held chain.
    // MUTATION: `behind` not read — 4 waits two minutes, then ten, before it is asked for.
    expect(queued).toHaveLength(2);
    expect(wantNumbers(1)).toEqual([4]);
    // 3 opens with its key; 4 waits for its own answer.
    await waiting.makeDueFor(SENDER, clock);
    await pipeline.retryWaiting();
    expect(journal).toEqual(["message 3"]);
    expect(waits()).toEqual([expect.objectContaining({ mailbox_seq: 11, n: 4 })]);
    warn.mockRestore();
  });

  it("an answer marks only the numbers it answers; another asked number stays unanswered", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 3), deposit(11, 4)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(wantNumbers(0)).toEqual([3, 4]);
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([], { numbers: [3] }), tx));
    // MUTATION: every asked number of the chain marked — 4 is refused though nothing answered it.
    expect(numberRows()).toEqual([
      { n: 3, asked_ms: clock, answered_ms: clock },
      { n: 4, asked_ms: clock, answered_ms: null },
    ]);
  });

  it("an answer whose numbers are malformed is ignored; one without them (an older build) answers its keys only", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 3), deposit(11, 4)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    const info = jest.spyOn(logger, "info");
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([3], { numbers: [4, 3] }), tx));
    // MUTATION: `numbers` not validated — an answer naming what no want could name marks numbers.
    expect(info).toHaveBeenCalledWith("groupCrypto.message_keys_ignored", {
      why: "malformed",
      conversationId: GROUP,
    });
    expect(oneShotCount()).toBe(0);
    expect(numberRows().every(r => r.answered_ms === null)).toBe(true);
    // No `numbers` (queued on an older build): the key of 3 is stored and 3 answered by it;
    // 4, which it does not name, stays unanswered.
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([3]), tx));
    expect(oneShotCount()).toBe(1);
    // MUTATION: `numbers` required — an answer in flight from an older build is dropped whole.
    expect(numberRows().map(r => [r.n, r.answered_ms])).toEqual([
      [3, clock],
      [4, null],
    ]);
    info.mockRestore();
  });

  it("a key is stored for an asked number even when its message waits under another reason now", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    // 7 left its key wait (held for its sender's roster, as 4..8 were on the XR).
    f.raw.prepare(`UPDATE deposits_waiting SET reason = 'sender-unknown'`).run();
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([7], { numbers: [7] }), tx));
    // MUTATION: stored only for a number waiting on its key now — 7's key is lost, and 7 refused.
    expect(oneShotCount()).toBe(1);
  });

  it("a number asked within the hour is not named again; a want with nothing new is bounded", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 7), deposit(11, 9)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(wantNumbers(0)).toEqual([7, 9]);
    // Past the chain's spacing, nothing new waits: bounded, and nothing is recorded again.
    clock += KEY_WANT_ANSWER_EVERY_MS;
    const deps = {
      chainFor: async () => chain,
      waiting,
      outbox: {
        enqueue: async (_t: Tx, op: OutboxOpInput) => (queued.push(op), { outbox_id: "o" }),
      },
      nowMs: () => clock,
      holdsChain: async () => false,
    };
    const wait = {
      groupId: GROUP,
      senderUserId: SENDER,
      senderDeviceId: SENDER_DEVICE,
      epoch: EPOCH,
    };
    // MUTATION: every waiting number named — 7 and 9 are asked again ten minutes on.
    expect(await f.db.runInTransaction(tx => queueKeyWant(deps, wait, tx))).toBe("bounded");
    expect(queued).toHaveLength(1);
    // A new number waits: the next want names it alone.
    await pageOf(pipeline, [deposit(12, 11)]);
    clock += KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    expect(queued).toHaveLength(2);
    expect(wantNumbers(1)).toEqual([11]);
  });

  it("behind filings inside the sender's spacing coalesce: five filings, one want", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 3)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    await f.db.runInTransaction(tx => keysApplier().apply(answerOf([3], { numbers: [3] }), tx));
    rehandAt(sender.own);
    // A minute after the answer, 4..8 come out of their other waits, behind the chain.
    clock += 60_000;
    await pageOf(pipeline, [
      deposit(11, 4),
      deposit(12, 5),
      deposit(13, 6),
      deposit(14, 7),
      deposit(15, 8),
    ]);
    // Inside the spacing nothing is asked, and nothing recorded as asked.
    // MUTATION: no chain spacing — five wants, each dropped `too-soon` by the sender.
    expect(queued).toHaveLength(1);
    expect(numberRows().map(r => r.n)).toEqual([3]);
    // Their next re-filing past the spacing sends ONE want naming them all.
    clock = T0 + KEY_WANT_AFTER_MS + KEY_WANT_ANSWER_EVERY_MS;
    await waiting.makeDueFor(SENDER, clock);
    await pipeline.retryWaiting();
    expect(queued).toHaveLength(2);
    expect(wantNumbers(1)).toEqual([4, 5, 6, 7, 8]);
  });

  it("a want says chain_held exactly when this device holds the sender's chain", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 3)]);
    clock = T0 + KEY_WANT_AFTER_MS;
    await pipeline.retryWaiting();
    // No chain held: the want asks for a re-hand too (the flag absent, as an older build's).
    expect(
      (queued[0].payload as unknown as { body: Record<string, unknown> }).body,
    ).not.toHaveProperty("chain_held");
    rehandAt(sender.own);
    clock += KEY_WANT_ANSWER_EVERY_MS;
    await pageOf(pipeline, [deposit(11, 4)]);
    // MUTATION: never said — the sender re-seals its chain for a device that holds it.
    expect((queued[1].payload as unknown as { body: Record<string, unknown> }).body).toMatchObject({
      numbers: [4],
      chain_held: true,
    });
    // The row is one its own validator takes, and its wire carries the flag.
    const plan = planKeyWant(keyWantRowOf(rowOf(queued[1]))!);
    expect(decodeDmEvent(plan.event.body as Uint8Array, 1)).toMatchObject({
      fields: { chain_held: true },
    });
  });

  // ── A held copy is openable when it is delivered ──

  /**
   * The SENDER of the held copies over its own database: the real `makeHeldCopyKeys`, the real
   * recipient and copy-key repositories, the chain standing at `current`.
   */
  async function heldCopySender(current: number) {
    const s = await makeLocalDb();
    const recipients = new SenderKeyRecipientRepository(s.db as never);
    const copyKeys = new GroupCopyKeyRepository();
    const rows: OutboxOpInput[] = [];
    const signing = toBase64(senderKeyPublicHalf(sender.own).signingPublicKey);
    const port = makeHeldCopyKeys({
      selfUserId: SENDER,
      selfDeviceId: SENDER_DEVICE,
      chainFor: async () => VERIFIED,
      trustOf: async userId => trustListing(userId, [SENDER_DEVICE, RECEIVER_DEVICE]) as never,
      keys: { loadOwn: async () => ({ key: sender.ownAt[current], version: 1 }) as never },
      recipients,
      messageKeys: {
        atPosition: async (_c, epoch, n) =>
          epoch === EPOCH && sender.kept.has(n)
            ? ({ sealed_key: sender.kept.get(n)!, signing_public: signing } as never)
            : null,
      },
      entitlements: copyKeys,
      outbox: { enqueue: async (_t, op) => (rows.push(op), { outbox_id: "k" }) },
      nowMs: () => clock,
    });
    const recordAt = (from: number) =>
      s.db.runInTransaction(tx =>
        recipients.record(
          [
            {
              conversation_id: GROUP,
              epoch: EPOCH,
              user_id: RECEIVER,
              device_id: RECEIVER_DEVICE,
              session_id: "deposit",
              distributed_at: new Date(clock).toISOString(),
              refused_at: null,
              from_message_number: from,
            },
          ],
          tx,
        ),
      );
    /** The expand of the held copy of `n` to the receiver's device, in one transaction. */
    const expand = (n: number) =>
      s.db.runInTransaction(tx =>
        port.oweCopies(tx, sender.payloads[n], [{ userId: RECEIVER, deviceId: RECEIVER_DEVICE }]),
      );
    const entitlements = () =>
      (
        s.raw
          .prepare(
            `SELECT message_number AS n FROM group_copy_key_entitlements ORDER BY message_number`,
          )
          .all() as Array<{ n: number }>
      ).map(r => r.n);
    return { s, recipients, copyKeys, rows, recordAt, expand, entitlements, signing };
  }

  /** A queued `group.message-keys` row as the receiver's applier reads it off the wire. */
  const arrived = (op: OutboxOpInput) => {
    const plan = planMessageKeys(messageKeysRowOf(rowOf(op))!, sealed =>
      openArchiveKeyBytes(sealed, WRAP),
    );
    expect(plan.toDevice).toEqual({ userId: RECEIVER, deviceId: RECEIVER_DEVICE });
    return eventOf(decodeDmEvent(plan.event.body as Uint8Array, 1), {
      userId: SENDER,
      deviceId: SENDER_DEVICE,
    });
  };

  it("end to end: a door closed for three sends, then the door and a re-hand at the current position: all three open with no want", async () => {
    // The sender sent 0, 1 and 2 while the receiver's door was missing (held placeholders), so
    // nothing of the epoch was ever recorded for its device. Then the door came: the copies are
    // expanded to its device, and the key is re-handed at the chain's current position (3).
    const snd = await heldCopySender(3);
    for (const n of [0, 1, 2]) await snd.expand(n);
    // The expand's transaction wrote the entitlement and one keys row per copy, each with its key.
    // MUTATION: not called at the expand — no row, and the copies wait an hour for a want.
    expect(snd.entitlements()).toEqual([0, 1, 2]);
    expect(
      snd.rows.map(op => messageKeysRowOf(rowOf(op))!.body.keys.map(k => k.message_number)),
    ).toEqual([[0], [1], [2]]);
    // A held copy's keys answer no want: no `numbers` (nothing to mark declined).
    expect(snd.rows.every(op => messageKeysRowOf(rowOf(op))!.body.numbers === undefined)).toBe(
      true,
    );
    await snd.recordAt(3);

    // THE RECEIVER: the copies come first (no chain held: they wait on the key), then the keys
    // rows, unasked, then the re-handed chain at 3.
    const pipeline = build();
    await pageOf(pipeline, [deposit(10, 0), deposit(11, 1), deposit(12, 2)]);
    expect(waits()).toHaveLength(3);
    for (const op of snd.rows)
      await f.db.runInTransaction(tx => keysApplier().apply(arrived(op), tx));
    // MUTATION: unasked keys refused `not-asked` — the copies wait for a want, then an answer.
    expect(oneShotCount()).toBe(3);
    rehandAt(sender.ownAt[3]);
    await waiting.makeDueFor(SENDER, clock);
    await pipeline.retryWaiting();
    expect(journal.sort()).toEqual(["message 0", "message 1", "message 2"]);
    expect(waits()).toEqual([]);
    // Opened with no want at all.
    expect(queued).toEqual([]);
    // What the sender sends next opens under the re-handed chain.
    await pageOf(pipeline, [deposit(13, 3)]);
    expect(journal).toContain("message 3");
    await snd.s.close();
  });

  it("the keys first, then the re-hand, then the copies: they open on arrival, no want", async () => {
    const snd = await heldCopySender(3);
    for (const n of [0, 1]) await snd.expand(n);
    const pipeline = build();
    for (const op of snd.rows)
      await f.db.runInTransaction(tx => keysApplier().apply(arrived(op), tx));
    rehandAt(sender.ownAt[3]);
    await pageOf(pipeline, [deposit(10, 0), deposit(11, 1)]);
    expect(journal.sort()).toEqual(["message 0", "message 1"]);
    expect(queued).toEqual([]);
    await snd.s.close();
  });

  it("a held copy to a device first handed ABOVE its number owes its key, re-hand before or after the expand", async () => {
    // Re-hand first (the record at 3), then the expand of 1.
    const before = await heldCopySender(3);
    await before.recordAt(3);
    await before.expand(1);
    // MUTATION: only a device with no record owed — a device re-handed above 1 gets no key.
    expect(before.entitlements()).toEqual([1]);
    expect(before.rows).toHaveLength(1);
    // A device handed at or below the number opens it on its chain: nothing owed.
    await before.expand(4);
    expect(before.entitlements()).toEqual([1]);
    expect(before.rows).toHaveLength(1);
    await before.s.close();

    // The expand first (no record yet), then the re-hand at 3: the entitlement stands, and the
    // record's first position is 3 — a later want for 1 is still given its key.
    const after = await heldCopySender(3);
    await after.expand(1);
    await after.recordAt(3);
    expect(after.entitlements()).toEqual([1]);
    expect(
      await after.s.db.runInTransaction(tx =>
        after.recipients.handedFrom(GROUP, EPOCH, RECEIVER, RECEIVER_DEVICE, tx),
      ),
    ).toBe(3);
    const answers: OutboxOpInput[] = [];
    const applier = keyWantApplier({
      selfUserId: SENDER,
      selfDeviceId: SENDER_DEVICE,
      chainFor: async () => VERIFIED,
      trustOf: async userId => trustListing(userId, [SENDER_DEVICE, RECEIVER_DEVICE]) as never,
      keys: { loadOwn: async () => ({ key: sender.ownAt[3], version: 1 }) as never },
      recipients: after.recipients,
      answers: after.copyKeys,
      messageKeys: {
        atPosition: async (_c, _e, n) =>
          sender.kept.has(n)
            ? ({ sealed_key: sender.kept.get(n)!, signing_public: after.signing } as never)
            : null,
      },
      outbox: { enqueue: async (_t, op) => (answers.push(op), { outbox_id: "a" }) },
      nowMs: () => clock,
      afterCommit: () => undefined,
      rehandAnswering: async () => true,
    });
    const askFor = (numbers: number[]) =>
      eventOf(
        {
          type: "group.key-want",
          eventId: "e".repeat(32),
          conversationId: GROUP,
          fields: {
            event_id: "e".repeat(32),
            conversation_id: GROUP,
            sender_device_id: SENDER_DEVICE,
            epoch: EPOCH,
            min_message_number: numbers[0],
            numbers,
            chain_held: true,
          },
        },
        { userId: RECEIVER, deviceId: RECEIVER_DEVICE },
      );
    // 1 was addressed to the device (its copy); 2 never was: refused, below the record's 3.
    await after.s.db.runInTransaction(tx => applier.apply(askFor([1, 2]), tx));
    // MUTATION: the entitlement row not written at the expand — 1 is declined.
    expect(
      (answers[0].payload as unknown as MessageKeysRow).body.keys.map(k => k.message_number),
    ).toEqual([1]);
    await after.s.close();
  });

  it("a copy owed to a device the chain or roster does not admit writes nothing", async () => {
    const snd = await heldCopySender(3);
    const port = (over: Partial<Parameters<typeof makeHeldCopyKeys>[0]>) =>
      makeHeldCopyKeys({
        selfUserId: SENDER,
        selfDeviceId: SENDER_DEVICE,
        chainFor: async () => VERIFIED,
        trustOf: async userId => trustListing(userId, [SENDER_DEVICE, RECEIVER_DEVICE]) as never,
        keys: { loadOwn: async () => ({ key: sender.ownAt[3], version: 1 }) as never },
        recipients: snd.recipients,
        messageKeys: { atPosition: async () => null },
        entitlements: snd.copyKeys,
        outbox: { enqueue: async (_t, op) => (snd.rows.push(op), { outbox_id: "k" }) },
        nowMs: () => clock,
        ...over,
      });
    const owe = (p: ReturnType<typeof makeHeldCopyKeys>) =>
      snd.s.db.runInTransaction(tx =>
        p.oweCopies(tx, sender.payloads[1], [{ userId: RECEIVER, deviceId: RECEIVER_DEVICE }]),
      );
    // MUTATION (each): the judgement dropped — a removed member's or revoked device's copy is
    //   given a message key.
    await owe(port({ chainFor: async () => verifiedWith([{ userId: "x", status: "ACCEPTED" }]) }));
    await owe(port({ trustOf: async userId => trustListing(userId, ["another-phone"]) as never }));
    await owe(port({ chainFor: async () => ({ kind: "empty" }) as never }));
    await owe(
      port({
        keys: {
          loadOwn: async () =>
            ({ key: { ...sender.ownAt[3], epoch: EPOCH + 1 }, version: 1 }) as never,
        },
      }),
    );
    expect(snd.entitlements()).toEqual([]);
    expect(snd.rows).toEqual([]);
    // Admitted, but its key no longer kept: the entitlement stands, no keys row (a want of it is
    // answered without its key, by name).
    await owe(port({}));
    expect(snd.entitlements()).toEqual([1]);
    expect(snd.rows).toEqual([]);
    await snd.s.close();
  });

  it("unasked keys from another device, from a non-member, or past the cap are not stored", async () => {
    const snd = await heldCopySender(3);
    await snd.expand(1);
    // Another device of the sender's account than the chain's.
    await f.db.runInTransaction(tx =>
      keysApplier().apply(
        { ...arrived(snd.rows[0]), sender: { userId: SENDER, deviceId: "another-device" } },
        tx,
      ),
    );
    // MUTATION: the payload's device believed — another device fills the chain's keys.
    expect(oneShotCount()).toBe(0);
    // A sender whose account is no accepted member of the chain here.
    chain = verifiedWith([{ userId: SENDER, status: "INVITED" }]);
    const info = jest.spyOn(logger, "info");
    await f.db.runInTransaction(tx => keysApplier().apply(arrived(snd.rows[0]), tx));
    // MUTATION: unasked keys stored from anyone — any session fills the table.
    expect(oneShotCount()).toBe(0);
    expect(info).toHaveBeenCalledWith(
      "groupCrypto.message_keys_ignored",
      expect.objectContaining({ why: "not-asked" }),
    );
    // A member, with the chain at its cap of unasked keys: not stored past it.
    chain = VERIFIED;
    for (let n = 0; n < UNASKED_KEYS_MAX; n++) {
      f.raw
        .prepare(
          `INSERT INTO group_message_one_shot_keys (group_id, sender_user_id, sender_device_id,
             epoch, message_number, sealed_key, signing_public, stored_ms)
           VALUES (?, ?, ?, ?, ?, 'k', 's', ?)`,
        )
        .run(GROUP, SENDER, SENDER_DEVICE, EPOCH, 1000 + n, clock);
    }
    await f.db.runInTransaction(tx => keysApplier().apply(arrived(snd.rows[0]), tx));
    // MUTATION: no cap — one member device fills this device's key table without end.
    expect(oneShotCount()).toBe(UNASKED_KEYS_MAX);
    expect(info).toHaveBeenCalledWith(
      "groupCrypto.message_keys_ignored",
      expect.objectContaining({ why: "unasked-past-cap" }),
    );
    // Under the cap, taken.
    f.raw.prepare(`DELETE FROM group_message_one_shot_keys WHERE message_number = 1000`).run();
    await f.db.runInTransaction(tx => keysApplier().apply(arrived(snd.rows[0]), tx));
    expect(oneShotCount()).toBe(UNASKED_KEYS_MAX);
    expect(
      f.raw
        .prepare(`SELECT COUNT(*) AS c FROM group_message_one_shot_keys WHERE message_number = 1`)
        .get(),
    ).toEqual({ c: 1 });
    info.mockRestore();
    await snd.s.close();
  });
});

// ── The sender ──────────────────────────────────────────────────────────────

function trustListing(userId: string, deviceIds: string[]) {
  return {
    userId,
    accountPublicKey: new Uint8Array(32),
    roster: { devices: deviceIds.map(deviceId => ({ deviceId, credExpiresAt: EXPIRES })) },
  };
}

function rowOf(op: OutboxOpInput): OutboxRow {
  return { op: op.op, payload: JSON.stringify(op.payload) } as OutboxRow;
}

function eventOf(read: unknown, sender: { userId: string; deviceId: string }): OpenedDmEvent {
  const r = read as { type: string; eventId: string; conversationId: string };
  return {
    type: r.type,
    eventId: r.eventId,
    conversationId: r.conversationId,
    body: read,
    sender,
  } as unknown as OpenedDmEvent;
}

describe("the sender: a want is answered for a member device at the current epoch only", () => {
  const ASKER = "a5555555-5555-4555-8555-555555555555";
  const ASKER_DEVICE = "asker-phone";
  const want = (over: Record<string, unknown> = {}) =>
    eventOf(
      {
        type: "group.key-want",
        eventId: "e".repeat(32),
        conversationId: GROUP,
        fields: {
          event_id: "e".repeat(32),
          conversation_id: GROUP,
          sender_device_id: SENDER_DEVICE,
          epoch: EPOCH,
          min_message_number: 3,
          numbers: [3, 5, 8],
          ...over,
        },
      },
      { userId: ASKER, deviceId: ASKER_DEVICE },
    );

  function sender(opts: {
    members?: Array<{ userId: string; status: string }>;
    devices?: string[];
    epoch?: number;
    distributedAt?: number;
    handed?: boolean;
    /** The asker's first position (`from_message_number`); null: none recorded. */
    entitledFrom?: number | null;
    /** This device holds no key of its own for the conversation. */
    noKey?: boolean;
    /** No hand-over record of the asking device at all. */
    noRecord?: boolean;
    /** When this device last answered a want of the asker for this chain (`group_key_want_answers`). */
    lastAnswered?: number;
    /** Numbers a held copy addressed to the asker entitled it to (`group_copy_key_entitlements`). */
    copyEntitled?: number[];
    /** The server's clock (moved by a case that asks twice). */
    now?: () => number;
  }) {
    const log: string[] = [];
    const answers: OutboxOpInput[] = [];
    const after: Array<() => Promise<void>> = [];
    let answeredAt: number | null = opts.lastAnswered ?? null;
    const deps: KeyWantApplierDeps = {
      selfUserId: SENDER,
      selfDeviceId: SENDER_DEVICE,
      chainFor: async () =>
        verifiedWith(
          opts.members ?? [
            { userId: SENDER, status: "ACCEPTED" },
            { userId: ASKER, status: "ACCEPTED" },
          ],
        ),
      trustOf: async userId => trustListing(userId, opts.devices ?? [ASKER_DEVICE]) as never,
      keys: {
        loadOwn: async () =>
          opts.noKey
            ? null
            : ({ key: { ...OWN, epoch: opts.epoch ?? EPOCH }, version: 1 } as never),
      },
      recipients: {
        handOverOf: async () =>
          opts.noRecord
            ? null
            : {
                distributedAt: new Date(opts.distributedAt ?? T0 - 3_600_000).toISOString(),
                fromMessageNumber: opts.entitledFrom === undefined ? 0 : opts.entitledFrom,
                refusedAt: null,
              },
        oweAgain: async (...a: unknown[]) => (log.push(`owe:${a.slice(0, 4).join(",")}`), true),
      },
      answers: {
        entitledNumbers: async (_tx, _ref, numbers) =>
          new Set(numbers.filter(n => (opts.copyEntitled ?? []).includes(n))),
        lastAnswered: async () => answeredAt,
        recordAnswered: async (_tx, _ref, ms) => void (answeredAt = ms),
      },
      nowMs: opts.now ?? (() => T0),
      afterCommit: (_tx, work) => void after.push(work),
      rehandAnswering: async (c, d) => (log.push(`rehand:${c}:${d}`), opts.handed ?? true),
      // Kept keys of numbers 3, 5 and 8 (5's under another signing key, as after a re-mint).
      messageKeys: {
        atPosition: async (_c, _e, n) =>
          n === 3 || n === 5 || n === 8
            ? ({
                sealed_key: `sealed-${n}`,
                signing_public: n === 5 ? toBase64(fill(32, 1)) : OWN_SIGNING,
              } as never)
            : null,
      },
      outbox: { enqueue: async (_t, op) => (answers.push(op), { outbox_id: "k" }) },
    };
    return { log, after, answers, applier: keyWantApplier(deps) };
  }

  let info: jest.SpyInstance;
  beforeEach(() => (info = jest.spyOn(logger, "info")));
  afterEach(() => jest.restoreAllMocks());
  const ignoredWhy = () =>
    info.mock.calls.filter(([e]) => e === "groupCrypto.key_want_ignored").map(([, x]) => x.why);

  it("re-owes that one record and re-hands after the commit", async () => {
    const s = sender({});
    await s.applier.apply(want(), {} as Tx);
    expect(s.log).toEqual([`owe:${GROUP},${EPOCH},${ASKER},${ASKER_DEVICE}`]);
    // MUTATION: re-handed inside the transaction — the re-hand reads a record not committed yet.
    expect(s.after).toHaveLength(1);
    await s.after[0]();
    expect(s.log).toContain(`rehand:${GROUP}:${ASKER}:${ASKER_DEVICE}`);
    // The keys answer, in the want's own transaction: 3 and 8; 5 is under another signer.
    expect(s.answers).toHaveLength(1);
    expect((s.answers[0].payload as unknown as MessageKeysRow).body).toEqual({
      conversation_id: GROUP,
      sender_device_id: SENDER_DEVICE,
      epoch: EPOCH,
      signing_public: OWN_SIGNING,
      keys: [
        { message_number: 3, sealed_key: "sealed-3" },
        { message_number: 8, sealed_key: "sealed-8" },
      ],
      // What the want asked, copied: 5 is declined by name (no key), never left unanswered.
      numbers: [3, 5, 8],
    });
    expect(info).toHaveBeenCalledWith("groupCrypto.key_want_answered", {
      conversationId: GROUP,
      epoch: EPOCH,
      handed: true,
    });
  });

  it.each([
    ["not-a-member", { members: [{ userId: SENDER, status: "ACCEPTED" }] }, {}],
    [
      "not-a-member",
      {
        members: [
          { userId: SENDER, status: "ACCEPTED" },
          { userId: ASKER, status: "INVITED" },
        ],
      },
      {},
    ],
    ["device-not-listed", { devices: ["another-phone"] }, {}],
    ["old-epoch", { epoch: EPOCH + 1 }, {}],
    ["another-device", {}, { sender_device_id: "some-other-device" }],
    ["too-soon", { lastAnswered: T0 - KEY_WANT_ANSWER_EVERY_MS + 1 }, {}],
    ["malformed", {}, { epoch: "4" }],
  ] as const)("ignores it: %s", async (why, opts, over) => {
    const s = sender(opts as never);
    await s.applier.apply(want(over as Record<string, unknown>), {} as Tx);
    // MUTATION (each): the check dropped — the key is re-handed to whoever asks, whenever.
    expect(s.log).toEqual([]);
    expect(s.after).toEqual([]);
    expect(ignoredWhy()).toEqual([why]);
  });

  it("a key below the asker's entitlement is not given; with no position, none is", async () => {
    const s = sender({ entitledFrom: 5 });
    await s.applier.apply(want(), {} as Tx);
    // MUTATION: the entitlement not read — 3, sealed before the device was owed the epoch, is given.
    expect(
      (s.answers[0].payload as unknown as MessageKeysRow).body.keys.map(k => k.message_number),
    ).toEqual([8]);
    expect(info).toHaveBeenCalledWith("groupCrypto.message_keys_answered", {
      conversationId: GROUP,
      epoch: EPOCH,
      asked: 3,
      given: 1,
      given_by_copy: 0,
      skipped_below_entitlement: 1,
      missing: 1,
      chain_held: false,
    });
    const none = sender({ entitledFrom: null });
    await none.applier.apply(want(), {} as Tx);
    // Answered all the same, with no key: the asker learns it was answered.
    expect((none.answers[0].payload as unknown as MessageKeysRow).body.keys).toEqual([]);
  });

  it("a member device it cannot serve (no key, an old epoch) is answered with no key and the asked numbers; too soon, with nothing", async () => {
    const noKey = sender({ noKey: true });
    await noKey.applier.apply(want(), {} as Tx);
    const old = sender({ epoch: EPOCH + 1 });
    await old.applier.apply(want(), {} as Tx);
    for (const s of [noKey, old]) {
      // MUTATION: ignored silently — the asker asks for 3, 5 and 8 every hour for a month.
      expect(s.answers).toHaveLength(1);
      expect((s.answers[0].payload as unknown as MessageKeysRow).body).toEqual({
        conversation_id: GROUP,
        sender_device_id: SENDER_DEVICE,
        epoch: EPOCH,
        signing_public: null,
        keys: [],
        numbers: [3, 5, 8],
      });
      // Nothing re-handed for it.
      expect(s.log).toEqual([]);
      expect(s.after).toEqual([]);
      // The row it queued is one its own validator takes, and its plan carries the numbers.
      const row = messageKeysRowOf(rowOf(s.answers[0]))!;
      expect(row.body.numbers).toEqual([3, 5, 8]);
    }
    const soon = sender({ lastAnswered: T0 - KEY_WANT_ANSWER_EVERY_MS + 1 });
    await soon.applier.apply(want(), {} as Tx);
    // MUTATION: answered inside the spacing — a want the sender rate-limits marks numbers declined.
    expect(soon.answers).toEqual([]);
  });

  // ── The bound is on ANSWERED wants ──

  const keysOf = (op: OutboxOpInput) =>
    (op.payload as unknown as MessageKeysRow).body.keys.map(k => k.message_number);

  it("a want inside ten minutes of a hand-over that was NOT a want's answer gets its keys", async () => {
    // The door's re-hand recorded the asker a minute ago, at the chain's current position. This once
    // read as "answered recently" and the want was dropped `too-soon`: the copies the
    // door brought, sealed below the re-hand's start, waited an hour. A hand-over of the current
    // position says nothing of the numbers below it; only an ANSWERED want bounds the next.
    const s = sender({ distributedAt: T0 - 60_000 });
    await s.applier.apply(want(), {} as Tx);
    // MUTATION: bounded by `distributedAt` — nothing is queued and 3 and 8 wait an hour.
    expect(s.answers).toHaveLength(1);
    expect(keysOf(s.answers[0])).toEqual([3, 8]);
    expect(ignoredWhy()).toEqual([]);
  });

  it("a second want from the same device and chain inside ten minutes of an answered one gets nothing, record or none", async () => {
    let now = T0;
    for (const opts of [{}, { noRecord: true, copyEntitled: [3] }]) {
      now = T0;
      info.mockClear();
      const s = sender({ ...opts, now: () => now });
      await s.applier.apply(want(), {} as Tx);
      expect(s.answers).toHaveLength(1);
      const handedOnce = s.after.length;
      now = T0 + KEY_WANT_ANSWER_EVERY_MS - 1;
      await s.applier.apply(want(), {} as Tx);
      // MUTATION: the answer not recorded — every want is answered, a re-seal each time.
      // MUTATION: a device with no record unbounded — it makes this device seal on every want.
      expect(s.answers).toHaveLength(1);
      expect(s.after).toHaveLength(handedOnce);
      expect(ignoredWhy()).toEqual(["too-soon"]);
      // Past the ten minutes, answered again.
      now = T0 + KEY_WANT_ANSWER_EVERY_MS;
      await s.applier.apply(want(), {} as Tx);
      expect(s.answers).toHaveLength(2);
    }
  });

  it("a number re-asked because its first answer was lost gets its key again, never a decline", async () => {
    let now = T0;
    const s = sender({ now: () => now });
    await s.applier.apply(want(), {} as Tx);
    // The answer was lost on the way; the asker asks the same numbers past the bound.
    now = T0 + KEY_WANT_ANSWER_EVERY_MS;
    await s.applier.apply(want(), {} as Tx);
    // MUTATION: an "answered once" per number — 3 and 8 come back as declines and are refused.
    expect(s.answers.map(keysOf)).toEqual([
      [3, 8],
      [3, 8],
    ]);
  });

  it("a held copy's entitlement gives a number below the record's first position; an unaddressed one is still refused", async () => {
    // Re-handed at 5 (the door came after the send); a copy of 3 was addressed to the asker.
    const s = sender({ entitledFrom: 5, copyEntitled: [3] });
    await s.applier.apply(want(), {} as Tx);
    // MUTATION: the copies' rows not read — 3 is declined to the very device it was delivered to.
    expect(keysOf(s.answers[0])).toEqual([3, 8]);
    // A device no copy of 3 was addressed to (no row) is refused 3, as before.
    const never = sender({ entitledFrom: 5 });
    await never.applier.apply(want(), {} as Tx);
    expect(keysOf(never.answers[0])).toEqual([8]);
    // No record at all, entitled by copies alone: those numbers and no other.
    const bare = sender({ noRecord: true, copyEntitled: [8] });
    await bare.applier.apply(want(), {} as Tx);
    expect(keysOf(bare.answers[0])).toEqual([8]);
  });

  it("a chain-less asker gets keys and a re-hand; one that says chain_held gets keys only", async () => {
    const without = sender({});
    await without.applier.apply(want(), {} as Tx);
    expect(without.answers).toHaveLength(1);
    expect(without.log).toEqual([`owe:${GROUP},${EPOCH},${ASKER},${ASKER_DEVICE}`]);
    expect(without.after).toHaveLength(1);
    const held = sender({});
    await held.applier.apply(want({ chain_held: true }), {} as Tx);
    expect(keysOf(held.answers[0])).toEqual([3, 8]);
    // MUTATION: `chain_held` not read — the chain is re-sealed for a device that holds it.
    expect(held.log).toEqual([]);
    expect(held.after).toEqual([]);
    // A malformed flag is a malformed want.
    const bad = sender({});
    info.mockClear();
    await bad.applier.apply(want({ chain_held: "yes" }), {} as Tx);
    expect(bad.answers).toEqual([]);
    expect(ignoredWhy()).toEqual(["malformed"]);
  });

  it("a re-hand whose guards hand nothing says so; the record stays owed for the next send", async () => {
    const s = sender({ handed: false });
    await s.applier.apply(want(), {} as Tx);
    await s.after[0]();
    // MUTATION: said as answered — a want the re-hand dropped reads as a key handed.
    expect(info).toHaveBeenCalledWith("groupCrypto.key_want_answered", {
      conversationId: GROUP,
      epoch: EPOCH,
      handed: false,
    });
  });
});

describe("the record a want marks (SenderKeyRecipientRepository, owedSenderKeyDevices)", () => {
  it("is owed at once, keeps its first position, and a hand-over recorded after clears it", async () => {
    const f = await makeLocalDb();
    const r = new SenderKeyRecipientRepository(f.db as never);
    const row = (at: number, from: number) => ({
      conversation_id: GROUP,
      epoch: EPOCH,
      user_id: "bob",
      device_id: "bob-phone",
      session_id: "deposit",
      distributed_at: new Date(at).toISOString(),
      refused_at: null,
      from_message_number: from,
    });
    await f.db.runInTransaction(tx => r.record([row(T0, 2)], tx));
    const owed = async () =>
      owedSenderKeyDevices(["bob:bob-phone"], await r.sessionsFor(GROUP, EPOCH, "fresh"), T0);
    expect(await owed()).toEqual(new Set());
    // Another epoch's record is not touched.
    expect(
      await f.db.runInTransaction(tx =>
        r.oweAgain(GROUP, EPOCH + 1, "bob", "bob-phone", new Date(T0).toISOString(), tx),
      ),
    ).toBe(false);
    expect(
      await f.db.runInTransaction(tx =>
        r.oweAgain(GROUP, EPOCH, "bob", "bob-phone", new Date(T0).toISOString(), tx),
      ),
    ).toBe(true);
    // MUTATION: owed only after a refusal's hour — the answered want hands nothing for an hour.
    expect(await owed()).toEqual(new Set(["bob:bob-phone"]));
    await f.db.runInTransaction(tx => r.record([row(T0 + 1000, 9)], tx));
    expect(await owed()).toEqual(new Set());
    // MUTATION: the record deleted and written again — the device's entitlement from 2 is lost.
    expect(
      await f.db.runInTransaction(tx => r.handedFrom(GROUP, EPOCH, "bob", "bob-phone", tx)),
    ).toBe(2);
    expect(
      await f.db.runInTransaction(tx => r.handOverOf(GROUP, EPOCH, "bob", "bob-phone", tx)),
    ).toEqual({
      distributedAt: new Date(T0 + 1000).toISOString(),
      fromMessageNumber: 2,
      refusedAt: null,
    });
    await f.close();
  });
});

describe("a roster review keeps a refused record's first position", () => {
  it("clears the refusal, owes the device again, and never forgets where it was first handed", async () => {
    const f = await makeLocalDb();
    const r = new SenderKeyRecipientRepository(f.db as never);
    const row = (at: number, from: number) => ({
      conversation_id: GROUP,
      epoch: EPOCH,
      user_id: "bob",
      device_id: "bob-phone",
      session_id: "deposit",
      distributed_at: new Date(at).toISOString(),
      refused_at: null,
      from_message_number: from,
    });
    await f.db.runInTransaction(tx => r.record([row(T0, 2)], tx));
    await f.db.runInTransaction(tx =>
      r.markRefused(GROUP, "bob", "bob-phone", new Date(T0).toISOString(), tx),
    );
    const owed = async (at: number) =>
      owedSenderKeyDevices(["bob:bob-phone"], await r.sessionsFor(GROUP, EPOCH, "fresh"), at);
    // Refused a minute ago: inside the backoff, not owed yet.
    expect(await owed(T0 + 60_000)).toEqual(new Set());
    expect(
      await f.db.runInTransaction(tx =>
        r.forgetRefusedOf("bob", new Date(T0 + 60_000).toISOString(), tx),
      ),
    ).toBe(1);
    // Owed at once, without the backoff.
    // MUTATION: refused_at cleared alone — the record reads as held, and nothing re-hands it.
    expect(await owed(T0 + 60_000)).toEqual(new Set(["bob:bob-phone"]));
    // The re-hand at the chain's current position (9) keeps 2 as the first.
    await f.db.runInTransaction(tx => r.record([row(T0 + 120_000, 9)], tx));
    // MUTATION: the record deleted (as it once was) — the first position becomes 9, and every
    //   message of 2..8 is declined to the device.
    expect(
      await f.db.runInTransaction(tx => r.handOverOf(GROUP, EPOCH, "bob", "bob-phone", tx)),
    ).toEqual({
      distributedAt: new Date(T0 + 120_000).toISOString(),
      fromMessageNumber: 2,
      refusedAt: null,
    });
    expect(await owed(T0 + 120_000)).toEqual(new Set());
    // A record not refused is untouched by a review.
    expect(
      await f.db.runInTransaction(tx =>
        r.forgetRefusedOf("bob", new Date(T0 + 180_000).toISOString(), tx),
      ),
    ).toBe(0);
    await f.close();
  });

  it("a rotation retires the copies' entitlements and the answered wants with the records", async () => {
    const f = await makeLocalDb();
    const r = new SenderKeyRecipientRepository(f.db as never);
    const c = new GroupCopyKeyRepository();
    const ref = (epoch: number) => ({ conversationId: GROUP, epoch, userId: "bob", deviceId: "p" });
    await f.db.runInTransaction(async tx => {
      await c.entitle(tx, ref(EPOCH), 3, T0);
      await c.entitle(tx, ref(EPOCH + 1), 3, T0);
      await c.recordAnswered(tx, ref(EPOCH), T0);
      await c.recordAnswered(tx, ref(EPOCH + 1), T0);
      await r.retireBefore(GROUP, EPOCH + 1, tx);
    });
    const count = (table: string) =>
      (f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    // MUTATION: kept — an entitlement of a retired epoch outlives every key it could name.
    expect(count("group_copy_key_entitlements")).toBe(1);
    expect(count("group_key_want_answers")).toBe(1);
    expect(await f.db.runInTransaction(tx => c.entitledNumbers(tx, ref(EPOCH + 1), [3]))).toEqual(
      new Set([3]),
    );
    await f.close();
  });
});

describe("an own-account sibling as the asker", () => {
  it("owedKeyDevices lists this account's other devices, never this one", async () => {
    const chain = verifiedWith([
      { userId: SENDER, status: "ACCEPTED" },
      { userId: "bob", status: "ACCEPTED" },
    ]);
    // A real transaction: the rule reads which members' vanish this device verified.
    const local = await makeLocalDb();
    const { owed, noTrust } = await local.db.runInTransaction(tx =>
      owedKeyDevices(
        { conversationId: GROUP, epoch: EPOCH, chain: chain as never, nowMs: T0 },
        {
          selfUserId: SENDER,
          selfDeviceId: SENDER_DEVICE,
          senderKeyRecipients: { sessionsFor: async () => new Map() } as never,
        },
        async userId =>
          trustListing(
            userId,
            userId === SENDER ? [SENDER_DEVICE, RECEIVER_DEVICE] : ["bob-phone"],
          ) as never,
        tx as Tx,
      ),
    );
    await local.close();
    // MUTATION: own devices left out — a linked phone is never handed its sibling's key.
    expect(owed).toEqual(new Set([`${SENDER}:${RECEIVER_DEVICE}`, "bob:bob-phone"]));
    expect(noTrust).toEqual([]);
  });

  it("a want to one's own sibling device plans as a one-device row to this account", async () => {
    const queued: OutboxOpInput[] = [];
    const f = await makeLocalDb();
    await f.db.runInTransaction(async tx => {
      await tx.execute(
        `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
           payload, sender_user_id, reason, next_try_ms, created_ms)
         VALUES ('w1', 1, 1, 'held', ?, ?, ?, 'group-key-pending', 0, 0)`,
        [
          MAILBOX,
          JSON.stringify({
            group_id: GROUP,
            sender_device_id: RECEIVER_DEVICE,
            epoch: EPOCH,
            message_number: 5,
          }),
          SENDER,
        ],
      );
      await queueKeyWant(
        {
          chainFor: async () => VERIFIED,
          waiting: new DepositWaitingRepository(f.db as never),
          outbox: { enqueue: async (_t, op) => (queued.push(op), { outbox_id: "o" }) },
          nowMs: () => T0,
          holdsChain: async () => false,
        },
        { groupId: GROUP, senderUserId: SENDER, senderDeviceId: RECEIVER_DEVICE, epoch: EPOCH },
        tx,
      );
    });
    await f.close();
    const planner = groupControlPlanner({
      openSelfSealed: () => new Uint8Array(0),
      openMessageKey: () => new Uint8Array(32),
      recipients: { markRefused: async () => undefined },
      nowIso: () => "T",
      others: {
        plan: async () => {
          throw new Error("a key want is the carrier's to plan");
        },
        onPeerJobsSettled: async () => undefined,
      },
    });
    const plan = await planner.plan(rowOf(queued[0]), {} as Tx);
    // MUTATION: handed to the flows' planner — refused `to_device_id without own_copy`.
    expect(plan).toMatchObject({
      peers: [SENDER],
      ownCopy: false,
      toDevice: { userId: SENDER, deviceId: RECEIVER_DEVICE },
    });
    expect(decodeDmEvent(plan.event.body as Uint8Array, 1)).toMatchObject({
      type: "group.key-want",
      conversationId: GROUP,
      fields: { sender_device_id: RECEIVER_DEVICE, epoch: EPOCH, min_message_number: 5 },
    });
  });
});
