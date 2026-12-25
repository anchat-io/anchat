/**
 * The mailbox catching up, as one fact: raised and cleared by the pull's
 * tip and the woken held rows; shown as the header's "Updating…"; the chat list ordered by recency
 * alone while it stands; the list's re-reads coalesced to one per page or pass, the last never
 * lost.
 *
 * RULE: every assertion traces to a sentence of `mailboxCatchUp.ts`, `MailboxPuller.ts`
 * (`catchUp`), `depositPipeline.ts` (`retryWaiting`), `updatingSignal.ts`, `chatListOrder.ts`
 * (`byRecency`, `chatListOrder`) or `catchUpCoalescer.ts`.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import {
  MAILBOX_CATCHING_UP,
  MAILBOX_LISTS_HELD,
  MAILBOX_ORIGIN,
  MailboxCatchUp,
  mailboxCatchingUpNow,
} from "@/infrastructure/delivery/mailboxCatchUp";
import { MailboxPuller } from "@/infrastructure/delivery/MailboxPuller";
import { DepositPipeline, type HeldRead } from "@/infrastructure/delivery/depositPipeline";
import { MailboxStateRepository } from "@/data/repositories/MailboxStateRepository";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { watchUpdating } from "@/infrastructure/sync/connection/updatingSignal";
import { byActivityThenRecency, chatListOrder, type OrderedChatRow } from "@/shared/chatListOrder";
import { CatchUpCoalescer, type CatchUpReRead } from "@/shared/catchUpCoalescer";
import { holdWhileCatchingUp } from "@/presentation/hooks/holdWhileCatchingUp";
import { logger } from "@/infrastructure/logger";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const root = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
/** The emitter's immediate signals dispatch on a microtask. */
const settle = () => new Promise<void>(r => setTimeout(r, 0));

/** A MailboxCatchUp over a recording emitter. */
function recorded() {
  const said: Array<{ topic: string; payload?: Record<string, unknown> }> = [];
  const emitter = {
    emitImmediate: (topic: string, payload?: Record<string, unknown>) =>
      void said.push({ topic, payload }),
  };
  return { catchUp: new MailboxCatchUp(emitter), said, emitter };
}
const actives = (said: Array<{ topic: string; payload?: Record<string, unknown> }>) =>
  said.filter(s => s.topic === MAILBOX_CATCHING_UP).map(s => s.payload?.active);

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
});

// ── The fact ────────────────────────────────────────────────────────────────

describe("the catch-up rises and falls on its facts, said once per change", () => {
  it("the pull's tip and the woken held rows, either one holding it up", () => {
    const { catchUp, said, emitter } = recorded();
    expect(mailboxCatchingUpNow(emitter)).toBe(false);
    catchUp.pullBehind(true);
    catchUp.pullBehind(true);
    catchUp.heldWoken(true);
    expect(mailboxCatchingUpNow(emitter)).toBe(true);
    catchUp.pullBehind(false);
    // Still woken held rows: it stands.
    expect(catchUp.isActive()).toBe(true);
    catchUp.heldWoken(false);
    // MUTATION (judge: said on every call): [true, true, true, false, false].
    expect(actives(said)).toEqual([true, false]);
  });

  it("each change is logged once, with the clause that holds it", () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { catchUp } = recorded();
    catchUp.pullBehind(true);
    catchUp.pullBehind(true);
    catchUp.heldWoken(true);
    catchUp.pullBehind(false);
    catchUp.heldWoken(false);
    catchUp.heldWoken(false);
    const lines = info.mock.calls.filter(c => c[0] === "mailbox.catching_up").map(c => c[1]);
    // MUTATION (logged on every call): six lines for two changes.
    expect(lines).toEqual([
      { active: true, pull: true, held: false },
      { active: false, pull: false, held: false },
    ]);
  });

  it("only the fact is said, never a commit; the teardown says the end", () => {
    const { catchUp, said, emitter } = recorded();
    catchUp.pullBehind(true);
    // MUTATION (a commit said per page): the list re-reads on every page of a catch-up.
    expect(said.map(s => s.topic)).toEqual([MAILBOX_CATCHING_UP, MAILBOX_LISTS_HELD]);
    catchUp.dispose();
    expect(actives(said)).toEqual([true, false]);
    expect(mailboxCatchingUpNow(emitter)).toBe(false);
  });
});

