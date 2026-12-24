/**
 * What a kept blob is, and what it is not.
 *
 * A blob served without a key to open it is kept for the grant that usually follows
 * (`profile-kept-blob.test.ts`). These are its edges: only the tier that failed, at most
 * `KEPT_BLOBS_MAX`, never this account's own, gone with a fresh answer or a lost relation, opened
 * only by an arriving grant, and judged quietly when it still cannot be opened.
 */
import { relationsBy } from "../helpers/profileFixture";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Relation } from "@/infrastructure/delivery/planeOf";
import { KEPT_BLOBS_MAX, ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  cardKeyOf,
  contentOf,
  fakeSealer,
  fullKeyOf,
  makeOwner,
  publishAs,
  type Owner,
  type PublishedProfile,
} from "../helpers/profileFixture";

const SELF = "admin";

let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let owners: Map<string, Owner>;
let served: Map<string, PublishedProfile | "no_access">;
let relation: Map<string, Relation>;
let fetches: Array<{ id: string; have: number | undefined; nameThen: string | null }>;
let missing: Array<{ ownerUserId: string; reason: string }>;
let jobs: Promise<void>[];
let sync: ProfileSync;

beforeAll(() => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  owners = new Map();
  served = new Map();
  relation = new Map();
  fetches = [];
  missing = [];
  jobs = [];
  sync = new ProfileSync({
    selfUserId: () => SELF,
    acts: () => true,
    readRelationsOf: relationsBy(id => relation.get(id) ?? "account"),
    doorProfiles: {
      read: async () => {
        throw new Error("no contact here");
      },
    },
    rpc: {
      invoke: (async (
        _op: string,
        payload: { user_ids: string[]; have: Record<string, number> },
      ) => {
        for (const id of payload.user_ids) {
          fetches.push({ id, have: payload.have[id], nameThen: nameOf(id) });
        }
        return {
          profiles: payload.user_ids.map(id => {
            const p = served.get(id);
            if (!p || p === "no_access") return { user_id: id, status: "no_access" };
            if (payload.have[id] === p.version) return { user_id: id, status: "up_to_date" };
            return {
              user_id: id,
              status: "ok",
              epoch: p.epoch,
              version: p.version,
              full_blob: p.full_blob,
              card_blob: p.card_blob,
            };
          }),
        };
      }) as never,
    },
    db: f.db,
    keys,
    signerKey: async (userId, deviceId) => {
      const o = owners.get(userId);
      return o && o.deviceId === deviceId ? o.device.publicKey : null;
    },
    carriedFields: async () => [],
    queueKeyring: async () => undefined,
    onKeyMissing: e => missing.push(e),
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
  });
});
afterEach(async () => {
  await f.close();
});

function nameOf(id: string): string | null {
  return (
    (
      f.raw.prepare(`SELECT display_name FROM users WHERE user_id = ?`).get(id) as
        { display_name: string | null } | undefined
    )?.display_name ?? null
  );
}

/** An account this device is related to, with a stub row and a published profile at `epoch`. */
function owner(id: string, epoch = 1): Owner {
  const o = makeOwner(id);
  owners.set(id, o);
  served.set(id, publishAs(o, contentOf({ username: id, displayName: `Name ${id}` }), epoch, 1));
  f.raw
    .prepare(
      `INSERT OR IGNORE INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', 'profile-grant-missing', 't', 't')`,
    )
    .run(id);
  return o;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.all(jobs.splice(0));
}

async function read(ids: string[], reason: "member-row" | "profile-screen" = "member-row") {
  sync.start();
  sync.request(ids, reason);
  await settle();
}

async function storeKey(id: string, tier: 1 | 2, epoch: number, key: Uint8Array) {
  await f.db.runInTransaction(tx =>
    keys.storeInbound({ ownerUserId: id, tier, epoch, key }, "t", tx),
  );
}

async function grantLands(id: string, tier: 1 | 2 = PROFILE_TIER_CARD, epoch = 1) {
  const o = owners.get(id)!;
  await storeKey(
    id,
    tier,
    epoch,
    tier === PROFILE_TIER_CARD ? cardKeyOf(o, epoch) : fullKeyOf(o, epoch),
  );
  sync.request([id], "grant-stored");
  await settle();
}

/** What the row showed when the server was asked about `id` the last time. */
const lastAsked = (id: string) => fetches.filter(x => x.id === id).at(-1);

