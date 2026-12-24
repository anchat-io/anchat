/**
 * A key that arrives while a profile pass is reading is read at once, not after the pass.
 *
 * An admin's phone came back from the background while a join request waited, and a pass was
 * reading its contacts through their doors (door sockets open at a paced rate, so such a pass
 * can take most of a minute). The requester's grant landed during it with no blob kept for it,
 * and the read the grant starts waited for the whole pass while the request showed "User". The
 * grant's read now goes between two reads of the pass in hand, under the same reader rule, and
 * the pass does not read that account a second time.
 *
 * The real service over real SQLite, the real key repository and the real row writer; the
 * transport, the door reads and the signer lookup are scripted.
 */
import { relationsBy } from "../helpers/profileFixture";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { DoorProfileReading } from "@/infrastructure/delivery/doorProfile";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  cardKeyOf,
  contentOf,
  deviceKeys,
  fakeSealer,
  makeOwner,
  publishAs,
} from "../helpers/profileFixture";

const rita = makeOwner("rita");
const published = publishAs(rita, contentOf({ username: "rita", displayName: "Rita R" }), 1, 1);
const CONTACTS = new Set(["carol", "dora"]);

let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let events: string[];
let ritaFetches: Array<Record<string, number>>;
let signer: Map<string, Uint8Array | null>;
let jobs: Promise<void>[];
let carolEntered: Promise<void>;
let enterCarol: () => void;
let releaseCarol: () => void;
/** Carol's door read holds until released (the pass mid-read); off, it answers at once. */
let holdCarol: boolean;
/** The next `profile.fetch` naming rita fails (a read ahead that fails). */
let failRitaOnce: boolean;

beforeAll(() => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  events = [];
  ritaFetches = [];
  signer = new Map([[rita.deviceId, rita.device.publicKey]]);
  jobs = [];
  carolEntered = new Promise(resolve => (enterCarol = resolve));
  holdCarol = true;
  failRitaOnce = false;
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

function makeSync(): ProfileSync {
  return new ProfileSync({
    selfUserId: () => "admin",
    acts: () => true,
    readRelationsOf: relationsBy(id => (CONTACTS.has(id) ? "delivery" : "account")),
    doorProfiles: {
      // Carol's door read holds until the test lets it go: the pass is mid-read.
      read: async (id): Promise<DoorProfileReading> => {
        events.push(`door:${id}`);
        if (id === "carol" && holdCarol) {
          enterCarol();
          await new Promise<void>(resolve => (releaseCarol = resolve));
        }
        return { kind: "no-door" };
      },
    },
    rpc: {
      invoke: (async (
        op: string,
        payload: { user_ids: string[]; have: Record<string, number> },
      ) => {
        if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
        for (const id of payload.user_ids) events.push(`fetch:${id}`);
        if (failRitaOnce && payload.user_ids.includes("rita")) {
          failRitaOnce = false;
          throw new Error("the read failed");
        }
        if (payload.user_ids.includes("rita")) ritaFetches.push(payload.have);
        return {
          profiles: payload.user_ids.map(id =>
            id !== "rita"
              ? { user_id: id, status: "up_to_date" }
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
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
}

/** The requester's grant is stored and the read it starts is asked for (`grant-stored`). */
async function grantLands(sync: ProfileSync): Promise<void> {
  await f.db.runInTransaction(tx =>
    keys.storeInbound(
      { ownerUserId: "rita", tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(rita, 1) },
      "t",
      tx,
    ),
  );
  sync.request(["rita"], "grant-stored");
}

/** Started and settled (its own boot pass), then a pass over the contacts and `extra` begins. */
async function passMidRead(sync: ProfileSync, extra: string[] = []): Promise<void> {
  sync.start();
  await settle();
  events = [];
  sync.request(["carol", "dora", ...extra], "profile-screen");
  await carolEntered;
}

describe("a grant that lands while a pass is reading", () => {
  it("is read before the pass goes on to its next read, and the name is on the row", async () => {
    const sync = makeSync();
    await passMidRead(sync);
    await grantLands(sync);
    releaseCarol();
    await settle();
    // MUTATION: not read ahead — `door:dora` comes before `fetch:rita`.
    expect(events).toEqual(["door:carol", "fetch:rita", "door:dora"]);
    expect(nameOf("rita")).toBe("Rita R");
    // Read in full: the key that came may open more than the version held says.
    expect(ritaFetches).toEqual([{}]);
  });

  it("the pass it was read ahead of does not read that account again", async () => {
    const sync = makeSync();
    // Rita is in the pass in hand too (a member row drawn), on the account plane, after the doors.
    await passMidRead(sync, ["rita"]);
    await grantLands(sync);
    releaseCarol();
    await settle();
    // MUTATION: the pass's own ids not filtered — rita is asked a second time.
    expect(events.filter(e => e === "fetch:rita")).toHaveLength(1);
    expect(nameOf("rita")).toBe("Rita R");
  });

  it("the reader rule still judges what is read ahead: an unknown signer opens nothing", async () => {
    const sync = makeSync();
    await passMidRead(sync);
    signer = new Map([[rita.deviceId, deviceKeys(42).publicKey]]);
    await grantLands(sync);
    releaseCarol();
    await settle();
    expect(events).toEqual(["door:carol", "fetch:rita", "door:dora"]);
    // MUTATION: laid without the rule — the name appears from a blob that fails it.
    expect(nameOf("rita")).toBeNull();
  });

  it("a read ahead that fails is said, and the pass it went ahead of goes on", async () => {
    const sync = makeSync();
    await passMidRead(sync);
    failRitaOnce = true;
    await grantLands(sync);
    releaseCarol();
    await settle();
    // MUTATION: thrown — the pass ends at the failed read and dora is never read.
    expect(events).toEqual(["door:carol", "fetch:rita", "door:dora"]);
    expect(nameOf("rita")).toBeNull();
  });
});

describe("this account's own profile, forced with its contacts", () => {
  it("is read first and alone, before any contact's door", async () => {
    // A new phone: the root's arrival forces the own profile, the keyring it opens forces
    // every contact.
    holdCarol = false;
    const sync = makeSync();
    sync.request(["carol", "dora"], "want-answered");
    sync.request(["admin"], "want-answered");
    sync.start();
    await settle();
    // MUTATION: the own account left in the batch — `fetch:admin` after both door reads.
    expect(events[0]).toBe("fetch:admin");
    expect(events).toEqual(expect.arrayContaining(["door:carol", "door:dora"]));
    expect(events.filter(e => e === "fetch:admin")).toHaveLength(1);
  });
});

describe("a grant collected in the same pass as other reads", () => {
  it("is read before that pass's door reads", async () => {
    // The admin's phone comes back: the grant and the contacts are all asked before the pass.
    holdCarol = false;
    const sync = makeSync();
    await f.db.runInTransaction(tx =>
      keys.storeInbound(
        { ownerUserId: "rita", tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(rita, 1) },
        "t",
        tx,
      ),
    );
    sync.request(["carol", "dora"], "profile-screen");
    sync.request(["rita"], "grant-stored");
    sync.start();
    await settle();
    // MUTATION: collected with the rest — rita is fetched after both door reads.
    expect(events.indexOf("fetch:rita")).toBe(0);
    expect(events).toEqual(expect.arrayContaining(["door:carol", "door:dora"]));
    expect(events.filter(e => e === "fetch:rita")).toHaveLength(1);
    expect(nameOf("rita")).toBe("Rita R");
  });
});