describe("the puller tells the tip", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(() => f.close());

  it("stands while pages say there are more, and falls when the run ends", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    for (let seq = 1; seq <= 5; seq++) {
      server.deposits.push({
        seq,
        blob: "x",
        deposited_min: 1,
        door_kind: "contact",
      } as ServedDeposit);
    }
    const { catchUp, said } = recorded();
    const seenActive: boolean[] = [];
    let runsBegun = 0;
    const state = new MailboxStateRepository(f.db as never);
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) =>
          op === "mailbox.register" ? { mailbox_id: MAILBOX } : server.handle(op, payload),
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state,
      pipeline: {
        processPage: async (_m, page) => {
          seenActive.push(catchUp.isActive());
          return page[page.length - 1].seq;
        },
        serverAnswered: () => undefined,
        pullRunBegan: () => {
          runsBegun += 1;
        },
      },
      waiting: new DepositWaitingRepository(f.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
      pageLimit: 2,
    });
    await puller.register();
    await puller.pull("register");
    // Pages of 2, 2, 1: the first two said more, and the last is laid in still catching up — it
    // is lowered only once that page's cursor committed.
    // MUTATION (MailboxPuller: pullBehind(page.more) not told): [false, false, false].
    // MUTATION (lowered before the page settled): [true, true, false].
    expect(seenActive).toEqual([true, true, true]);
    expect(catchUp.isActive()).toBe(false);
    expect(actives(said)).toEqual([true, false]);
    // Only the fact: nothing per page.
    expect(said.every(s => s.topic === MAILBOX_CATCHING_UP || s.topic === MAILBOX_LISTS_HELD)).toBe(
      true,
    );
    // One pull run, one start told to the pipeline (its unreadable senders asked again).
    // MUTATION (not told): a door that timed out once is never asked again in this stack.
    expect(runsBegun).toBe(1);
  });

  it("woken held rows at the tip: the fact stays up from the pull into their pass, and a held list reads once, at the end", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    for (let seq = 1; seq <= 3; seq++) {
      server.deposits.push({
        seq,
        blob: "x",
        deposited_min: 1,
        door_kind: "contact",
      } as ServedDeposit);
    }
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    const facts: boolean[] = [];
    emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p => void facts.push(p?.active === true));
    let reads = 0;
    const held = holdWhileCatchingUp(emitter, () => {
      reads += 1;
    });
    const waiting = new DepositWaitingRepository(f.db as never);
    waiting.wokenHeldCount = async () => 1;
    // A held row woken (its sender became readable): the pass after the tip works it.
    let pass: (() => void) | null = null;
    const passDone = new Promise<void>(resolve => (pass = resolve));
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) =>
          op === "mailbox.register" ? { mailbox_id: MAILBOX } : server.handle(op, payload),
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state: new MailboxStateRepository(f.db as never),
      pipeline: {
        processPage: async (_m, page) => {
          // Every deposit's commit is the mailbox's change: held while catching up.
          held.handler(undefined, MAILBOX_ORIGIN);
          return page[page.length - 1].seq;
        },
        serverAnswered: () => undefined,
        retryWaiting: async () => {
          // The pass runs after the pull's own step: its rows land later.
          await new Promise(r => setImmediate(r));
          held.handler(undefined, MAILBOX_ORIGIN);
          catchUp.heldWoken(false);
          pass?.();
        },
      },
      waiting,
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
      pageLimit: 2,
    });
    await puller.register();
    await puller.pull("register");
    await passDone;
    // MUTATION (the held half left to the pass): [true, false, true, false] — two re-reads.
    expect(facts).toEqual([true, false]);
    // MUTATION (a re-read per page): three re-reads, one each page and pass.
    expect(reads).toBe(1);
    // A person's own act during a catch-up re-reads at once.
    catchUp.pullBehind(true);
    held.handler(undefined, "mute");
    expect(reads).toBe(2);
    // Nothing held: nothing at the end.
    catchUp.pullBehind(false);
    expect(reads).toBe(2);
    held.off();
  });

  it("a one-page backlog raises no catch-up, and a held list still reads once, after the page", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    for (let seq = 1; seq <= 3; seq++) {
      server.deposits.push({
        seq,
        blob: "x",
        deposited_min: 1,
        door_kind: "contact",
      } as ServedDeposit);
    }
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    const facts: boolean[] = [];
    emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p => void facts.push(p?.active === true));
    let reads = 0;
    const held = holdWhileCatchingUp(emitter, () => {
      reads += 1;
    });
    let readsDuringPage = -1;
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) =>
          op === "mailbox.register" ? { mailbox_id: MAILBOX } : server.handle(op, payload),
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state: new MailboxStateRepository(f.db as never),
      pipeline: {
        processPage: async (_m, page) => {
          // Each deposit its own commit, each the mailbox's change.
          for (let i = 0; i < page.length; i++) held.handler(undefined, MAILBOX_ORIGIN);
          readsDuringPage = reads;
          return page[page.length - 1].seq;
        },
        serverAnswered: () => undefined,
      },
      waiting: new DepositWaitingRepository(f.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
    });
    await puller.register();
    await puller.pull("wake");
    // No "Updating…" for one page.
    expect(facts).toEqual([]);
    // MUTATION (the page not told): three re-reads during the page, one per deposit.
    expect(readsDuringPage).toBe(0);
    expect(reads).toBe(1);
    // A person's own act re-reads at once, page or not.
    held.handler(undefined, "mute");
    expect(reads).toBe(2);
    held.off();
  });

  it("the page's re-read comes as the page lands, before the pull's acknowledgements", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    server.deposits.push({
      seq: 1,
      blob: "x",
      deposited_min: 1,
      door_kind: "contact",
    } as ServedDeposit);
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    let reads = 0;
    const held = holdWhileCatchingUp(emitter, () => {
      reads += 1;
    });
    let readsAtAck = -1;
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          if (op === "mailbox.register") return { mailbox_id: MAILBOX };
          if (op === "mailbox.ack") readsAtAck = reads;
          return server.handle(op, payload);
        },
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state: new MailboxStateRepository(f.db as never),
      pipeline: {
        processPage: async (_m, page) => {
          held.handler(undefined, MAILBOX_ORIGIN);
          return page[page.length - 1].seq;
        },
        serverAnswered: () => undefined,
      },
      waiting: new DepositWaitingRepository(f.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
      acksPerPull: 1,
    });
    await puller.register();
    await puller.pull("wake");
    // MUTATION (lowered only at the run's end): the list waits for the acknowledgements' round trips.
    expect(readsAtAck).toBe(1);
    held.off();
  });

  it("a page whose cursor fails to commit leaves the lists held by nothing", async () => {
    const server = new FakeMailboxServer(MAILBOX);
    server.deposits.push({
      seq: 1,
      blob: "x",
      deposited_min: 1,
      door_kind: "contact",
    } as ServedDeposit);
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    const state = new MailboxStateRepository(f.db as never);
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) =>
          op === "mailbox.register" ? { mailbox_id: MAILBOX } : server.handle(op, payload),
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state,
      pipeline: {
        processPage: async (_m, page) => page[page.length - 1].seq,
        serverAnswered: () => undefined,
      },
      waiting: new DepositWaitingRepository(f.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
    });
    await puller.register();
    state.advance = async () => {
      throw new Error("the disk is full");
    };
    await puller.pull("wake").catch(() => undefined);
    // MUTATION (not lowered at the run's end): the chat list frozen for good.
    expect(catchUp.listsHeldNow()).toBe(false);
  });

  it("a pull that fails on its second page lowers the fact, and the held list reads once", async () => {
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    let reads = 0;
    const held = holdWhileCatchingUp(emitter, () => {
      reads += 1;
    });
    let pulls = 0;
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string) => {
          if (op === "mailbox.register") return { mailbox_id: MAILBOX };
          if (++pulls === 1) {
            return {
              mailbox_id: MAILBOX,
              deposits: [
                {
                  seq: 1,
                  blob: "x",
                  deposited_min: 1,
                  door_kind: "contact",
                  deposit_id: "1".padStart(32, "0"),
                },
              ],
              pruned_below: 0,
              next_seq: 9,
              more: true,
            };
          }
          throw new Error("the socket closed");
        },
      } as never,
      networkBack: () => undefined,
      db: f.db,
      state: new MailboxStateRepository(f.db as never),
      pipeline: {
        processPage: async (_m, page) => {
          held.handler(undefined, MAILBOX_ORIGIN);
          return page[page.length - 1].seq;
        },
        serverAnswered: () => undefined,
      },
      waiting: new DepositWaitingRepository(f.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
    });
    await puller.register();
    await puller.pull("wake").catch(() => undefined);
    // MUTATION (the run's end not told): the fact stays up and the list frozen for good.
    expect(catchUp.isActive()).toBe(false);
    expect(reads).toBe(1);
    held.off();
  });

  it("a run that fails mid-backlog clears it", async () => {
    const { catchUp } = recorded();
    const f2 = f;
    const state = new MailboxStateRepository(f2.db as never);
    let pulls = 0;
    const puller = new MailboxPuller({
      rpc: {
        invoke: async (op: string) => {
          if (op === "mailbox.register") return { mailbox_id: MAILBOX };
          if (++pulls === 1) {
            return {
              mailbox_id: MAILBOX,
              deposits: [
                {
                  seq: 1,
                  blob: "x",
                  deposited_min: 1,
                  door_kind: "contact",
                  deposit_id: "1".padStart(32, "0"),
                },
              ],
              pruned_below: 0,
              next_seq: 9,
              more: true,
            };
          }
          throw new Error("the socket closed");
        },
      } as never,
      networkBack: () => undefined,
      db: f2.db,
      state,
      pipeline: { processPage: async () => null, serverAnswered: () => undefined },
      waiting: new DepositWaitingRepository(f2.db as never),
      peekPublicKey: async () => "peek",
      emitter: { emit: () => undefined },
      catchUp,
    });
    await puller.register();
    // The page stopped short (processPage settled nothing): the run ends, not at the tip.
    await puller.pull("wake");
    // MUTATION (MailboxPuller: not told at the run's end): stays true for good.
    expect(catchUp.isActive()).toBe(false);
  });
});

