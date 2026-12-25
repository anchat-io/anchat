/**
 * A sender key that reaches a device before its group state is lost.
 *
 * The XR was linked by QR; its sibling re-handed its sender key to it; the XR had not read the
 * group's log yet (`chainFor` → `empty`), so `acceptDistribution` answered
 * `unverified-group-state` and the key was refused and acked. Every later message of that sender
 * waited `awaiting-key` until the sender's next epoch.
 *
 * "Not read yet" is not "hostile": an empty chain with no state read parks the key and asks for
 * the state; the parked key is judged again, against a verified chain, when the first state lands.
 *
 * REAL: `receiveSenderKey`, the carrier's applier, the pipeline and the waiting and replay
 * repositories over SQLite (the park, its slot, the cap), `privateNoStateYet`, the group log
 * runtime's `readForKey` and `followSibling` (the world of `groupLogWorld.ts`). Scripted: the
 * outer opens and the chain verdict.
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
import { LABEL_SENDER_KEY_DISTRIBUTION, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { encodeDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import {
  EMPTY_STATE_PARKS_PER_SENDER,
  receiveSenderKey,
} from "@/core/use-cases/groups/receiveSenderKey";
import { DepositPipeline, type PulledDeposit } from "@/infrastructure/delivery/depositPipeline";
import { senderKeyApplier } from "@/infrastructure/delivery/senderKeyCarrier";
import { SENDER_KEY_LANDED } from "@/infrastructure/delivery/senderKeyLanded";
import { privateNoStateYet } from "@/infrastructure/delivery/groupChainRead";
import {
  registerDeliveryEvent,
  registerGroupEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
  type OpenedDmEvent,
  type OpenedGroupEvent,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { GlogTransportError } from "@/infrastructure/grouplog/transport";
import { SIBLING_FOLLOW_RETRY_MS } from "@/infrastructure/grouplog/GroupLogRuntime";
import type { Tx } from "@/infrastructure/db";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";
import { CONV, World } from "../helpers/groupLogWorld";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const SIBLING = "c2e8a1d4-0f58-4e9c-a69b-52b11a8afe16";
const SIBLING_DEVICE = "s".repeat(64);
const GROUP = "f0dcd067-2349-4a1e-ba80-595de75eb043";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
const MEMBERSHIP = fill(32, 7);
const KEY_SEQ = 70;
const MESSAGE_SEQ = 71;

const distribution = (groupId = GROUP, device = SIBLING_DEVICE, epoch = 4) =>
  sealLabelled(
    LABEL_SENDER_KEY_DISTRIBUTION,
    encodeDistribution({
      groupId,
      epoch,
      senderUserId: SIBLING,
      senderDeviceId: device,
      chainKey: fill(32, 3),
      signingPublicKey: fill(32, 4),
      messageNumber: 0,
      groupStateHash: MEMBERSHIP,
      groupStateRev: 5,
    }),
    1,
  );

const verified = (): ChainVerdict =>
  ({
    kind: "verified",
    head: MEMBERSHIP,
    hashes: [MEMBERSHIP],
    members: [{ userId: SIBLING, status: "ACCEPTED" }],
    membersAt: [[{ userId: SIBLING }]],
    headAuthorUserId: SIBLING,
    log: { revs: [0], headRev: 5 },
  }) as unknown as ChainVerdict;

describe("receiveSenderKey on a chain this device has not verified", () => {
  function deps(chain: ChainVerdict, noState: boolean, parked = 0) {
    const log: string[] = [];
    return {
      log,
      deps: {
        keys: { loadPeer: async () => null, save: async () => void log.push("saved") },
        chainFor: async () => chain,
        askForState: async () => void log.push("asked"),
        selfUserId: "xr-account",
        noStateYet: async () => noState,
        noStateParks: {
          count: async () => parked,
          drop: async () => void log.push("dropped"),
        },
      } as never,
    };
  }
  const receive = (d: ReturnType<typeof deps>) =>
    receiveSenderKey(
      {
        conversationId: GROUP,
        sender: { userId: SIBLING, deviceId: SIBLING_DEVICE },
        inner: distribution(),
        nowIso: "2026-11-22T12:00:00.000Z",
      },
      d.deps,
      {} as Tx,
    );

  it("an empty chain with no state read parks the key, replaces the device's park and asks for the state", async () => {
    const d = deps({ kind: "empty" }, true);
    // MUTATION: refused as `unverified-group-state` — the key is acked and lost for the epoch.
    expect(await receive(d)).toEqual({
      kind: "parked",
      namedRev: 5,
      tailRev: null,
      hashIsCurrent: false,
      noState: true,
      epoch: 4,
    });
    expect(d.log).toEqual(["dropped", "asked"]);
  });

  it.each([
    { kind: "broken", atSeq: 3 },
    { kind: "bad-signature", atSeq: 3 },
    { kind: "malformed", atSeq: 3, detail: "x" },
  ] as unknown as ChainVerdict[])("a hostile chain ($kind) is refused, never parked", async c => {
    const d = deps(c, true);
    // MUTATION: every unverified chain parked — a forged chain holds keys for a month.
    expect(await receive(d)).toMatchObject({
      kind: "refused",
      reason: "unverified-group-state",
      detail: c.kind,
    });
    expect(d.log).toEqual([]);
  });

  it("an empty chain of a group whose state was read (left, erased) is refused", async () => {
    const d = deps({ kind: "empty" }, false);
    // MUTATION: `noStateYet` not asked — a left group parks every key its old members send.
    expect(await receive(d)).toMatchObject({ kind: "refused", reason: "unverified-group-state" });
    expect(d.log).toEqual([]);
  });

  it("past the cap of a sender's parks the key is refused by name, its old park kept", async () => {
    const d = deps({ kind: "empty" }, true, EMPTY_STATE_PARKS_PER_SENDER);
    expect(await receive(d)).toEqual({
      kind: "refused",
      reason: "empty-park-capped",
      detail: String(EMPTY_STATE_PARKS_PER_SENDER),
    });
    expect(d.log).toEqual([]);
  });
});

describe("privateNoStateYet", () => {
  const store = (s: unknown) => ({ load: async () => s }) as never;
  const tx = { get: async () => null } as unknown as Tx;
  it("no log row, or a live one with no head, is no state read; a read or ended one is", async () => {
    expect(await privateNoStateYet({ store: store(null) }, GROUP, tx)).toBe(true);
    expect(
      await privateNoStateYet({ store: store({ state: "live", head: null }) }, GROUP, tx),
    ).toBe(true);
    expect(
      await privateNoStateYet({ store: store({ state: "live", head: { hash: 1 } }) }, GROUP, tx),
    ).toBe(false);
    // MUTATION: a non-live row counted as unread — a left group's keys are parked for a month.
    expect(
      await privateNoStateYet({ store: store({ state: "left", head: null }) }, GROUP, tx),
    ).toBe(false);
  });
});

describe("a key before the group's first state, through the pipeline", () => {
  let f: LocalDbFixture;
  let waiting: DepositWaitingRepository;
  let server: FakeMailboxServer;
  let chain: ChainVerdict;
  let journal: string[];
  let heldKey: boolean;

  const deposit = (seq: number, kind: number, body: Uint8Array): PulledDeposit => ({
    seq,
    deposited_min: NOW_MIN,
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
        kind,
        senderUserId: SIBLING,
        senderDeviceId: SIBLING_DEVICE,
        body,
        tell: DEPOSIT_TELL.MESSAGE,
      }),
    ),
  });
  const pageOf = (p: DepositPipeline, deposits: PulledDeposit[]) => {
    server.deposits.push(...deposits);
    return p.processPage(MAILBOX, deposits);
  };
  /** The key deposits name a group by their seq: each its own event. */
  const groupOfSeq = new Map<number, string>();
  /** And an epoch (4 unless named). */
  const epochOfSeq = new Map<number, number>();

  function build(): DepositPipeline {
    return new DepositPipeline({
      db: f.db,
      opener: {
        open: async ({ mailboxSeq }): Promise<OpenOutcome> => ({
          kind: "event",
          event: {
            type: "group.sender-key",
            eventId: mailboxSeq.toString(16).padStart(32, "0"),
            conversationId: groupOfSeq.get(mailboxSeq) ?? GROUP,
            body: {
              inner: distribution(
                groupOfSeq.get(mailboxSeq) ?? GROUP,
                SIBLING_DEVICE,
                epochOfSeq.get(mailboxSeq) ?? 4,
              ),
            },
            sender: { userId: SIBLING, deviceId: SIBLING_DEVICE },
            depositedMin: NOW_MIN,
            mailboxSeq,
            depositKind: DEPOSIT_KIND.RATCHET,
          } as unknown as OpenedDmEvent,
        }),
        reverify: async () => {
          throw new Error("nothing here is reverified");
        },
      },
      groupOpener: {
        open: async ({ deposit: d, mailboxSeq }): Promise<OpenOutcome> => {
          readGroupDepositBody(d.body);
          if (!heldKey) {
            return {
              kind: "wait",
              reason: "awaiting-key",
              senderUserId: SIBLING,
              groupId: GROUP,
              keyChain: { senderDeviceId: SIBLING_DEVICE, epoch: 4, messageNumber: 9 },
            };
          }
          return {
            kind: "groupEvent",
            event: {
              type: "group.message.new",
              eventId: "m".repeat(32),
              conversationId: GROUP,
              position: Date.now() * 1024,
              depositKind: DEPOSIT_KIND.GROUP,
              body: {} as never,
              sender: { userId: SIBLING, deviceId: SIBLING_DEVICE },
              sealedAtMs: Date.now(),
              depositedMin: NOW_MIN,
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
        readReplyDoor: async () => ({ userId: SIBLING, rosterCurrent: true }),
      },
      waiting,
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: {
        seal: async bytes => `own:${Buffer.from(bytes.map(b => b ^ 0x5a)).toString("base64")}`,
        open: async sealed =>
          new Uint8Array(Buffer.from(sealed.slice(4), "base64").map(b => b ^ 0x5a)),
      },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
    });
  }

  const waits = () =>
    f.raw
      .prepare(`SELECT mailbox_seq, reason FROM deposits_waiting ORDER BY mailbox_seq`)
      .all() as Array<{ mailbox_seq: number; reason: string }>;

  beforeEach(async () => {
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
    f.emitter.declareCommand(SENDER_KEY_LANDED);
    waiting = new DepositWaitingRepository(f.db as never);
    chain = { kind: "empty" };
    journal = [];
    heldKey = false;
    groupOfSeq.clear();
    epochOfSeq.clear();
    resetDeliveryRegistry();
    registerDeliveryEvent(
      "group.sender-key",
      senderKeyApplier({
        keys: {
          loadPeer: async () => null,
          save: async () => {
            heldKey = true;
            journal.push("key");
          },
        },
        chainFor: async () => chain,
        askForState: async () => void journal.push("asked-for-state"),
        selfUserId: "xr-account",
        // No state read while the chain is empty (the XR had no log row at all).
        noStateYet: async () => chain.kind === "empty",
        noStateParks: {
          count: (senderUserId, except, tx) =>
            waiting.countNoStateKeyParks(tx, senderUserId, except),
          drop: (conversationId, sender, epoch, tx) =>
            waiting.dropNoStateKeyPark(tx, conversationId, sender, epoch),
        },
        keyLanded: () => undefined,
        afterCommit: (_tx: unknown, work: () => void) => work(),
      }),
    );
    registerGroupEvent("group.message.new", {
      apply: async e => void journal.push(`message:${e.mailboxSeq}`),
    });
  });

  afterEach(async () => {
    resetDeliveryRegistry();
    await f.close();
  });

  it("the key parks, the state lands, the key is applied and the message waiting on it opens", async () => {
    const pipeline = build();
    const info = jest.spyOn(logger, "info");
    await pageOf(pipeline, [deposit(KEY_SEQ, DEPOSIT_KIND.RATCHET, new Uint8Array([2, 1]))]);
    // MUTATION: refused on receipt — nothing waits, and the message below never opens.
    expect(waits()).toEqual([{ mailbox_seq: KEY_SEQ, reason: "group-state-ahead" }]);
    expect(info).toHaveBeenCalledWith(
      "groupCrypto.sender_key_parked_no_state",
      expect.objectContaining({ conversationId: GROUP }),
    );
    await pageOf(pipeline, [
      deposit(
        MESSAGE_SEQ,
        DEPOSIT_KIND.GROUP,
        groupDepositBody(new TextEncoder().encode('{"m":1}'), new Uint8Array([1])),
      ),
    ]);
    expect(waits()).toEqual([
      { mailbox_seq: KEY_SEQ, reason: "group-state-ahead" },
      { mailbox_seq: MESSAGE_SEQ, reason: "group-key-pending" },
    ]);

    // The first read of the group's log: empty → verified, the head moved from none (the
    // applier's `GROUP_LOG_HEAD_MOVED`), so the wake makes the parks due, as `wireDelivery` does.
    chain = verified();
    await waiting.makeDueForReason("group-state-ahead", Date.now());
    await pipeline.retryWaiting();

    expect(journal).toEqual(["asked-for-state", "key", `message:${MESSAGE_SEQ}`]);
    expect(waits()).toEqual([]);
    info.mockRestore();
  });

  it("one park per sender device and conversation: a later key replaces it", async () => {
    const pipeline = build();
    await pageOf(pipeline, [deposit(KEY_SEQ, DEPOSIT_KIND.RATCHET, new Uint8Array([2, 1]))]);
    await pageOf(pipeline, [deposit(KEY_SEQ + 1, DEPOSIT_KIND.RATCHET, new Uint8Array([2, 2]))]);
    // MUTATION: not dropped — every resend of the key leaves one more park.
    expect(waits()).toEqual([{ mailbox_seq: KEY_SEQ + 1, reason: "group-state-ahead" }]);
  });

  it("a key of another epoch of the same device is another park: both are kept and both land", async () => {
    // A phone back after the group was made: the sender's first key and its next one both
    // arrive before the group's first read.
    epochOfSeq.set(KEY_SEQ + 1, 5);
    const pipeline = build();
    await pageOf(pipeline, [deposit(KEY_SEQ, DEPOSIT_KIND.RATCHET, new Uint8Array([2, 1]))]);
    await pageOf(pipeline, [deposit(KEY_SEQ + 1, DEPOSIT_KIND.RATCHET, new Uint8Array([2, 2]))]);
    // MUTATION: one park per sender device whatever the epoch — the first key is dropped, and
    //   every message sealed under it is lost on this device.
    expect(waits()).toEqual([
      { mailbox_seq: KEY_SEQ, reason: "group-state-ahead" },
      { mailbox_seq: KEY_SEQ + 1, reason: "group-state-ahead" },
    ]);
    chain = verified();
    await waiting.makeDueForReason("group-state-ahead", Date.now());
    await pipeline.retryWaiting();
    expect(journal.filter(j => j === "key")).toHaveLength(2);
    expect(waits()).toEqual([]);
  });

  it("a sender's parks are capped; past the cap the key is refused by name", async () => {
    const pipeline = build();
    const warn = jest.spyOn(logger, "warn");
    for (let i = 0; i <= EMPTY_STATE_PARKS_PER_SENDER; i++) {
      groupOfSeq.set(100 + i, `group-${i}`);
      await pageOf(pipeline, [deposit(100 + i, DEPOSIT_KIND.RATCHET, new Uint8Array([2, i]))]);
    }
    // MUTATION: no cap — one sender parks a key for every conversation id it can name.
    expect(waits()).toHaveLength(EMPTY_STATE_PARKS_PER_SENDER);
    expect(warn).toHaveBeenCalledWith(
      "groupCrypto.sender_key_empty_park_capped",
      expect.objectContaining({ conversationId: `group-${EMPTY_STATE_PARKS_PER_SENDER}` }),
    );
    warn.mockRestore();
  });
});

describe("asking for a state with no log row (readForKey)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("says so by name when no follow could start the log", async () => {
    const w = new World();
    const warn = jest.spyOn(logger, "warn");
    // MUTATION: read regardless — the catch-up finds no row and the key waits in silence.
    await w.devices.get("m2")!.runtime.readForKey(CONV);
    expect(warn).toHaveBeenCalledWith("glog.read_for_key_no_log", { conversation_id: CONV });
  });

  it("a sibling's follow that failed is retried on a timer, and a key's ask starts it again", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    const m2 = w.devices.get("m2")!;
    const read = jest
      .spyOn(w.double, "read")
      .mockRejectedValueOnce(new GlogTransportError("network request failed"));
    const secret = {
      logId: w.logId!,
      secrets: [{ kind: "member" as const, k: 0, ms: fill(32, 9) }],
      ownerRoots: [],
    };
    // Offline: kept, and the next attempt scheduled on the stack's timers.
    // MUTATION: dropped on its first failure — the key that comes next finds no log to read.
    // Kept as the control's apply keeps it, from the account's other device.
    const kept = await m2.db.runInTransaction(tx =>
      m2.runtime.keepSiblingSecret(CONV, "d2", secret, tx as never),
    );
    await m2.runtime.followSibling(CONV, { ...secret, ...kept });
    expect(m2.runtime.holdsSiblingFollow(CONV)).toBe(true);
    expect(w.timers.filter(t => t.user === "m2" && !t.cleared).map(t => t.ms)).toEqual([
      SIBLING_FOLLOW_RETRY_MS[0],
    ]);

    // A key arrives for the group and asks for its state: the follow is started again now.
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    await m2.runtime.readForKey(CONV);
    expect(info).toHaveBeenCalledWith("glog.read_for_key_follow", {
      conversation_id: CONV,
      via: "sibling",
    });
    // The log is started and read; this stand-in secret opens none of it (m2 is no member), which
    // is its own outcome, a warning, never "followed".
    expect(warn).toHaveBeenCalledWith("glog.sibling_follow", {
      conversation_id: CONV,
      outcome: "followed_unopened",
    });
    expect(m2.runtime.holdsSiblingFollow(CONV)).toBe(false);
    expect(read).toHaveBeenCalled();
    // The log row exists now: a later key's ask reads it.
    expect(await m2.db.runInTransaction(tx => m2.store.load(CONV, tx))).not.toBeNull();
  });
});

