/**
 * The wallet's send picker, over the real repositories and the real local schema.
 *
 * First, seen on a Pixel: the token send showed no friends while the log said
 * `wallets.stored` five times. The friends were Free, and a Free account answered
 * with NO address — yet Free has the Solana wallet (tierPerks). Now
 * the answer shows the chains the tier opens (`canUseWalletChain`): Free its SOL
 * address, Premium / VIP / an NFT every chain it holds. The picker lists only the
 * friends with an address on the send's chain, and when none has one says so
 * once, apart from "no friends". The answer is also its own fact
 * (`wallet_asks.answered_ms`): "answered: nothing" is not "never answered".
 *
 * And the answering side read a line ending later TODAY as ended: `access_until`
 * is SQLite's "YYYY-MM-DD HH:MM:SS" and was compared as text with an ISO "…T…Z".
 *
 * Second: every tab focus asked every contact (a sealed deposit each). Now a
 * contact that answered is never asked again (its owner announces a change), and
 * an unanswered one at most once in `WALLET_ASK_WINDOW_MS`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  WALLETS_CHANGED,
  WALLET_ASK_WINDOW_MS,
  announceWallets,
  askContactsForWallets,
  localWalletTier,
} from "@/core/use-cases/wallets/contactWallets";
import { loadFriendWallets, type FriendWalletRow } from "@/features/wallet/hooks/friendRows";
import { doorClockMin } from "@/core/use-cases/wallets/recipientStanding";
import {
  askWhenRelationsWired,
  watchFriendWallets,
} from "@/features/wallet/hooks/friendWalletsReader";
import { RelationsNotWiredError } from "@/infrastructure/delivery/relationsRuntime";
import { friendsOnChain, noFriendOnChainMessage } from "@/features/wallet/sendRecipient";
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { CONTACTS_CHANGED } from "@/infrastructure/records/recordProjections";
import { onWalletAnnounceFacts } from "@/infrastructure/delivery/walletAnnounceSignals";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const SOL = "So1anaAddre55So1anaAddre55So1anaAddre55";
const ETH = "0x00000000000000000000000000000000000000aa";

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

/** Alice and Bob are friends; Alice (paid) holds a SOL and an ETH address. */
async function friends(): Promise<{ A: Party; B: Party }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  const ins = A.db.raw.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES (?, ?, ?, ?, ?, 't')`,
  );
  ins.run("w1", A.userId, "SOL", SOL, 1);
  ins.run("w2", A.userId, "ETH", ETH, 0);
  A.db.raw
    .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
    .run(A.userId);
  return { A, B };
}

const askAs = (B: Party) =>
  askContactsForWallets({
    db: B.db as never,
    outbox: B.deps.outbox,
    doors: B.doors,
    now: () => B.clock.now,
  });

/** Bob asks; Alice's device answers; Bob keeps the answer. */
async function ask(A: Party, B: Party): Promise<void> {
  await askAs(B);
  await deliver(B, A);
  await deliver(A, B);
}

/** The picker's list, as `useFriendWallets` builds it (its display fields aside). */
async function picker(B: Party): Promise<FriendWallet[]> {
  return (
    await loadFriendWallets(B.db as never, B.userId, { nowMin: doorClockMin(B.clock.now) })
  ).map(r => ({
    userId: r.user_id,
    username: r.username,
    handle: "",
    displayName: r.display_name,
    profilePictureUrl: null,
    avatarEncryptionKey: null,
    isCustomAvatar: false,
    conversationId: r.conversation_id,
    addresses: r.addresses,
    walletShare: r.walletShare,
    standing: r.standing,
  }));
}

const wantsQueued = (p: Party) =>
  p.ops("dm.control").filter(q => (q.payload as { type: string }).type === "wallets.want").length;
const answersQueued = (p: Party) =>
  p.ops("dm.control").filter(q => (q.payload as { type: string }).type === "wallets").length;

describe("a Free friend's Solana address reaches the Solana picker, and only it", () => {
  it("Free answers its SOL address; the ETH and BTC pickers do not list it, and say why once", async () => {
    const { A, B } = await friends();
    A.paid.on = false; // Free
    await ask(A, B);
    const list = await picker(B);
    // MUTATION (contactWallets.shownTo): a Free account answers nothing — the Solana list is empty.
    expect(friendsOnChain(list, "SOL").map(f => [f.userId, f.addresses.SOL])).toEqual([
      ["alice", SOL],
    ]);
    // MUTATION (contactWallets.shownTo): the tier not read — a Free account's ETH address goes out.
    expect(list[0].addresses).toEqual({ SOL });
    expect(friendsOnChain(list, "ETH")).toEqual([]);
    expect(friendsOnChain(list, "BTC")).toEqual([]);
    expect(noFriendOnChainMessage(list, "ETH", "ETH")).toMatch(
      /None of your friends shares a ETH wallet/,
    );
    expect(noFriendOnChainMessage(list, "SOL", "SOL")).toBeNull();
    // MUTATION (sendRecipient.noFriendOnChainMessage): said with no friends — not "No friends yet".
    expect(noFriendOnChainMessage([], "ETH", "ETH")).toBeNull();
  });

  it("a paid friend answers every chain it holds", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    const [alice] = await picker(B);
    expect(alice).toMatchObject({ walletShare: "shared", addresses: { SOL, ETH } });
  });

  it("a cloaked friend answers nothing: recorded as answered, never as 'not asked'", async () => {
    const { A, B } = await friends();
    expect((await picker(B))[0].walletShare).toBe("unanswered");
    A.db.raw
      .prepare(`UPDATE user_settings SET wallet_cloak_enabled = 1 WHERE user_id = ?`)
      .run(A.userId);
    await ask(A, B);
    // MUTATION (contactWallets.applyWallets): the answer not recorded — "none" reads "unanswered".
    expect((await picker(B))[0]).toMatchObject({ walletShare: "none", addresses: {} });
  });

  it("a line ending later today still counts; one ended this morning does not", async () => {
    const { A } = await friends();
    const noon = Date.UTC(2026, 10, 19, 12);
    const line = (id: string, until: string) =>
      A.db.raw
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at, access_until, created_at, updated_at)
           VALUES (?, ?, 'PREMIUM', 'ADMIN', '2026-11-18 12:00:00', ?, ?, 't', 't')`,
        )
        .run(id, A.userId, until, until);
    const tier = () =>
      A.db.runInTransaction(tx => localWalletTier(A.userId, () => noon).tier(tx as never));
    line("ended", "2026-11-19 06:00:00");
    expect(await tier()).toBe("FREE");
    line("today", "2026-11-19 18:00:00");
    // MUTATION (localWalletTier.tier): the ISO string compared as text — FREE here.
    expect(await tier()).toBe("PREMIUM");
  });
});