describe("the retry pass tells the woken held rows", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(() => f.close());

  it("stands while a pass works through woken held rows, falls when the passes end", async () => {
    const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
    const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
    const NOW_MIN = Math.floor(Date.now() / 60_000);
    const server = new FakeMailboxServer(MAILBOX);
    server.deposits.push({
      seq: 1,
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
          senderUserId: BOB,
          senderDeviceId: BOB_DEVICE,
          body: new Uint8Array([ENVELOPE_RATCHET, 7]),
          tell: DEPOSIT_TELL.NOTHING,
        }),
      ),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    } as ServedDeposit);
    const heldWoken: boolean[] = [];
    registerDmEvent("message.new", { apply: async () => undefined });
    let fresh = false;
    const pipeline = new DepositPipeline({
      db: f.db,
      opener: {
        open: async ({ mailboxSeq, depositedMin, deposit }) =>
          ({
            kind: "event",
            event: {
              type: "message.new",
              eventId: `e${mailboxSeq}`,
              body: {} as never,
              sender: { userId: BOB, deviceId: BOB_DEVICE },
              depositedMin,
              mailboxSeq,
              depositKind: deposit.kind,
            },
          }) as OpenOutcome,
        reverify: async () => {
          throw new Error("nothing kept");
        },
      },
      senderUnknown: () => undefined,
      rosters: {
        isFresh: async () => fresh,
        issuedClosedDoor: async () => false,
        // No door to read at first: the page files the deposit held ("unknown").
        refreshViaHeldDoor: async () => fresh,
        holdsReadDoor: async () => true,
        readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
      },
      waiting: new DepositWaitingRepository(f.db as never),
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: keys, previous: null }),
      readHeld: async (seqs: readonly number[]) =>
        server.handle("mailbox.pull", { seqs: [...seqs] }) as HeldRead,
      currentMailbox: async () => MAILBOX,
      catchUp: {
        heldWoken: left => void heldWoken.push(left),
      },
    });
    // The page files the deposit held: its sender has no door to be read by yet.
    expect(await pipeline.processPage(MAILBOX, server.deposits as never)).toBe(1);
    heldWoken.length = 0;
    // Its sender became readable.
    fresh = true;
    // A woken held row the passes work through (one the prejudge lane does not take: a pin it
    // waited for, now held): a pass picks it.
    await f.db.runInTransaction(tx =>
      tx.execute(
        `UPDATE deposits_waiting SET woken_ms = 1, next_try_ms = 0,
           payload = json_set(payload, '$.why', 'anchor-unpinned')`,
      ),
    );
    await pipeline.retryWaiting();
    // MUTATION (retryWaiting: heldWoken not told at the pass's start): [false].
    expect(heldWoken[0]).toBe(true);
    expect(heldWoken[heldWoken.length - 1]).toBe(false);
    expect(await new DepositWaitingRepository(f.db as never).wokenHeldCount()).toBe(0);
  });
});

