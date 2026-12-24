/**
 * A device's belief about what is held elsewhere follows the account's own record, whoever
 * wrote it. Each case: a transition another device makes while this one is
 * away, which this device used to observe only when it made it itself.
 *
 *  1. Ghost Trail turned on by another device: the own profile that carries it re-flags the
 *     doors this device handed while its row still said "off".
 *  2. The wallet answers ledger: a device that becomes the primary again forgets what it told
 *     contacts in its earlier term, so its first pass tells them what the account shows now.
 *  3. A call unblock made by another device: the doors this device silenced under the block
 *     ring again (the mirror).
 */
import { relationsBy } from "../helpers/profileFixture";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { PROFILE_INCOGNITO_CHANGED } from "@/core/use-cases/settings";
import { raiseHandedDoorsOnUnblock } from "@/core/use-cases/blocks/blockCalls";
import {
  announceWallets,
  applyWallets,
  forgetWalletAnswersSent,
} from "@/core/use-cases/wallets/contactWallets";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { restoreOwnProfileFields } from "@/infrastructure/profile/profileRows";
import { projectRecord } from "@/infrastructure/records/recordProjections";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { contentOf, fakeSealer, fullKeyOf, makeOwner, publishAs } from "../helpers/profileFixture";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function friends(): Promise<{ A: Party; B: Party; conversationId: string }> {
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
  return { A, B, conversationId };
}

const handedTo = async (A: Party, peer: string) =>
  (await readContact(A.db as never, peer))!.doors_to_peer.map(d => d.door_id);

// ---------------------------------------------------------------------------------------------
// 1. Ghost Trail
// ---------------------------------------------------------------------------------------------