describe("asking is bounded: focus reads, a contact that answered is told, not asked", () => {
  it("an unanswered contact is asked once a window; one that answered is not asked again", async () => {
    const { A, B } = await friends();
    expect(await askAs(B)).toEqual({ asked: 1, held: 0, recent: 0 });
    // A second mount or pull within the window asks nobody.
    // MUTATION (askContactsForWallets): no window — a want per contact per mount.
    expect(await askAs(B)).toEqual({ asked: 0, held: 0, recent: 1 });
    expect(wantsQueued(B)).toBe(1);
    B.clock.now += WALLET_ASK_WINDOW_MS;
    expect(await askAs(B)).toEqual({ asked: 1, held: 0, recent: 0 });
    await deliver(B, A);
    await deliver(A, B);
    // Answered: never asked again, however much later.
    B.clock.now += 10 * WALLET_ASK_WINDOW_MS;
    // MUTATION (askContactsForWallets): an answered contact asked again.
    expect(await askAs(B)).toEqual({ asked: 0, held: 1, recent: 0 });
    expect(wantsQueued(B)).toBe(2);
  });

  it("the owner announces a change to the contacts it changes for, and nothing else", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    expect((await picker(B))[0].walletShare).toBe("shared");
    const announce = () =>
      announceWallets({
        db: A.db as never,
        outbox: A.deps.outbox,
        doors: A.doors,
        selfUserId: A.userId,
        own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
      });
    const before = answersQueued(A);
    // Nothing changed since the answer: nobody is told.
    // MUTATION (announceWallets): no comparison — every trigger answers every contact.
    expect(await announce()).toEqual({ told: 0, unchanged: 1 });
    A.db.raw
      .prepare(`UPDATE user_settings SET wallet_cloak_enabled = 1 WHERE user_id = ?`)
      .run(A.userId);
    expect(await announce()).toEqual({ told: 1, unchanged: 0 });
    expect(answersQueued(A)).toBe(before + 1);
    await deliver(A, B);
    // Bob learns it without asking: listed, named, no address.
    const [alice] = await picker(B);
    expect([alice.walletShare, alice.addresses]).toEqual(["none", {}]);
    expect(await askAs(B)).toEqual({ asked: 0, held: 1, recent: 0 });
  });
});

