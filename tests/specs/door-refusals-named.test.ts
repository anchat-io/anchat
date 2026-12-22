/**
 * Seen on phones, with a recovered contact: a sender whose roster cannot be read holds only its
 * own deposits; a roster read never goes through an intro or QR door; and the gateway's refusal
 * of a door's upgrade is a named fact (4403 a dead capability, 4429 a pause), with a refusal the
 * pool cannot read backed off per door instead of re-upgraded for ever.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DOOR_SOCKETS } from "@/config/deliveryTiming";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  makeDoorRosterRefresh,
  makeSenderRosters,
  ServedKeysCache,
} from "@/infrastructure/delivery/deliveryPorts";
import {
  DoorSocketError,
  DoorSocketPool,
  type DoorSocketLike,
} from "@/infrastructure/delivery/DoorSocketPool";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type HeldDoor,
  type OpenOutcome,
  type SenderRosters,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";

const ALICE = "44444444-4444-4444-8444-444444444444";
const BOB = "66666666-6666-4666-8666-666666666666";
const CAROL = "55555555-5555-4555-8555-555555555555";
const MAILBOX = "0123456789abcdef0123456789abcdef";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const carolKeys = deliveryKeyFromSecrets(1, fill(32, 0x61), fill(64, 0x62));
const NOW_MIN = Math.floor(Date.now() / 60_000);

const contact = (id: string): HeldDoor => ({
  doorId: id.repeat(32).slice(0, 32),
  token: `${id}.mac`,
  expiresMin: NOW_MIN + 1000,
  handshake: null,
});
const intro: HeldDoor = {
  doorId: "9".repeat(32),
  token: "intro.mac",
  expiresMin: NOW_MIN + 1000,
  handshake: {
    replyDoorToken: "r",
    replyDoorId: "8".repeat(32),
    replyDoorExpiresAtMin: NOW_MIN + 1000,
    paysIntroToken: true,
  },
};
const qr: HeldDoor = {
  ...intro,
  doorId: "7".repeat(32),
  handshake: { ...intro.handshake!, paysIntroToken: false },
};

function depositFrom(sender: string, seq: number): ServedDeposit {
  return {
    seq,
    blob: toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: carolKeys.x25519Pub,
          mlkemPub: carolKeys.mlkemPub,
          deliveryKeysHash: carolKeys.hash,
        },
        kind: DEPOSIT_KIND.RATCHET,
        senderUserId: sender,
        senderDeviceId: `${sender.slice(0, 4)}-phone`,
        body: new Uint8Array([2, seq]),
        tell: DEPOSIT_TELL.NOTHING,
      }),
    ),
    deposited_min: NOW_MIN,
    door_kind: "contact",
  };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe("one sender's unreadable roster holds only that sender's deposits", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  it("Alice's doors do not answer: her deposits wait by name, Bob's land, the page goes on, and her waits land once her roster can be read", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    const fresh = new Set<string>([BOB]);
    const reads: string[] = [];
    const rosters: SenderRosters = {
      isFresh: async u => fresh.has(u),
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async u => {
        reads.push(u);
        throw new DoorSocketError("unopened", "door.keys: the socket failed", {
          attempts: 1,
          retryAtMs: Date.now() + 1000,
        });
      },
      readReplyDoor: async () => {
        throw new Error("no reply door here");
      },
    };
    const applied: Array<{ seq: number; sender: string }> = [];
    registerDmEvent("message.new", {
      apply: async e => void applied.push({ seq: e.mailboxSeq, sender: e.sender.userId }),
    });
    const waiting = new DepositWaitingRepository(f.db as never);
    const pipeline = new DepositPipeline({
      db: f.db,
      opener: {
        open: async ({
          deposit: d,
          mailboxSeq,
          depositedMin,
        }: {
          deposit: { kind: number; senderUserId: string; senderDeviceId: string };
          mailboxSeq: number;
          depositedMin: number;
        }): Promise<OpenOutcome> => ({
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e-${mailboxSeq}`,
            body: {} as never,
            sender: { userId: d.senderUserId, deviceId: d.senderDeviceId },
            depositedMin,
            mailboxSeq,
            depositKind: d.kind,
          },
        }),
        reverify: async () => {
          throw new Error("nothing is kept opened here");
        },
      } as never,
      senderUnknown: () => undefined,
      rosters,
      waiting,
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: carolKeys, previous: null }),
      readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
      currentMailbox: async () => MAILBOX,
    });
    const page = [
      depositFrom(ALICE, 23),
      depositFrom(BOB, 24),
      depositFrom(ALICE, 25),
      depositFrom(BOB, 26),
    ];
    server.deposits.push(...page);
    const warn = jest.spyOn(logger, "warn");
    // MUTATION: a page stop on Alice's socket failure — nothing past 23 is settled, Bob waits.
    expect(await pipeline.processPage(MAILBOX, page as never)).toBe(26);
    expect(applied).toEqual([
      { seq: 24, sender: BOB },
      { seq: 26, sender: BOB },
    ]);
    // The page reads no door itself: her first deposit is held, and her roster read
    // is started at that hold, after its commit, without the page waiting.
    await pipeline.senderReadsSettled();
    // MUTATION (no page memo for the hold's read): a second socket attempt for her second deposit.
    expect(reads).toEqual([ALICE]);
    const held = () =>
      f.raw
        .prepare(
          `SELECT mailbox_seq, form, json_extract(payload, '$.why') AS why FROM deposits_waiting
            ORDER BY mailbox_seq`,
        )
        .all();
    // Held: on the server still, nothing of them kept here but their seq and why. Her doors did
    // not answer: the first by the read's landing, the second by the page's memo of it.
    expect(held()).toEqual([
      { mailbox_seq: 23, form: "held", why: "roster-unreadable" },
      { mailbox_seq: 25, form: "held", why: "roster-unreadable" },
    ]);
    expect(warn).toHaveBeenCalledWith(
      "mailbox.sender_roster_unreadable",
      expect.objectContaining({ seq: 23, failure: "unopened" }),
    );
    // A pass asks nothing more of her until her waits are due again.
    await pipeline.retryWaiting();
    expect(reads).toEqual([ALICE]);
    expect(applied.map(a => a.seq)).toEqual([24, 26]);

    // Her roster can be judged now (a door merged, a review): her waits are asked and land.
    fresh.add(ALICE);
    await waiting.makeDueFor(ALICE, Date.now());
    await pipeline.retryWaiting();
    expect(applied.map(a => a.seq)).toEqual([24, 26, 23, 25]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
  });
});

describe("a roster read goes through a contact door, never an intro or QR door", () => {
  const verified = {
    userId: BOB,
    rosterVersion: 1,
    roster: { devices: [], revoked: [] },
    accountPublicKey: new Uint8Array(32),
    devices: [],
    verdict: { anchor: "matched", roster: "unchanged", rosterVersion: 1 },
    identityKeyOf: () => null,
  };
  function rig(
    contactDoors: HeldDoor[],
    call?: (d: HeldDoor) => Promise<unknown>,
    /** Doors the keeper closes as died with their issuer (`closeDoorsOfUnlistedIssuers`). */
    unlisted: string[] = [],
    /** More of `SenderRostersDeps` (the vanish judge). */
    extra: Record<string, unknown> = {},
  ) {
    const asked: string[] = [];
    const closed: string[] = [];
    const steps: string[] = [];
    const openDoorFor = jest.fn(async () => intro);
    const keys = {
      selfUserId: CAROL,
      caller: {
        call: async (d: HeldDoor) => {
          asked.push(d.doorId);
          return call ? call(d) : { user_id: BOB, roster: {}, devices: [] };
        },
      },
      verifier: {
        verifyServedKeys: async () => verified,
        acceptCarried: async () => {
          throw new Error("no carried proof here");
        },
        isPinned: async () => true,
      },
      ownKeys: async () => {
        throw new Error("no own read here");
      },
      refreshOwnRoster: async () => undefined,
      cache: new ServedKeysCache(),
      afterRosterVersion: async () => 1,
      introTokenFor: async () => {
        throw new Error("a roster read never pays an intro token");
      },
      introTokenRefused: () => undefined,
      clock: { nowMs: () => Date.now() },
    };
    const rosters = makeSenderRosters({
      ...keys,
      doors: {
        contactDoorsFor: async () => {
          steps.push("contactDoorsFor");
          return contactDoors.filter(d => !closed.includes(d.doorId));
        },
        closeDoorsOfUnlistedIssuers: async () => {
          steps.push("closeDoorsOfUnlistedIssuers");
          const now = unlisted.filter(id => !closed.includes(id));
          closed.push(...now);
          return now.length;
        },
        ownDoor: async () => null,
        awaitsHandover: async () => true,
        // Not part of the roster reader: here only to prove it is never asked.
        openDoorFor,
      } as never,
      closeDoorNow: async (_u: string, doorId: string) => void closed.push(doorId),
      tokens: { callWithToken: async () => ({}) },
      ...extra,
    } as never);
    return { rosters, asked, closed, openDoorFor, keys, steps };
  }

  it("no contact door: the named fact, no socket asked, the intro door never handed", async () => {
    const info = jest.spyOn(logger, "info");
    const r = rig([]);
    // MUTATION: `openDoorFor` asked — the dead intro door is upgraded.
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(false);
    expect(r.asked).toEqual([]);
    expect(r.openDoorFor).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("delivery.sender_no_contact_door", {});
  });

  it("a trust refresh refuses a friend QR's door as it refuses an intro door", async () => {
    const r = rig([]);
    // MUTATION (`!paysIntroToken`): the QR door is read through for a roster.
    await expect(
      makeDoorRosterRefresh({ ...r.keys, doors: { openDoorFor: async () => qr } } as never)(BOB),
    ).rejects.toMatchObject({ name: "NoSharedConversationError" });
    expect(r.asked).toEqual([]);
  });

  it("a door whose issuer the held roster no longer lists is closed first, with no socket", async () => {
    const dead = contact("a");
    const live = contact("b");
    const r = rig([dead, live], undefined, [dead.doorId]);
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(true);
    // MUTATION (not closed first): the removed device's door costs an upgrade before the live one.
    expect(r.asked).toEqual([live.doorId]);
    expect(r.closed).toEqual([dead.doorId]);
    expect(r.steps.slice(0, 2)).toEqual(["closeDoorsOfUnlistedIssuers", "contactDoorsFor"]);
  });

  it("one roster read at a time per sender: a second asker shares the read in flight", async () => {
    let answer!: (v: unknown) => void;
    const r = rig([contact("a")], () => new Promise(res => (answer = res)));
    const first = r.rosters.refreshViaHeldDoor(BOB);
    const second = r.rosters.refreshViaHeldDoor(BOB);
    for (let i = 0; i < 10 && r.asked.length === 0; i++)
      await new Promise(res => setImmediate(res));
    answer({ user_id: BOB, roster: {}, devices: [] });
    expect(await Promise.all([first, second])).toEqual([true, true]);
    // MUTATION (no single flight in refreshViaHeldDoor): two sockets for one sender.
    expect(r.asked).toHaveLength(1);
    // Settled, the next asker reads afresh.
    const third = r.rosters.refreshViaHeldDoor(BOB);
    for (let i = 0; i < 10 && r.asked.length === 1; i++)
      await new Promise(res => setImmediate(res));
    answer({ user_id: BOB, roster: {}, devices: [] });
    expect(await third).toBe(true);
    expect(r.asked).toHaveLength(2);
  });

  it("a door the gateway closed 4403 (DOOR_CLOSED) is marked closed and the next contact door read", async () => {
    const dead = contact("a");
    const live = contact("b");
    const r = rig([dead, live], async d => {
      if (d.doorId === dead.doorId) {
        throw new RpcError({ code: "DOOR_CLOSED", message: "4403", retryable: false });
      }
      return { user_id: BOB, roster: {}, devices: [] };
    });
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(true);
    expect(r.asked).toEqual([dead.doorId, live.doorId]);
    expect(r.closed).toEqual([dead.doorId]);
  });

  it(`a door whose upgrade failed ${DOOR_SOCKETS.deadAfterUnopened} times in a row is closed once a sibling opens; fewer, it is kept`, async () => {
    const failing = contact("a");
    const live = contact("b");
    let attempts = DOOR_SOCKETS.deadAfterUnopened - 1;
    const r = rig([failing, live], async d => {
      if (d.doorId === failing.doorId) {
        throw new DoorSocketError("unopened", "failed", { attempts, retryAtMs: 0 });
      }
      return { user_id: BOB, roster: {}, devices: [] };
    });
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(true);
    // MUTATION (closed at the first failure): a radio flap closes a live door.
    expect(r.closed).toEqual([]);
    attempts = DOOR_SOCKETS.deadAfterUnopened;
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(true);
    expect(r.closed).toEqual([failing.doorId]);
  });

  it("a door only backing off (no upgrade tried in this walk) is never closed for its stored count", async () => {
    const backing = contact("a");
    const live = contact("b");
    const r = rig([backing, live], async d => {
      if (d.doorId === backing.doorId) {
        throw new DoorSocketError("backing_off", "backing off", {
          attempts: DOOR_SOCKETS.deadAfterUnopened + 5,
          retryAtMs: Date.now() + 60_000,
        });
      }
      return { user_id: BOB, roster: {}, devices: [] };
    });
    expect(await r.rosters.refreshViaHeldDoor(BOB)).toBe(true);
    // MUTATION (`backing_off` counted): an outage's count closes a healthy door for good.
    expect(r.closed).toEqual([]);
  });

  describe("a contact door that answers ACCOUNT_VANISHED", () => {
    // The held `account.vanishing` of a contact whose keys this device read over an hour ago (a
    // cold stack: an account switched to) meets the door after the server erased the account.
    const proof = { statement: { user_id: BOB }, links: [] };
    const vanished = (details?: Record<string, unknown>) => async () => {
      throw new RpcError({
        code: "ACCOUNT_VANISHED",
        message: "vanished",
        retryable: false,
        ...(details ? { details } : {}),
      });
    };

    it("the door's proof is handed to the vanish judge, and the refusal goes on as before", async () => {
      const judge = jest.fn(async () => "vanished" as const);
      const r = rig([contact("a"), contact("b")], vanished({ proof }), [], {
        accountVanished: judge,
      });
      // MUTATION (the proof dropped): the vanish never judged, the contact kept for good.
      await expect(r.rosters.refreshViaHeldDoor(BOB)).rejects.toMatchObject({
        code: "ACCOUNT_VANISHED",
      });
      expect(judge).toHaveBeenCalledTimes(1);
      expect(judge).toHaveBeenCalledWith(BOB, proof);
      // One account's answer: its other doors are not asked for it, none is closed.
      expect(r.asked).toHaveLength(1);
      expect(r.closed).toEqual([]);
    });

    it("no proof: still the judge's to refuse, never an erase on the code alone", async () => {
      const judge = jest.fn(async () => "unverifiable" as const);
      const r = rig([contact("a")], vanished(), [], { accountVanished: judge });
      await expect(r.rosters.refreshViaHeldDoor(BOB)).rejects.toMatchObject({
        code: "ACCOUNT_VANISHED",
      });
      expect(judge).toHaveBeenCalledWith(BOB, undefined);
    });

    it("a judgement that fails is said by name and never replaces the door's answer", async () => {
      const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
      const r = rig([contact("a")], vanished({ proof }), [], {
        accountVanished: async () => {
          throw new Error("db closed");
        },
      });
      await expect(r.rosters.refreshViaHeldDoor(BOB)).rejects.toMatchObject({
        code: "ACCOUNT_VANISHED",
      });
      expect(error).toHaveBeenCalledWith(
        "delivery.sender_account_vanished_failed",
        expect.any(Error),
      );
      error.mockRestore();
    });
  });

  it("every contact door unanswering: the first failure is thrown, the sender's own fact", async () => {
    const r = rig([contact("a")], async () => {
      throw new DoorSocketError("unopened", "failed", { attempts: 1, retryAtMs: 0 });
    });
    await expect(r.rosters.refreshViaHeldDoor(BOB)).rejects.toBeInstanceOf(DoorSocketError);
    expect(r.closed).toEqual([]);
  });
});