describe("a page that applied entries makes the parked keys due, head moved or not", () => {
  const { readFileSync } = jest.requireActual<typeof import("fs")>("fs");
  const { join } = jest.requireActual<typeof import("path")>("path");
  const read = (...p: string[]) => readFileSync(join(__dirname, "..", "..", ...p), "utf8");

  it("the applier says a tail moved without the head, and the transport applies the parks on it", () => {
    const applier = read("src", "infrastructure", "grouplog", "GroupLogApplier.ts");
    // MUTATION: not emitted — a key bound at a tail rev an invalid entry reached waits the round.
    expect(applier).toMatch(
      /entriesApplied > 0 && !headMoved\) \{[\s\S]{0,200}tx\.emit\(GROUP_LOG_TAIL_MOVED/,
    );
    const wire = read("src", "infrastructure", "delivery", "wireDelivery.ts");
    // The tail's handler is the membership waits' wake, shared with a freeze.
    const handler = wire.match(/const wakeMembershipWaits = [\s\S]*?\n {2}};/)?.[0] ?? "";
    expect(wire).toContain("declareCommand(GROUP_LOG_TAIL_MOVED)");
    expect(wire).toMatch(/on\(\s*GROUP_LOG_TAIL_MOVED,\s*wakeMembershipWaits\(/);
    // MUTATION: not listened to — the parked key waits for the next head move or the round.
    expect(handler).toMatch(/makeDueForReason\("group-state-ahead"/);
    expect(handler).toMatch(/parked > 0 \? applyParked\(\)/);
    expect(wire).toContain("offTail()");
  });
});