describe("bounded", () => {
  it(`keeps at most ${KEPT_BLOBS_MAX}, the oldest dropped first`, async () => {
    const ids = Array.from({ length: KEPT_BLOBS_MAX + 1 }, (_, i) => `o${i}`);
    for (const id of ids) owner(id);
    await read(ids);
    // The oldest was dropped: its grant waits for the server's answer, as before.
    await grantLands("o0");
    // MUTATION: no cap — the oldest is opened from memory too.
    expect(lastAsked("o0")?.nameThen).toBeNull();
    expect(nameOf("o0")).toBe("Name o0");
    // The newest was kept: its name is on the row before the server is asked again.
    await grantLands(`o${KEPT_BLOBS_MAX}`);
    expect(lastAsked(`o${KEPT_BLOBS_MAX}`)?.nameThen).toBe(`Name o${KEPT_BLOBS_MAX}`);
  });
});

describe("what is never kept", () => {
  it("this account's own blob", async () => {
    owner(SELF, 2);
    const ownRoot = (epoch: number) =>
      f.db.runInTransaction(tx =>
        keys.saveOwn(
          { userId: SELF, epoch, root: owners.get(SELF)!.root, version: 0, dirty: false },
          tx,
        ),
      );
    // This device holds the root of an older epoch: its own blob, of epoch 2, does not open.
    await ownRoot(1);
    await read([SELF]);
    // The current root arrives (a sibling's hand-over), and its read is asked for.
    await ownRoot(2);
    sync.request([SELF], "grant-stored");
    await settle();
    // MUTATION: the own blob kept — the own profile is laid from the read before the root came.
    expect(lastAsked(SELF)?.nameThen).toBeNull();
    expect(nameOf(SELF)).toBe(`Name ${SELF}`);
  });

  it("a blob outrun by a fresh answer", async () => {
    owner("o");
    await read(["o"]);
    // Read again: the server no longer serves this account to this device.
    served.set("o", "no_access");
    await read(["o"], "profile-screen");
    served.set("o", publishAs(owners.get("o")!, contentOf({ displayName: "Name o" }), 1, 1));
    await grantLands("o");
    // MUTATION: kept past the fresh answer — the name is laid from a blob no longer served.
    expect(lastAsked("o")?.nameThen).toBeNull();
  });

  it("a blob of an account no longer related", async () => {
    owner("o");
    await read(["o"]);
    relation.set("o", "none");
    await storeKey("o", PROFILE_TIER_CARD, 1, cardKeyOf(owners.get("o")!, 1));
    sync.request(["o"], "grant-stored");
    await settle();
    // Asked nowhere, opened from nothing.
    expect(nameOf("o")).toBeNull();
    relation.set("o", "account");
    sync.request(["o"], "grant-stored");
    await settle();
    // Related again: the read is a fresh one; nothing was kept for it.
    expect(lastAsked("o")?.nameThen).toBeNull();
    expect(nameOf("o")).toBe("Name o");
  });
});

describe("opened only by the grant it waited for, for the tier that failed", () => {
  it("a key stored without a grant arriving opens nothing early", async () => {
    owner("o");
    await read(["o"]);
    await storeKey("o", PROFILE_TIER_CARD, 1, cardKeyOf(owners.get("o")!, 1));
    // Read for another reason (a profile screen): the server answers.
    await read(["o"], "profile-screen");
    // MUTATION: opened on any read — the kept blob is opened without the grant that answers it.
    expect(lastAsked("o")?.nameThen).toBeNull();
    expect(nameOf("o")).toBe("Name o");
  });

  it("a key of the other tier leaves the kept blob to the read that follows", async () => {
    owner("o");
    await read(["o"]);
    // The kept blob is the card; the grant that comes is the full profile's.
    await grantLands("o", PROFILE_TIER_FULL);
    expect(lastAsked("o")?.nameThen).toBeNull();
    expect(nameOf("o")).toBe("Name o");
    // The kept card was never judged under a key it cannot be opened with: no second want.
    // MUTATION: tried anyway and judged like a fresh answer — the card is wanted for again.
    expect(missing.filter(m => m.ownerUserId === "o").map(m => m.reason)).toEqual([
      "grant-missing",
    ]);
  });
});

describe("a kept blob that still cannot be opened is judged quietly", () => {
  it("not kept again, and not wanted for twice", async () => {
    owner("o", 2);
    await read(["o"]);
    expect(missing.map(m => m.reason)).toEqual(["grant-missing"]);
    // A grant of an older epoch lands: the kept blob, of epoch 2, is still not readable with it.
    await grantLands("o", PROFILE_TIER_CARD, 1);
    // One want for the stale key, from the read that followed — not one more from the kept blob.
    // MUTATION: the kept blob judged like a fresh answer — a second key-stale want.
    expect(missing.map(m => m.reason)).toEqual(["grant-missing", "key-stale"]);
  });
});