describe("a contact that becomes active while the app runs is told", () => {
  /** The emitter dispatches on a microtask: past it, every handler has run. */
  const dispatched = () => new Promise<void>(r => setImmediate(r));
  // The contact burst's settle window, ended at once (its own case is below).
  const settleAtOnce = {
    set: (fn: () => void) => {
      queueMicrotask(fn);
      return 1;
    },
    clear: () => {},
  };

  it("a new contact is told without being asked", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const ins = A.db.raw.prepare(
      `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES (?, ?, ?, ?, ?, 't')`,
    );
    ins.run("w1", A.userId, "SOL", SOL, 1);
    A.db.raw
      .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
      .run(A.userId);
    // Alice's device runs with the composition root's wiring: an announce per fact.
    const emitter = new ChangeEmitter();
    const announced: Promise<unknown>[] = [];
    const whys: string[] = [];
    onWalletAnnounceFacts(
      emitter,
      A.userId,
      why => {
        whys.push(why);
        announced.push(
          announceWallets({
            db: A.db as never,
            outbox: A.deps.outbox,
            doors: A.doors,
            selfUserId: A.userId,
            own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
          }),
        );
      },
      { timers: settleAtOnce },
    );
    // The start announce: no contact yet, nobody told.
    expect(
      await announceWallets({
        db: A.db as never,
        outbox: A.deps.outbox,
        doors: A.doors,
        selfUserId: A.userId,
        own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
      }),
    ).toEqual({ told: 0, unchanged: 0 });

    // Then they become friends, the app still running.
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await deliver(B, A);
    // The commit that laid Alice's contact record says so (`projectRecord`).
    emitter.emit(CONTACTS_CHANGED);
    await dispatched();
    await Promise.all(announced);
    await deliver(A, B);

    // MUTATION (onWalletAnnounceFacts): the contact listener removed — Bob holds nothing
    // until Alice's next start or his own pull.
    expect(whys).toEqual(["contact"]);
    expect((await picker(B))[0]).toMatchObject({ walletShare: "shared", addresses: { SOL } });
    // Told, never asked.
    expect(wantsQueued(B)).toBe(0);
  });

  it("a contact change that is not a new active contact tells nobody", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    const emitter = new ChangeEmitter();
    const outcomes: Promise<{ told: number; unchanged: number }>[] = [];
    onWalletAnnounceFacts(
      emitter,
      A.userId,
      () => {
        outcomes.push(
          announceWallets({
            db: A.db as never,
            outbox: A.deps.outbox,
            doors: A.doors,
            selfUserId: A.userId,
            own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
          }),
        );
      },
      { timers: settleAtOnce },
    );
    const before = answersQueued(A);
    emitter.emit(CONTACTS_CHANGED);
    await dispatched();
    expect(await Promise.all(outcomes)).toEqual([{ told: 0, unchanged: 1 }]);
    expect(answersQueued(A)).toBe(before);
  });
});