describe("the gateway's refusal of a door's upgrade is a named fact", () => {
  class FakeSocket implements DoorSocketLike {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
    }
  }
  let sockets: FakeSocket[];
  const pool = () =>
    new DoorSocketPool({
      socketUrl: "wss://gw/v1/functions/rpc-router/ws",
      namespace: "ns",
      open: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      config: { upgradesPerMinute: 1000 },
    });
  beforeEach(() => {
    sockets = [];
    jest.useFakeTimers();
  });

  it("4403: the call is answered DOOR_CLOSED, and the door is never upgraded again", async () => {
    const p = pool();
    const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[0].onopen?.();
    sockets[0].onclose?.({ code: 4403, reason: "capability revoked" });
    const err = await call;
    // MUTATION (the close's code not read): a DoorSocketError "closed", retried for ever.
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: "DOOR_CLOSED", retryable: false });
    await expect(
      p.call(contact("a"), "door.keys", {}, { cls: "background" }),
    ).rejects.toMatchObject({
      code: "DOOR_CLOSED",
    });
    expect(sockets).toHaveLength(1);
  });

  it("4403 after an error event (React Native fires the error first): the close's code decides", async () => {
    const p = pool();
    const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[0].onerror?.({ message: "Expected HTTP 101" });
    sockets[0].onclose?.({ code: 4403, reason: "" });
    // MUTATION (dropped at the error): `unopened`, and the 4403 never read.
    expect(await call).toMatchObject({ code: "DOOR_CLOSED" });
  });

  it("4429: answered RATE_LIMITED with the reason's seconds, and that door is paused until then", async () => {
    const p = pool();
    const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[0].onopen?.();
    sockets[0].onclose?.({ code: 4429, reason: "30" });
    expect(await call).toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      details: { retry_after: 30 },
    });
    // Within the pause: answered at once, no upgrade. Another door is not paused.
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(
      p.call(contact("a"), "door.keys", {}, { cls: "background" }),
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
      details: { retry_after: 20 },
    });
    expect(sockets).toHaveLength(1);
    p.call(contact("b"), "door.keys", {}, { cls: "background" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    // Past it: upgraded again.
    await jest.advanceTimersByTimeAsync(20_001);
    p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
  });

  it("an upgrade that fails unread backs off per door (1 s doubling), each failure named with the door and the count", async () => {
    const warn = jest.spyOn(logger, "warn");
    const p = pool();
    const failOnce = async (): Promise<unknown> => {
      const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
      await jest.advanceTimersByTimeAsync(1);
      sockets[sockets.length - 1].onerror?.({ message: "403" });
      await jest.advanceTimersByTimeAsync(1);
      return call;
    };
    const first = await failOnce();
    expect(first).toBeInstanceOf(DoorSocketError);
    expect(first).toMatchObject({ failure: "unopened", upgrade: { attempts: 1 } });
    expect(warn).toHaveBeenCalledWith("door_socket.upgrade_failed", {
      door_id: contact("a").doorId,
      failure: "unopened",
      attempts: 1,
      backoff_ms: DOOR_SOCKETS.unopenedBackoffBaseMs,
    });
    // MUTATION (no backoff): upgraded again at once — the dead door's upgrade on every request.
    await expect(
      p.call(contact("a"), "door.keys", {}, { cls: "background" }),
    ).rejects.toMatchObject({
      failure: "backing_off",
      upgrade: { attempts: 1 },
    });
    expect(sockets).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(DOOR_SOCKETS.unopenedBackoffBaseMs);
    expect(await failOnce()).toMatchObject({ upgrade: { attempts: 2 } });
    expect(sockets).toHaveLength(2);
    expect(warn).toHaveBeenLastCalledWith(
      "door_socket.upgrade_failed",
      expect.objectContaining({ attempts: 2, backoff_ms: 2 * DOOR_SOCKETS.unopenedBackoffBaseMs }),
    );
    // Bounded: never past the cap, however many fail.
    for (let i = 3; i <= 20; i++) {
      await jest.advanceTimersByTimeAsync(DOOR_SOCKETS.unopenedBackoffMaxMs);
      await failOnce();
    }
    expect(warn).toHaveBeenLastCalledWith(
      "door_socket.upgrade_failed",
      expect.objectContaining({ attempts: 20, backoff_ms: DOOR_SOCKETS.unopenedBackoffMaxMs }),
    );
    // An upgrade that opens starts the count again.
    await jest.advanceTimersByTimeAsync(DOOR_SOCKETS.unopenedBackoffMaxMs);
    p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    sockets[sockets.length - 1].onopen?.();
    sockets[sockets.length - 1].onclose?.({ code: 1001 });
    await jest.advanceTimersByTimeAsync(1);
    expect(await failOnce()).toMatchObject({ upgrade: { attempts: 1 } });
  });

  it("the network back (a connect) forgets every door's upgrade failures and backoff", async () => {
    const p = pool();
    for (let i = 0; i < 3; i++) {
      const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
      await jest.advanceTimersByTimeAsync(1);
      sockets[sockets.length - 1].onerror?.({});
      await jest.advanceTimersByTimeAsync(1);
      await call;
      await jest.advanceTimersByTimeAsync(DOOR_SOCKETS.unopenedBackoffMaxMs);
    }
    const failedBefore = sockets.length;
    const call = p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[sockets.length - 1].onerror?.({});
    await jest.advanceTimersByTimeAsync(1);
    expect(await call).toMatchObject({ upgrade: { attempts: 4 } });
    p.networkBack();
    // MUTATION (not cleared): `backing_off`, attempts 4 — the outage's count stands.
    p.call(contact("a"), "door.keys", {}, { cls: "background" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(failedBefore + 2);
    sockets[sockets.length - 1].onerror?.({});
    await jest.advanceTimersByTimeAsync(1);
    await expect(
      p.call(contact("a"), "door.keys", {}, { cls: "background" }),
    ).rejects.toMatchObject({
      failure: "backing_off",
      upgrade: { attempts: 1 },
    });
  });

  it("a token door's failure is never logged by its token", async () => {
    const warn = jest.spyOn(logger, "warn");
    const p = pool();
    const call = p
      .callWithToken("secret-cap.mac", "door.keys", {}, { cls: "background", door: "contact" })
      .catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    sockets[0].onerror?.({});
    await jest.advanceTimersByTimeAsync(1);
    await call;
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-cap");
  });
});