describe("1. Ghost Trail turned on by another device re-flags the doors this one handed", () => {
  const owner = makeOwner("marta");
  let f: LocalDbFixture;
  let keys: ProfileKeyRepository;
  let served: Record<string, unknown> | null;
  let said: number;
  let jobs: Promise<void>[];

  beforeEach(async () => {
    f = await makeLocalDb();
    keys = new ProfileKeyRepository(f.db as never, fakeSealer);
    served = null;
    said = 0;
    jobs = [];
    f.emitter.on(PROFILE_INCOGNITO_CHANGED, () => {
      said++;
    });
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at, ghost_trail_enabled)
         VALUES (?, 'marta', 1, 'OFFLINE', 't', 't', 0)`,
      )
      .run(owner.userId);
    await f.db.runInTransaction(tx =>
      keys.saveOwn(
        { userId: owner.userId, epoch: 1, root: owner.root, version: 0, dirty: false },
        tx,
      ),
    );
  });
  afterEach(async () => f.close());

  const makeSync = (self: string, carried: string[] = []) =>
    new ProfileSync({
      selfUserId: () => self,
      acts: () => true,
      readRelationsOf: relationsBy(() => "account"),
      doorProfiles: {
        read: async () => {
          throw new Error("no contact here");
        },
      },
      rpc: {
        invoke: (async (_op: string, payload: { user_ids: string[] }) => ({
          profiles: payload.user_ids.map(id => ({
            user_id: id,
            ...(served ?? { status: "no_access" }),
          })),
        })) as never,
      },
      db: f.db,
      keys,
      signerKey: async () => owner.device.publicKey,
      carriedFields: async () => carried as never,
      queueKeyring: async () => undefined,
      run: (_label, work, onFailure) => {
        jobs.push(work().catch(onFailure));
      },
      isRunning: () => true,
    });

  async function read(sync: ProfileSync): Promise<void> {
    sync.start();
    sync.request([owner.userId], "sibling-updated");
    for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
  }

  const ghost = () =>
    (
      f.raw
        .prepare(`SELECT ghost_trail_enabled AS v FROM users WHERE user_id = ?`)
        .get(owner.userId) as {
        v: number;
      }
    ).v;

  it("the own profile that carries a sibling's toggle says the account's Ghost Trail moved", async () => {
    served = { status: "ok", ...publishAs(owner, contentOf({ ghostTrail: true }), 1, 2) };
    await read(makeSync(owner.userId));
    expect(ghost()).toBe(1);
    // MUTATION: not said by the sync's writer — the doors this device handed stay "shown".
    expect(said).toBe(1);
    // The same version again moves nothing and says nothing.
    await read(makeSync(owner.userId));
    expect(said).toBe(1);
    // Turned off on the sibling: said again.
    served = { status: "ok", ...publishAs(owner, contentOf({ ghostTrail: false }), 1, 3) };
    await read(makeSync(owner.userId));
    expect(ghost()).toBe(0);
    expect(said).toBe(2);
  });

  it("another account's Ghost Trail is that account's: it says nothing about ours", async () => {
    // Read as a peer (the device is another account's): the full key is held as a grant.
    await f.db.runInTransaction(tx =>
      keys.storeInbound(
        { ownerUserId: owner.userId, tier: PROFILE_TIER_FULL, epoch: 1, key: fullKeyOf(owner, 1) },
        "t",
        tx,
      ),
    );
    served = { status: "ok", ...publishAs(owner, contentOf({ ghostTrail: true }), 1, 2) };
    await read(makeSync("someone-else"));
    expect(ghost()).toBe(1);
    expect(said).toBe(0);
  });

  it("laid from the server while a publish holds other fields: said too; held back: not", async () => {
    served = { status: "ok", ...publishAs(owner, contentOf({ ghostTrail: true }), 1, 2) };
    await read(makeSync(owner.userId, ["display_name"]));
    expect(ghost()).toBe(1);
    // MUTATION: `layOwnServerFields` not saying it — a recovered or editing phone never re-flags.
    expect(said).toBe(1);
    // A publish of this device still carries the flag: the person's own value stays, nothing said.
    f.raw.prepare(`UPDATE users SET ghost_trail_enabled = 0 WHERE user_id = ?`).run(owner.userId);
    await read(makeSync(owner.userId, ["ghost_trail_enabled"]));
    expect(ghost()).toBe(0);
    expect(said).toBe(1);
  });

  it("a refused publish's restore that changes the flag says so", async () => {
    await f.db.runInTransaction(tx =>
      restoreOwnProfileFields(
        tx,
        owner.userId,
        ["ghost_trail_enabled"],
        contentOf({ ghostTrail: true }),
      ),
    );
    expect(said).toBe(1);
    await f.db.runInTransaction(tx =>
      restoreOwnProfileFields(
        tx,
        owner.userId,
        ["ghost_trail_enabled", "bio"],
        contentOf({ ghostTrail: true }),
      ),
    );
    expect(said).toBe(1);
  });

  it("the primary's door handed before its sync landed is hidden by the flags' sync it raises", async () => {
    const { A, B } = await friends();
    // A sibling turned Ghost Trail on; this primary's row still says off, and it hands B a door.
    const contact = (await readContact(A.db as never, B.userId))!;
    const flagged = A.ops("door.presence-flags").length;
    await A.db.runInTransaction(tx => A.doors.queueHandover(tx as never, B.userId, contact));
    expect(A.ops("door.presence-flags").length).toBe(flagged);
    // The own profile lands (the row says on) and the composition root's listener of
    // PROFILE_INCOGNITO_CHANGED runs the flags' sync.
    A.ghostTrail.on = true;
    await A.doors.syncPresenceFlags();
    const hidden = A.ops("door.presence-flags")
      .slice(flagged)
      .flatMap(o => (o.payload as { hide: string[] }).hide);
    expect(hidden.sort()).toEqual((await handedTo(A, B.userId)).sort());
  });
});

// ---------------------------------------------------------------------------------------------
// 2. The wallet answers ledger
// ---------------------------------------------------------------------------------------------

describe("2. a device that becomes the primary again tells contacts what the account shows now", () => {
  const SOL = "So1anaAddre55So1anaAddre55So1anaAddre55";

  it("A told X, B (primary) told Y, the role came back to A: A tells X again", async () => {
    const { A, B } = await friends();
    A.db.raw
      .prepare(
        `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES ('w1', ?, 'SOL', ?, 1, 't')`,
      )
      .run(A.userId, SOL);
    A.db.raw
      .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
      .run(A.userId);
    const announce = () =>
      announceWallets({
        db: A.db as never,
        outbox: A.deps.outbox,
        doors: A.doors,
        selfUserId: A.userId,
        own: { tier: async () => "PREMIUM" },
        now: () => A.clock.now,
      });
    const held = () =>
      B.db.raw.prepare(`SELECT wallet_address FROM wallets WHERE user_id = ?`).all(A.userId);

    // A's term: X (its address).
    expect(await announce()).toEqual({ told: 1, unchanged: 0 });
    await deliver(A, B);
    expect(held()).toEqual([{ wallet_address: SOL }]);

    // B's term, which A never sees: Wallet Cloak on, the other primary tells Bob nothing.
    A.clock.now += 60_000;
    const fromSibling: OpenedControlFields = {
      type: "dm.control" as never,
      eventId: "e-sibling",
      sender: { userId: A.userId, deviceId: "dev-alice-2" },
      depositedMin: Math.floor(A.clock.now / 60_000),
      mailboxSeq: 1,
      depositKind: 0,
      fields: null,
    } as never;
    await B.db.runInTransaction(tx =>
      applyWallets(
        fromSibling,
        tx as never,
        { selfUserId: B.userId },
        {
          addresses: {},
          version: A.clock.now,
        },
      ),
    );
    expect(held()).toEqual([]);

    // The role comes back to A, Wallet Cloak off again: what the account shows is X.
    A.clock.now += 60_000;
    // MUTATION: the ledger not forgotten at the move — "unchanged", and Bob keeps Y.
    await A.db.runInTransaction(tx => forgetWalletAnswersSent(tx as never));
    expect(await announce()).toEqual({ told: 1, unchanged: 0 });
    await deliver(A, B);
    expect(held()).toEqual([{ wallet_address: SOL }]);
  });
});

// ---------------------------------------------------------------------------------------------
// 3. A call unblock made by another device
// ---------------------------------------------------------------------------------------------

describe("3. another device's call unblock raises the doors this one silenced under the block", () => {
  const lay = (A: Party, peer: string, body: unknown, version: number) =>
    A.db.runInTransaction(tx =>
      projectRecord(
        {
          recordId: "cb",
          kind: "call-block",
          key: peer,
          version,
          setAt: version,
          body: body as never,
        },
        A.userId,
        {
          silenceDoorsHandedTo: async () => undefined,
          raiseDoorsHandedTo: (via: never, p: string) =>
            raiseHandedDoorsOnUnblock(via, p, { doors: A.doors, now: () => A.clock.now }),
        } as never,
        tx as never,
        "laid",
      ),
    );
  const ringFlags = (A: Party) =>
    A.ops("door.ring-flags").map(o => o.payload as { ring: string[]; silence: string[] });

  it("a door handed silent while the block held rings again when the unblock is laid", async () => {
    const { A, B } = await friends();
    await lay(A, B.userId, { peer_user_id: B.userId, blocked_at: A.clock.now }, 1);
    // Still blocked here (the other device's unblock not laid yet): a door handed now is silent.
    await A.db.runInTransaction(tx =>
      A.records.put(
        "call-block",
        B.userId,
        { peer_user_id: B.userId, blocked_at: A.clock.now } as never,
        tx,
      ),
    );
    const contact = (await readContact(A.db as never, B.userId))!;
    await A.db.runInTransaction(tx => A.doors.queueHandover(tx as never, B.userId, contact));
    const before = ringFlags(A).length;
    await A.db.runInTransaction(tx =>
      A.records.put("call-block", B.userId, { deleted: true } as never, tx),
    );
    await lay(A, B.userId, null, 2);
    const after = ringFlags(A).slice(before);
    // MUTATION: the tombstone raises nothing — B cannot ring through those doors for their week.
    expect(after.flatMap(f => f.ring).sort()).toEqual((await handedTo(A, B.userId)).sort());
    expect(after.flatMap(f => f.silence)).toEqual([]);
  });

  it("a tombstone of a block this device never held raises nothing", async () => {
    const { A, B } = await friends();
    const before = ringFlags(A).length;
    await lay(A, B.userId, null, 2);
    expect(ringFlags(A).slice(before)).toEqual([]);
  });
});