// ── The header ──────────────────────────────────────────────────────────────

describe("the header's Updating stands while either fact does", () => {
  it("joins the sync replay and the mailbox catch-up, read as it stands at mount", async () => {
    const emitter = new ChangeEmitter();
    const catchUp = new MailboxCatchUp(emitter);
    catchUp.pullBehind(true);
    const seen: boolean[] = [];
    const off = watchUpdating(emitter, u => seen.push(u));
    // Mounted during a catch-up: Updating at once.
    expect(seen).toEqual([true]);
    emitter.emitImmediate("sync_replay_active", { active: true });
    await settle();
    catchUp.pullBehind(false);
    await settle();
    // The replay still stands.
    expect(seen).toEqual([true]);
    emitter.emitImmediate("sync_replay_active", { active: false });
    await settle();
    catchUp.heldWoken(true);
    await settle();
    catchUp.heldWoken(false);
    await settle();
    // MUTATION (watchUpdating: MAILBOX_CATCHING_UP not listened to): the second true never said.
    expect(seen).toEqual([true, false, true, false]);
    off();
    catchUp.dispose();
  });

  it("with no infra, nothing is updating: the label is lowered at once", () => {
    const seen: boolean[] = [];
    watchUpdating(null, u => seen.push(u));
    // MUTATION (no infra, nothing said): [] — the last stack's "Updating…" stands.
    expect(seen).toEqual([false]);
  });

  it("the header hook shows its Updating label from that joined fact, behind its debounce", () => {
    const src = read("src/infrastructure/sync/connection/useConnectionStatusLabel.ts");
    expect(src).toContain(
      "return watchUpdating(tryGetLocalFirstInfra()?.emitter ?? null, setReplayActive);",
    );
    expect(src).toMatch(/setTimeout\(\(\) => setShowUpdating\(true\), UPDATING_DEBOUNCE_MS\)/);
    expect(src).toMatch(/mode === "updating"\s*\? UPDATING_LABEL/);
  });
});