describe("the wallet tab's focus reads; only the pull and the mount ask", () => {
  const source = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");

  it("the focus callback names refreshFriends, never askFriends", () => {
    const screen = source("features/wallet/screens/WalletScreen.tsx");
    // The focus and foreground edges (F18b, useWalletFreshness) read the friends.
    const focus = /useWalletFreshness\("wallet", async \(\) => \{([\s\S]*?)\}\);/.exec(screen);
    expect(focus).not.toBeNull();
    // MUTATION: `askFriends()` in the useWalletFreshness body — a sealed want to every
    // contact on every visit of the tab.
    expect(focus![1]).toContain("refreshFriends()");
    expect(focus![1]).not.toContain("askFriends");
  });

  it("useFriendWallets.refresh reads and never reaches askContacts", () => {
    const hook = source("features/wallet/hooks/useFriendWallets.ts");
    const refresh = /const refresh = useCallback\(async \(\) => \{([\s\S]*?)\}, \[/.exec(hook);
    const read = /const read = useCallback\(async \(fresh: boolean\) => \{([\s\S]*?)\}, \[/.exec(
      hook,
    );
    expect(refresh).not.toBeNull();
    expect(read).not.toBeNull();
    // MUTATION: `askContacts(infra)` in refresh (or in the read it calls) — the focus asks.
    expect(refresh![1]).toContain("read(true)");
    expect(refresh![1]).not.toContain("askContacts");
    expect(read![1]).not.toContain("askContacts");
  });
});

describe("answers are ordered, given by the primary, and bounded", () => {
  /** Apply on Bob a `wallets` answer from Alice with these fields (a crafted deposit). */
  const answerOnBob = (A: Party, B: Party, fields: Record<string, unknown>) =>
    B.db.runInTransaction(tx =>
      B.appliers.get("wallets")!.apply(
        {
          type: "wallets",
          eventId: "f".repeat(32),
          body: {
            type: "wallets",
            eventId: null,
            conversationId: null,
            fields,
            inner: null,
            plaintext: new Uint8Array(),
            suite: 1,
          },
          sender: { userId: A.userId, deviceId: A.deviceId },
          depositedMin: 2,
          mailboxSeq: 9,
          depositKind: DEPOSIT_KIND.RATCHET,
        },
        tx as never,
      ),
    );
  /** Alice's device receives a `wallets.want` from Bob's device `deviceId`. */
  const wantOnAlice = (A: Party, B: Party, deviceId = B.deviceId) =>
    A.db.runInTransaction(tx =>
      A.appliers.get("wallets.want")!.apply(
        {
          type: "wallets.want",
          eventId: "e".repeat(32),
          body: {
            type: "wallets.want",
            eventId: null,
            conversationId: null,
            fields: {},
            inner: null,
            plaintext: new Uint8Array(),
            suite: 1,
          },
          sender: { userId: B.userId, deviceId },
          depositedMin: 1,
          mailboxSeq: 1,
          depositKind: DEPOSIT_KIND.RATCHET,
        },
        tx as never,
      ),
    );

  it("an older answer (a lagging sibling's, a replay) never replaces a newer one, an empty one included", async () => {
    const { A, B } = await friends();
    // An answer with no order is not one this build sent, and is not kept.
    // MUTATION (contactWallets.applyWallets): an unordered answer kept.
    await answerOnBob(A, B, { addresses: { SOL } });
    expect((await picker(B))[0].walletShare).toBe("unanswered");
    await answerOnBob(A, B, { addresses: { SOL }, version: 20 });
    expect((await picker(B))[0].addresses).toEqual({ SOL });
    // MUTATION (contactWallets.applyWallets): no order — the older empty answer wipes it.
    await answerOnBob(A, B, { addresses: {}, version: 10 });
    expect((await picker(B))[0].addresses).toEqual({ SOL });
    await answerOnBob(A, B, { addresses: { SOL }, version: 20 }); // the same, replayed: nothing
    await answerOnBob(A, B, { addresses: {}, version: 30 }); // newer: it stands
    expect((await picker(B))[0]).toMatchObject({ walletShare: "none", addresses: {} });
  });

  it("the answer's version rises with every answer to the contact", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    const first = (
      A.db.raw.prepare(`SELECT version FROM wallet_answers_sent`).get() as { version: number }
    ).version;
    A.paid.on = false;
    // A clock a minute behind the last answer still orders after it.
    // MUTATION (contactWallets.queueAnswer): the version is the clock alone.
    await announceWallets({
      db: A.db as never,
      outbox: A.deps.outbox,
      doors: A.doors,
      selfUserId: A.userId,
      own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
      now: () => first - 60_000,
    });
    await deliver(A, B);
    expect((await picker(B))[0].addresses).toEqual({ SOL });
  });

  it("only the primary answers a want; a want of one device is answered once a window", async () => {
    const { A, B } = await friends();
    A.answerer.on = false;
    await wantOnAlice(A, B);
    // MUTATION (contactWallets.applyWalletsWant): every device answers.
    expect(answersQueued(A)).toBe(0);
    A.answerer.on = true;
    await wantOnAlice(A, B);
    expect(answersQueued(A)).toBe(1);
    // MUTATION (contactWallets.applyWalletsWant): no bound — a flood is a flood of answers.
    await wantOnAlice(A, B);
    expect(answersQueued(A)).toBe(1);
    // Another device of Bob's is answered; what is shown changing is answered at once.
    await wantOnAlice(A, B, "bob-device-2");
    expect(answersQueued(A)).toBe(2);
    A.paid.on = false;
    await wantOnAlice(A, B);
    expect(answersQueued(A)).toBe(3);
    A.clock.now += WALLET_ASK_WINDOW_MS;
    await wantOnAlice(A, B, "bob-device-2");
    expect(answersQueued(A)).toBe(4);
  });
});

describe("the wallet-answer state re-derives once dropped", () => {
  it("with the state dropped, the asker asks again and the answer is kept", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    for (const p of [A, B])
      p.db.raw.exec(`DELETE FROM wallet_asks; DELETE FROM wallet_answers_sent;
        DELETE FROM wallet_wants_answered;`);
    B.db.raw.exec(`DELETE FROM wallets WHERE user_id = 'alice'`);
    expect(await askAs(B)).toEqual({ asked: 1, held: 0, recent: 0 });
    await deliver(B, A);
    await deliver(A, B);
    expect((await picker(B))[0]).toMatchObject({ walletShare: "shared", addresses: { SOL, ETH } });
  });
});

describe("CONTACTS_CHANGED announces are coalesced and owned by the infra", () => {
  /** Timers a test fires by hand. */
  function manualTimers() {
    const pending = new Map<number, () => void>();
    let next = 0;
    return {
      timers: {
        set: (fn: () => void) => {
          pending.set(++next, fn);
          return next;
        },
        clear: (h: unknown) => {
          pending.delete(h as number);
        },
      },
      pending,
      fire() {
        const fns = [...pending.values()];
        pending.clear();
        for (const fn of fns) fn();
      },
    };
  }
  const flushed = () => new Promise<void>(r => setImmediate(r));

  it("a burst of contacts is one pass; a contact laid during it is ONE more after it", async () => {
    const emitter = new ChangeEmitter();
    const t = manualTimers();
    const passes: Array<() => void> = [];
    onWalletAnnounceFacts(emitter, "me", () => new Promise<void>(resolve => passes.push(resolve)), {
      timers: t.timers,
    });
    for (let i = 0; i < 5; i++) emitter.emit(CONTACTS_CHANGED);
    await flushed();
    // MUTATION: not coalesced — five passes over every contact on the write lane.
    expect(passes).toHaveLength(0);
    expect(t.pending.size).toBe(1);
    t.fire();
    expect(passes).toHaveLength(1);
    // Three more contacts land while the pass runs: one rerun, after it.
    for (let i = 0; i < 3; i++) emitter.emit(CONTACTS_CHANGED);
    await flushed();
    expect(passes).toHaveLength(1);
    passes[0]();
    await flushed();
    expect(passes).toHaveLength(2);
    passes[1]();
    await flushed();
    expect(passes).toHaveLength(2);
    expect(t.pending.size).toBe(0);
  });

  it("disposed at teardown: a scheduled pass never runs, nor a rerun owed by one in flight", async () => {
    const emitter = new ChangeEmitter();
    const t = manualTimers();
    let runs = 0;
    const passes: Array<() => void> = [];
    const offs = onWalletAnnounceFacts(
      emitter,
      "me",
      () => {
        runs++;
        return new Promise<void>(resolve => passes.push(resolve));
      },
      { timers: t.timers },
    );
    emitter.emit(CONTACTS_CHANGED);
    await flushed();
    t.fire();
    expect(runs).toBe(1);
    emitter.emit(CONTACTS_CHANGED); // owes a rerun
    await flushed();
    for (const off of offs) off();
    passes[0]();
    await flushed();
    // MUTATION: the coalescer not among the disposers — the owed rerun runs on a torn-down infra.
    expect(runs).toBe(1);
    emitter.emit(CONTACTS_CHANGED);
    await flushed();
    expect(t.pending.size).toBe(0);
  });

  it("a pass is a job of the infra: the coalescer waits for it, and the teardown waits too (M13 gap)", async () => {
    const emitter = new ChangeEmitter();
    const t = manualTimers();
    const lifetime = new InfraLifetime();
    const passes: Array<() => void> = [];
    let runs = 0;
    // The composition root's shape: the announce starts its pass as a job of the stack
    // (lifetime.job, run answering its job) and answers the job.
    const announce = () =>
      lifetime.job(
        "wallets.announce",
        () => {
          runs++;
          return new Promise<void>(resolve => passes.push(resolve));
        },
        () => undefined,
      );
    onWalletAnnounceFacts(emitter, "me", announce, { timers: t.timers });
    emitter.emit(CONTACTS_CHANGED);
    await flushed();
    t.fire();
    expect(runs).toBe(1);
    // A contact laid while the pass runs: the single flight holds, because the job is answered.
    // MUTATION: the announce answers nothing (void) — a second pass starts beside the first.
    emitter.emit(CONTACTS_CHANGED);
    await flushed();
    expect(runs).toBe(1);
    expect(t.pending.size).toBe(0);
    // The teardown waits for the pass in flight.
    lifetime.close();
    let idle = false;
    const waited = lifetime.idle(5_000).then(() => {
      idle = true;
    });
    await flushed();
    // MUTATION: the pass outside the lifetime — the teardown closes the database under it.
    expect(idle).toBe(false);
    passes[0]();
    await waited;
    // The owed rerun asks the closed stack, which starts nothing.
    expect(runs).toBe(1);
  });

  it("the composition root starts the announce as a job of the stack and answers the job", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toMatch(
      /const announceOwnWallets = \(why: string\): Promise<void> =>\s*lifetime\.job\(\s*"wallets\.announce",/,
    );
    expect(root).toContain("onWalletAnnounceFacts(emitter, deliveryUserId, announceOwnWallets)");
  });
});

describe("the picker reads again when a friend or an address lands", () => {
  const flushed = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r));
  };
  /** The read connection before it caught up: it has not seen the wallet rows yet. */
  const lagging = (p: Party) => ({
    getAll: (sql: string, args?: readonly unknown[]) =>
      /FROM wallets\b/.test(sql) ? Promise.resolve([]) : p.db.getAll(sql, args as never),
    getAllFresh: (sql: string, args?: readonly unknown[]) => p.db.getAllFresh(sql, args as never),
    get: (sql: string, args?: readonly unknown[]) => p.db.get(sql, args as never),
    getFresh: (sql: string, args?: readonly unknown[]) => p.db.getFresh(sql, args as never),
  });
  function manualTimers() {
    const pending = new Map<number, () => void>();
    let next = 0;
    return {
      timers: {
        set: (fn: () => void) => {
          pending.set(++next, fn);
          return next;
        },
        clear: (h: unknown) => {
          pending.delete(h as number);
        },
      },
      pending,
      fire() {
        const fns = [...pending.values()];
        pending.clear();
        for (const fn of fns) fn();
      },
    };
  }
  /** Bob's picker, wired as `useFriendWallets` wires it, over a lagging read connection. */
  function watchOn(B: Party, timers = manualTimers().timers) {
    const emitter = new ChangeEmitter();
    const lists: FriendWalletRow[][] = [];
    let loads = 0;
    const watch = watchFriendWallets({
      emitter,
      load: fresh => {
        loads++;
        return loadFriendWallets(lagging(B) as never, B.userId, {
          fresh,
          nowMin: doorClockMin(B.clock.now),
        });
      },
      publish: rows => lists.push(rows),
      fail: err => {
        throw err;
      },
      timers,
    });
    return { emitter, lists, watch, loads: () => loads };
  }

  it("a wallets_changed read sees the answer just committed", async () => {
    const { A, B } = await friends();
    const w = watchOn(B);
    await w.watch.read(false);
    expect(w.lists.at(-1)![0].addresses).toEqual({});
    await ask(A, B);
    w.emitter.emit(WALLETS_CHANGED, { userId: A.userId });
    await flushed();
    // MUTATION (friendWalletsReader, WALLETS_CHANGED → `read(false)`): the lagging read — no address.
    // MUTATION (friendRows.loadFriendWallets, `fresh` ignored): the same.
    expect(w.lists.at(-1)![0].addresses).toEqual({ SOL, ETH });
    w.watch.dispose();
  });

  it("a friend row landing after the address re-reads, once per burst", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    // The address is held; the friend's users row is not active yet (its profile behind).
    B.db.raw.prepare(`UPDATE users SET is_active = 0 WHERE user_id = ?`).run(A.userId);
    const t = manualTimers();
    const w = watchOn(B, t.timers);
    await w.watch.read(true);
    expect(w.lists.at(-1)).toEqual([]);
    B.db.raw.prepare(`UPDATE users SET is_active = 1 WHERE user_id = ?`).run(A.userId);
    const before = w.loads();
    w.emitter.emit("users_changed", { userId: A.userId });
    w.emitter.emit(CONTACTS_CHANGED);
    w.emitter.emit("conversations_changed");
    await flushed();
    // MUTATION (friendWalletsReader, a read per emit): three reads, no settle window.
    expect(w.loads()).toBe(before);
    expect(t.pending.size).toBe(1);
    t.fire();
    await flushed();
    expect(w.loads()).toBe(before + 1);
    // MUTATION (friendWalletsReader, FRIEND_ROW_TOPICS not subscribed): alice stays unlisted.
    expect(
      friendsOnChain(
        w.lists.at(-1)!.map(r => ({ ...r, userId: r.user_id }) as never),
        "SOL",
      ),
    ).toHaveLength(1);
    w.watch.dispose();
    w.emitter.emit("users_changed");
    expect(t.pending.size).toBe(0);
  });

  it("a stale read finishing late does not overwrite a fresher list", async () => {
    const emitter = new ChangeEmitter();
    const answers: Array<(rows: FriendWalletRow[]) => void> = [];
    const lists: string[][] = [];
    const watch = watchFriendWallets({
      emitter,
      load: () => new Promise<FriendWalletRow[]>(resolve => answers.push(resolve)),
      publish: rows => lists.push(rows.map(r => r.user_id)),
      fail: err => {
        throw err;
      },
    });
    const row = (id: string) => ({ user_id: id }) as FriendWalletRow;
    const older = watch.read(false);
    const newer = watch.read(true);
    answers[1]([row("alice"), row("carol")]);
    await newer;
    answers[0]([row("alice")]);
    await older;
    // MUTATION (friendWalletsReader, no latest-wins guard): the older read lands last — carol gone.
    expect(lists).toEqual([["alice", "carol"]]);
    watch.dispose();
  });

  it("the Send sheet reads the friends again as it opens, through the write connection", () => {
    const flow = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletFlow.ts"),
      "utf8",
    );
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useFriendWallets.ts"),
      "utf8",
    );
    const openFlow = /const openSendFlow = useCallback\(\(\) => \{([\s\S]*?)\}, \[/.exec(flow);
    const openWithToken = /const openSendWithToken = useCallback\(([\s\S]*?)\[resetSendState/.exec(
      flow,
    );
    const refresh = /const refresh = useCallback\(async \(\) => \{([\s\S]*?)\}, \[/.exec(hook);
    // MUTATION (useWalletFlow.openSendFlow / openSendWithToken): no read on open.
    expect(openFlow![1]).toContain("void refreshFriends()");
    expect(openWithToken![1]).toContain("void refreshFriends()");
    // MUTATION (useFriendWallets.refresh): `read(false)` — the open reads the lagging connection.
    expect(refresh![1]).toContain("read(true)");
  });

  it("the mount ask waits for the relations, and runs once they are wired", async () => {
    let wire!: (wired: boolean) => void;
    let wired = false;
    let asked = 0;
    const failures: unknown[] = [];
    askWhenRelationsWired({
      whenRelationsWired: () =>
        new Promise<boolean>(resolve => {
          wire = w => {
            wired = w;
            resolve(w);
          };
        }),
      ask: async () => {
        // `infra.relations.doors` before they are built.
        if (!wired) throw new RelationsNotWiredError();
        asked++;
      },
      failed: err => failures.push(err),
    });
    await flushed();
    // MUTATION (askWhenRelationsWired, asked at once): relations-not-wired, and never again.
    expect(failures).toEqual([]);
    expect(asked).toBe(0);
    wire(true);
    await flushed();
    expect(asked).toBe(1);
    expect(failures).toEqual([]);

    // Torn down first, or unmounted: nothing is asked.
    let asks = 0;
    let end!: (w: boolean) => void;
    const dispose = askWhenRelationsWired({
      whenRelationsWired: () => new Promise<boolean>(r => (end = r)),
      ask: async () => {
        asks++;
      },
      failed: () => undefined,
    });
    dispose();
    end(true);
    await flushed();
    expect(asks).toBe(0);
  });
});
