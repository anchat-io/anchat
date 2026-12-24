/**
 * The blob that could not be opened is opened when its key comes.
 *
 * A group admin's device reads a join requester's profile, holds no key for it (`grant-missing`),
 * and asks for one. The requester's grant lands seconds later. It used to start a second
 * `profile.fetch` of the very blob that had just been served, and the requester stayed "User"
 * until that answer came. The served blob is kept, and the arriving key opens it first, under
 * the same reader rule; the read still follows, with the version now held, to converge.
 *
 * The real service over real SQLite, the real key repository and the real row writer; only the
 * transport and the signer lookup are scripted.
 */
import { relationsBy } from "../helpers/profileFixture";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { ProfileSync, type ProfileSyncDeps } from "@/infrastructure/profile/ProfileSync";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  cardKeyOf,
  contentOf,
  fakeSealer,
  makeOwner,
  publishAs,
  deviceKeys,
} from "../helpers/profileFixture";

const rita = makeOwner("rita");
const published = publishAs(rita, contentOf({ username: "rita", displayName: "Rita R" }), 1, 1);

let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let fetches: Array<{ user_ids: string[]; have: Record<string, number>; nameThen: unknown }>;
let missing: Array<{ ownerUserId: string; reason: string }>;
let signer: Map<string, Uint8Array | null>;
let jobs: Promise<void>[];

beforeAll(() => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  fetches = [];
  missing = [];
  signer = new Map([[rita.deviceId, rita.device.publicKey]]);
  jobs = [];
  f.raw
    .prepare(
      `INSERT INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
       VALUES ('rita', 1, 'OFFLINE', 'profile-grant-missing', 't', 't')`,
    )
    .run();
});
afterEach(async () => {
  await f.close();
});

const nameOf = (id: string) =>
  (
    f.raw.prepare(`SELECT display_name FROM users WHERE user_id = ?`).get(id) as
      { display_name: string | null } | undefined
  )?.display_name ?? null;

function makeSync(over: Partial<ProfileSyncDeps> = {}): ProfileSync {
  return new ProfileSync({
    selfUserId: () => "admin",
    acts: () => true,
    readRelationsOf: relationsBy(() => "account"),
    doorProfiles: {
      read: async () => {
        throw new Error("no contact here");
      },
    },
    rpc: {
      invoke: (async (
        op: string,
        payload: { user_ids: string[]; have: Record<string, number> },
      ) => {
        if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
        // What the row showed when the server was asked: the name must not wait for this answer.
        if (payload.user_ids.includes("rita")) {
          fetches.push({ ...payload, nameThen: nameOf("rita") });
        }
        return {
          profiles: payload.user_ids.map(id =>
            id !== "rita"
              ? { user_id: id, status: "no_access" }
              : payload.have[id] === published.version
                ? { user_id: id, status: "up_to_date" }
                : {
                    user_id: id,
                    status: "ok",
                    epoch: published.epoch,
                    version: published.version,
                    full_blob: published.full_blob,
                    card_blob: published.card_blob,
                  },
          ),
        };
      }) as never,
    },
    db: f.db,
    keys,
    signerKey: async (_userId, deviceId) => signer.get(deviceId) ?? null,
    carriedFields: async () => [],
    queueKeyring: async () => undefined,
    onKeyMissing: e => missing.push(e),
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
    ...over,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
}

/** The requester's grant lands: the card key is stored and the read it starts runs. */
async function grantLands(sync: ProfileSync) {
  await f.db.runInTransaction(tx =>
    keys.storeInbound(
      { ownerUserId: "rita", tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(rita, 1) },
      "t",
      tx,
    ),
  );
  sync.request(["rita"], "grant-stored");
  await settle();
}

async function firstRead(sync: ProfileSync) {
  sync.start();
  sync.request(["rita"], "member-row");
  await settle();
  expect(missing.filter(m => m.ownerUserId === "rita").map(m => m.reason)).toEqual([
    "grant-missing",
  ]);
  expect(nameOf("rita")).toBeNull();
}

describe("the key opens the blob already served", () => {
  it("the name is on the row before the server is asked again, and that read only converges", async () => {
    const sync = makeSync();
    await firstRead(sync);
    await grantLands(sync);
    expect(nameOf("rita")).toBe("Rita R");
    expect(fetches).toHaveLength(2);
    // MUTATION: the kept blob not opened — the second read finds the row still nameless.
    expect(fetches[1].nameThen).toBe("Rita R");
    // The second read names the version now held: the server answers `up_to_date`.
    // MUTATION: still forced — the whole pair is served again for nothing.
    expect(fetches[1].have).toEqual({ rita: published.version });
    // Nothing more was asked for: the blob opened.
    expect(missing.filter(m => m.ownerUserId === "rita")).toHaveLength(1);
  });

  it("the reader rule still judges the kept blob: a signer no longer known opens nothing", async () => {
    const sync = makeSync();
    await firstRead(sync);
    // Between the read and the key, the signer's key is no longer one this device holds for it.
    signer = new Map([[rita.deviceId, deviceKeys(42).publicKey]]);
    await grantLands(sync);
    // MUTATION: the kept blob laid without the rule — the name appears from a blob that fails it.
    expect(nameOf("rita")).toBeNull();
    // Not opened, so the read that follows is the full one.
    expect(fetches[1].have).toEqual({});
  });

  it("a fresh answer outruns the kept blob", async () => {
    const sync = makeSync();
    await firstRead(sync);
    // The account was read again (no key yet) before the grant: that answer is what is kept.
    sync.request(["rita"], "profile-screen");
    await settle();
    await grantLands(sync);
    expect(nameOf("rita")).toBe("Rita R");
    expect(fetches).toHaveLength(3);
  });

  it("nothing kept outlives the service's stop", async () => {
    const sync = makeSync();
    await firstRead(sync);
    sync.stop();
    // Stopped, nothing is kept: the next start reads afresh, and the key opens nothing early.
    sync.start();
    await grantLands(sync);
    expect(fetches[fetches.length - 1].nameThen).toBeNull();
    expect(nameOf("rita")).toBe("Rita R");
  });
});

describe("a key stored while the blob was being judged", () => {
  it("opens the blob at once and asks for nothing", async () => {
    // The grant lands while the signer is resolved (a roster read over the network), after
    // the keys were read for this blob and before it was judged.
    const sync = makeSync({
      signerKey: async (_userId, deviceId) => {
        await f.db.runInTransaction(tx =>
          keys.storeInbound(
            { ownerUserId: "rita", tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(rita, 1) },
            "t",
            tx,
          ),
        );
        return signer.get(deviceId) ?? null;
      },
    });
    sync.start();
    sync.request(["rita"], "member-row");
    await settle();
    expect(nameOf("rita")).toBe("Rita R");
    // MUTATION: the key not read again — the grant that already came is wanted a second time.
    expect(missing).toEqual([]);
  });
});