// ── The list's order ────────────────────────────────────────────────────────

describe("the chat list orders by recency alone while catching up", () => {
  const unreadOld: OrderedChatRow = {
    conversation: {
      conversation_id: "a",
      created_at: "t",
      last_message_at: "2026-11-01T00:00:00Z",
    },
    unreadCount: 3,
  };
  const readNew: OrderedChatRow = {
    conversation: {
      conversation_id: "b",
      created_at: "t",
      last_message_at: "2026-11-28T00:00:00Z",
    },
  };
  it("recency while catching up, the unread tier after", () => {
    // MUTATION (chatListOrder: the activity order while catching up): ["a", "b"].
    expect(
      [unreadOld, readNew].sort(chatListOrder(true)).map(r => r.conversation.conversation_id),
    ).toEqual(["b", "a"]);
    expect(
      [unreadOld, readNew].sort(chatListOrder(false)).map(r => r.conversation.conversation_id),
    ).toEqual(["a", "b"]);
    expect(chatListOrder(false)).toBe(byActivityThenRecency);
  });

  it("the list hook takes its order from the catch-up, in all three sorts", () => {
    const src = read("src/features/chats/hooks/useChatListFlow.ts");
    expect(src).toContain("const order = chatListOrder(useMailboxCatchingUp());");
    expect(src.match(/\.sort\(order\)/g)).toHaveLength(3);
    expect(src).not.toContain("byActivityThenRecency)");
  });
});

// ── The list's re-reads ─────────────────────────────────────────────────────

describe("the list's re-reads, one per page or pass while catching up, the last never lost", () => {
  it("holds the mailbox's changes while catching up and releases them once, at the end", () => {
    const reads: CatchUpReRead[] = [];
    const c = new CatchUpCoalescer(w => reads.push(w), MAILBOX_ORIGIN);
    // Not catching up: nothing is held, the caller re-reads as ever.
    expect(c.hold("c1", MAILBOX_ORIGIN)).toBe(false);
    c.setCatchingUp(true);
    expect(c.hold("c1", MAILBOX_ORIGIN)).toBe(true);
    expect(c.hold("c2", MAILBOX_ORIGIN)).toBe(true);
    expect(c.hold("c1", MAILBOX_ORIGIN)).toBe(true);
    expect(reads).toEqual([]);
    // The catch-up ends: the rows held are read, once.
    // MUTATION (setCatchingUp(false) not releasing): the last rows stay unread on the list.
    c.setCatchingUp(false);
    expect(reads).toEqual([{ kind: "rows", conversationIds: ["c1", "c2"] }]);
    // Nothing held: nothing read at the next end.
    c.setCatchingUp(true);
    c.setCatchingUp(false);
    expect(reads).toHaveLength(1);
    c.setCatchingUp(true);
    c.hold(null, MAILBOX_ORIGIN);
    c.hold("c3", MAILBOX_ORIGIN);
    c.setCatchingUp(false);
    expect(reads).toEqual([{ kind: "rows", conversationIds: ["c1", "c2"] }, { kind: "all" }]);
    expect(c.hold("c4", MAILBOX_ORIGIN)).toBe(false);
  });

  it("a person's own act during a catch-up is never held: a local mute re-reads at once", async () => {
    const f = await makeLocalDb();
    try {
      const reads: CatchUpReRead[] = [];
      const c = new CatchUpCoalescer(w => reads.push(w), MAILBOX_ORIGIN);
      c.setCatchingUp(true);
      const held: boolean[] = [];
      f.emitter.on("conversations_changed", (p, origin) => {
        held.push(c.hold((p as { conversationId?: string })?.conversationId ?? null, origin));
      });
      // A mute on this phone: its transaction is the person's, not the mailbox's.
      await f.db.runInTransaction(
        async tx => tx.emit("conversations_changed", { conversationId: "c1" }),
        { origin: "mute" },
      );
      // A deposit's commit: the pipeline's transactions are the mailbox's.
      await f.db.runInTransaction(
        async tx => tx.emit("conversations_changed", { conversationId: "c2" }),
        { origin: MAILBOX_ORIGIN },
      );
      await settle();
      // MUTATION (hold: the origin not asked): [true, true] — the mute waits for the next page.
      expect(held).toEqual([false, true]);
    } finally {
      await f.close();
    }
  });

  it("every transaction of the pipeline is the mailbox's", () => {
    const src = read("src/infrastructure/delivery/depositPipeline.ts");
    const calls = src.match(/this\.deps\.db\.runInTransaction\(/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    // A page's transactions carry MAILBOX_TX itself, with a development build's measurement.
    expect(src).toMatch(/const PAGE_TX: TxOptions = \{ \.\.\.MAILBOX_TX, logEveryHold: true \};/);
    // MUTATION (a transaction without MAILBOX_TX): its changes are re-read at once mid-catch-up.
    expect(src.match(/,\s*(MAILBOX_TX|PAGE_TX),?\s*\)/g)?.length).toBe(calls.length);
  });

  it("useSummaries holds both re-read paths and releases only at the catch-up's end", () => {
    const src = read("src/presentation/hooks/useSummaries.ts");
    expect(src).toContain("if (catchUp.hold(null, origin)) return;");
    expect(src).toContain("if (catchUp.hold(conversationId, origin)) return;");
    expect(src).toContain("}, MAILBOX_ORIGIN);");
    expect(src).toContain("catchUp.setCatchingUp(mailboxListsHeldNow(infra.emitter));");
    // MUTATION (the catch-up alone): a one-page backlog replays on the list.
    expect(src).toMatch(/emitter\.on<\{ active\?: boolean \}>\(MAILBOX_LISTS_HELD/);
    // MUTATION (a release per committed page): the list replays the backlog.
    expect(src).not.toContain("MAILBOX_CATCH_UP_COMMITTED");
  });
});
