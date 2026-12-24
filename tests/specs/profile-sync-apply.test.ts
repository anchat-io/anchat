/**
 * `ProfileSync` reads a related
 * account's encrypted profile into the local `users` row — the real service over
 * REAL SQLite, the real key repository and the real writer (`profileRows.ts`);
 * only the transport and the roster lookup are scripted.
 *
 * RULE FOR THIS FILE: every failure of the reader rule is held to the same
 * three facts — the row's profile columns are UNTOUCHED, the state is its OWN
 * name, and nothing of the blob's content reaches the log.
 */
import { relationsBy } from "../helpers/profileFixture";
import type { ProfileField } from "@/core/use-cases/profile/profileContent";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_WANTED } from "@/data/repositories/userStub";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { ProfileSync, type ProfileSyncDeps } from "@/infrastructure/profile/ProfileSync";
import { applyPeerProfile } from "@/infrastructure/profile/profileRows";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  cardKeyOf,
  contentOf,
  fakeSealer,
  fullKeyOf,
  makeOwner,
  publishAs,
  deviceKeys,
} from "../helpers/profileFixture";

const owner = makeOwner("marta");
const OTHER_DEVICE = deviceKeys(99);

let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let served: Record<string, Record<string, unknown>>;
let fetches: Array<{ user_ids: string[]; have: Record<string, number> }>;
let missing: Array<Record<string, unknown>>;
let signer: Map<string, Uint8Array | null>;
let carried: ProfileField[];
let jobs: Promise<void>[];
const logged: string[] = [];

beforeAll(() => {
  // Everything the code says goes through the logger; a profile FIELD must never be in it.
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(" "));
    });
  }
});

beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  served = {};
  fetches = [];
  missing = [];
  signer = new Map([[owner.deviceId, owner.device.publicKey]]);
  carried = [];
  jobs = [];
  logged.length = 0;
});
afterEach(async () => {
  await f.close();
});

function makeSync(over: Partial<ProfileSyncDeps> = {}): ProfileSync {
  return new ProfileSync({
    selfUserId: () => null,
    acts: () => true,
    // Nobody here is a contact: every profile is the account plane's.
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
        fetches.push({ user_ids: payload.user_ids, have: payload.have });
        return {
          profiles: payload.user_ids.map(id => ({
            user_id: id,
            ...(served[id] ?? { status: "no_access" }),
          })),
        };
      }) as never,
    },
    db: f.db,
    keys,
    signerKey: async (_userId, deviceId) => signer.get(deviceId) ?? null,
    carriedFields: async () => carried.map(field => ({ field, setAt: Date.now() })),
    queueKeyring: async () => undefined,
    onKeyMissing: e => missing.push(e as never),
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

const row = (id: string) =>
  f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(id) as
    Record<string, unknown> | undefined;

const stub = (id: string, state = "profile-grant-missing") =>
  f.raw
    .prepare(
      `INSERT INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', ?, 't', 't')`,
    )
    .run(id, state);

const grant = (tier: 1 | 2, epoch: number, key: Uint8Array) =>
  f.db.runInTransaction(tx =>
    keys.storeInbound({ ownerUserId: owner.userId, tier, epoch, key }, "t", tx),
  );

const serve = (p: { epoch: number; version: number; full_blob: string; card_blob: string }) => {
  served[owner.userId] = { status: "ok", ...p };
};

/** Ask for one account and let the pass finish. */
async function ask(sync: ProfileSync, id = owner.userId) {
  // Starting is the sweep: it asks the database which rows are bare (a stub), as
  // a participant row's PROFILE_WANTED does.
  sync.start();
  sync.request([id], "profile-screen");
  await settle();
}

const PROFILE_COLUMNS = [
  "username",
  "display_name",
  "bio",
  "profile_picture_url",
  "avatar_encryption_key",
  "ghost_trail_enabled",
  "screenshot_block_enabled",
  "profile_epoch",
  "profile_version",
  "profile_tier",
  "profile_digest",
];
const profileOf = (id: string) => {
  const r = row(id) ?? {};
  return Object.fromEntries(PROFILE_COLUMNS.map(c => [c, r[c] ?? null]));
};

describe("a profile is written once it has passed the whole reader rule", () => {
  it("applies the full blob to a stub row: columns, version, tier, digest, state cleared, one users_changed", async () => {
    stub(owner.userId);
    await grant(PROFILE_TIER_FULL, 2, fullKeyOf(owner, 2));
    const p = publishAs(owner, contentOf(), 2, 5);
    serve(p);
    const emitted: unknown[] = [];
    f.emitter.on("users_changed", (x?: unknown) => emitted.push(x));

    await ask(makeSync());

    expect(row(owner.userId)).toMatchObject({
      username: "Marta",
      display_name: "Marta K",
      bio: "writes",
      screenshot_block_enabled: 1,
      ghost_trail_enabled: 0,
      profile_epoch: 2,
      profile_version: 5,
      profile_tier: PROFILE_TIER_FULL,
      profile_digest: p.digest,
      profile_state: null,
    });
    expect(emitted.length).toBeGreaterThan(0);
  });

  it("a card holder gets the card: no bio, no screenshot flag, tier 2", async () => {
    stub(owner.userId);
    await grant(PROFILE_TIER_CARD, 1, cardKeyOf(owner, 1));
    serve(publishAs(owner, contentOf({ ghostTrail: true }), 1, 1));

    await ask(makeSync());

    expect(row(owner.userId)).toMatchObject({
      display_name: "Marta K",
      bio: null,
      screenshot_block_enabled: 0,
      ghost_trail_enabled: 1,
      profile_tier: PROFILE_TIER_CARD,
    });
  });

  it("never logs a profile field", async () => {
    stub(owner.userId);
    await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
    serve(
      publishAs(owner, contentOf({ displayName: "Zorro Quillfeather", bio: "secret bio" }), 1, 1),
    );
    await ask(makeSync());
    expect(logged.join("\n")).not.toMatch(/Zorro|Quillfeather|secret bio|Marta/);
  });
});

describe("a batch's relations", () => {
  it("are read in one call for the whole batch", async () => {
    stub(owner.userId);
    await grant(PROFILE_TIER_FULL, 2, fullKeyOf(owner, 2));
    serve(publishAs(owner, contentOf(), 2, 5));
    const batches: string[][] = [];
    await ask(
      makeSync({
        readRelationsOf: async ids => {
          batches.push([...ids]);
          return new Map(ids.map(id => [id, "account" as const]));
        },
      }),
    );
    expect(batches).toEqual([[owner.userId]]);
    expect(row(owner.userId)).toMatchObject({ username: "Marta", profile_version: 5 });
  });
});

describe("each way a blob is refused is its own named state and leaves the row untouched", () => {
  const untouched = async (
    why: () => void | Promise<void>,
    state: string,
    expectMissing = false,
  ) => {
    stub(owner.userId);
    await why();
    const before = profileOf(owner.userId);
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
    expect(row(owner.userId)?.profile_state).toBe(state);
    if (!expectMissing) expect(missing).toEqual([]);
  };

  it("profile-grant-missing: authentic, no key — and the distribution layer is told", async () => {
    await untouched(
      () => serve(publishAs(owner, contentOf(), 1, 1)),
      "profile-grant-missing",
      true,
    );
    expect(missing).toEqual([
      { ownerUserId: owner.userId, tier: PROFILE_TIER_CARD, heldEpoch: 0, reason: "grant-missing" },
    ]);
  });

  it("profile-key-stale: a higher epoch than the key held", async () => {
    await untouched(
      async () => {
        await grant(PROFILE_TIER_FULL, 2, fullKeyOf(owner, 2));
        serve(publishAs(owner, contentOf(), 3, 4));
      },
      "profile-key-stale",
      true,
    );
    expect(missing).toEqual([
      { ownerUserId: owner.userId, tier: PROFILE_TIER_FULL, heldEpoch: 2, reason: "key-stale" },
    ]);
  });

  it("profile-signer-unknown: the signing device is not in the verified roster", async () => {
    await untouched(async () => {
      signer.set(owner.deviceId, null);
      await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
      serve(publishAs(owner, contentOf(), 1, 1));
    }, "profile-signer-unknown");
  });

  it("profile-signature-invalid: a key holder signs with a key that is not the device's", async () => {
    await untouched(async () => {
      await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
      serve(publishAs({ ...owner, device: OTHER_DEVICE }, contentOf(), 1, 1));
    }, "profile-signature-invalid");
  });

  it("profile-decrypt-failed: the right epoch, a key that does not open the box — not 'stale'", async () => {
    await untouched(async () => {
      await grant(PROFILE_TIER_FULL, 1, new Uint8Array(32).fill(0xee));
      serve(publishAs(owner, contentOf(), 1, 1));
    }, "profile-decrypt-failed");
  });

  it("profile-malformed: an unknown format byte", async () => {
    await untouched(async () => {
      await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
      const p = publishAs(owner, contentOf(), 1, 1);
      const bytes = Buffer.from(p.full_blob, "base64");
      bytes[0] = 9;
      serve({ ...p, full_blob: bytes.toString("base64") });
    }, "profile-malformed");
  });

  it("profile-unsupported-suite: a suite this build does not know is its own state, not a decrypt failure", async () => {
    await untouched(async () => {
      await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
      const p = publishAs(owner, contentOf(), 1, 1);
      const bytes = Buffer.from(p.full_blob, "base64");
      bytes[1] = 9;
      serve({ ...p, full_blob: bytes.toString("base64") });
    }, "profile-unsupported-suite");
  });

  it("a session suite on a profile blob is refused as malformed, never retried as unknown", async () => {
    // MUTATION: SuiteScopeError left to the generic path — the blob would be
    // logged as an open failure and asked again on the same bytes.
    await untouched(async () => {
      await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
      const p = publishAs(owner, contentOf(), 1, 1);
      const bytes = Buffer.from(p.full_blob, "base64");
      bytes[1] = 2;
      serve({ ...p, full_blob: bytes.toString("base64") });
    }, "profile-malformed");
  });

  it("served for another user: the signature binds the user id", async () => {
    stub("bob");
    await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
    // Bob's id is served Marta's genuine blob.
    served.bob = { status: "ok", ...publishAs(owner, contentOf(), 1, 1) };
    const sync = makeSync();
    await ask(sync, "bob");
    expect(profileOf("bob").profile_version).toBeNull();
    // Authenticity is judged before the key: Marta's signature is over "marta", not "bob".
    expect(row("bob")?.profile_state).toBe("profile-signature-invalid");
  });

  it("profile-not-published and no_shared_conversation are states of a bare row; up_to_date changes nothing", async () => {
    stub(owner.userId);
    served[owner.userId] = { status: "not_published" };
    await ask(makeSync());
    expect(row(owner.userId)?.profile_state).toBe("profile-not-published");

    served[owner.userId] = { status: "no_access" };
    await ask(makeSync());
    expect(row(owner.userId)?.profile_state).toBe("no_shared_conversation");

    const before = profileOf(owner.userId);
    served[owner.userId] = { status: "up_to_date" };
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
  });
});

describe("a row that holds a profile keeps drawing it", () => {
  async function holdV5() {
    stub(owner.userId);
    await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
    serve(publishAs(owner, contentOf({ displayName: "Version five" }), 1, 5));
    await ask(makeSync());
    expect(row(owner.userId)?.profile_version).toBe(5);
  }

  it("a rollback (a lower version) is refused: row unchanged, NOT marked broken", async () => {
    await holdV5();
    const before = profileOf(owner.userId);
    serve(publishAs(owner, contentOf({ displayName: "Version four" }), 1, 4));
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
    expect(row(owner.userId)?.profile_state).toBeNull();
  });

  it("two different blobs at one version are refused (step 4)", async () => {
    await holdV5();
    const before = profileOf(owner.userId);
    serve(publishAs(owner, contentOf({ displayName: "Same version, other bytes" }), 1, 5));
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
  });

  it("a stale key for a newer epoch leaves the cached profile, unmarked, and asks for the key", async () => {
    await holdV5();
    const before = profileOf(owner.userId);
    serve(publishAs(owner, contentOf({ displayName: "After rotation" }), 2, 6));
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
    expect(row(owner.userId)?.profile_state).toBeNull();
    expect(missing[0]).toMatchObject({ reason: "key-stale", heldEpoch: 1 });
  });

  it("a newer version lands whole: a cleared bio and a turned-off flag included", async () => {
    await holdV5();
    serve(publishAs(owner, contentOf({ bio: "", screenshotBlock: false, ghostTrail: true }), 1, 6));
    await ask(makeSync());
    expect(row(owner.userId)).toMatchObject({
      bio: null,
      screenshot_block_enabled: 0,
      ghost_trail_enabled: 1,
      profile_version: 6,
    });
  });

  it("a card never overwrites a full row (tier ordering), even at a higher version", async () => {
    await holdV5();
    // The device lost the full key (a block) and holds the card key only.
    f.raw.prepare(`DELETE FROM profile_keys_in WHERE tier = 1`).run();
    await grant(PROFILE_TIER_CARD, 1, cardKeyOf(owner, 1));
    const before = profileOf(owner.userId);
    serve(publishAs(owner, contentOf({ displayName: "A card, version 6", bio: "" }), 1, 6));
    await ask(makeSync());
    expect(profileOf(owner.userId)).toEqual(before);
    expect(row(owner.userId)).toMatchObject({ bio: "writes", profile_tier: PROFILE_TIER_FULL });
  });

  it("the writer itself refuses to lower a version and to blank a full row with a card", async () => {
    await holdV5();
    const plaintext = (version: number, bio: string) => ({
      suite: 1,
      userId: owner.userId,
      epoch: 1,
      version,
      username: "Marta",
      displayName: "Direct",
      bio,
      avatar: { kind: 0 as const },
      ghostTrail: false,
      screenshotBlock: false,
    });
    const run = (tier: 1 | 2, version: number, bio: string) =>
      f.db.runInTransaction(tx =>
        applyPeerProfile(tx, owner.userId, {
          tier,
          digestHex: "x",
          pairDigestHex: "pair",
          plaintext: plaintext(version, bio),
        }),
      );
    expect(await run(1, 4, "old")).toEqual({ kind: "kept-newer" });
    expect(await run(2, 9, "")).toEqual({ kind: "kept-full" });
    expect(await run(1, 6, "new")).toEqual({ kind: "applied", advanced: true });
    expect(row(owner.userId)?.bio).toBe("new");
  });

  it("a vanished (purged) account is not brought back by a profile", async () => {
    stub(owner.userId);
    f.raw
      .prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 't')`)
      .run(owner.userId);
    await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
    serve(publishAs(owner, contentOf(), 1, 1));
    await ask(makeSync());
    expect(row(owner.userId)?.profile_version).toBeNull();
  });
});

describe("what is asked, and when", () => {
  it("sends a version hint only for a full row; a card row with a full key now held, and a grant-stored request, ask for the blobs", async () => {
    stub("full-row");
    stub("card-row");
    stub("granted-row");
    f.raw
      .prepare(
        `UPDATE users SET profile_version = 5, profile_tier = 1, profile_digest = 'd' WHERE user_id = 'full-row'`,
      )
      .run();
    f.raw
      .prepare(
        `UPDATE users SET profile_version = 5, profile_tier = 2, profile_digest = 'd' WHERE user_id = 'card-row'`,
      )
      .run();
    f.raw
      .prepare(
        `UPDATE users SET profile_version = 5, profile_tier = 1, profile_digest = 'd' WHERE user_id = 'granted-row'`,
      )
      .run();
    // A full key arrived for card-row.
    await f.db.runInTransaction(tx =>
      keys.storeInbound(
        { ownerUserId: "card-row", tier: PROFILE_TIER_FULL, epoch: 1, key: new Uint8Array(32) },
        "t",
        tx,
      ),
    );
    const sync = makeSync();
    sync.start();
    sync.request(["full-row", "card-row"], "member-row");
    sync.request(["granted-row"], "grant-stored");
    await settle();
    const have = Object.assign({}, ...fetches.map(x => x.have));
    expect(have).toEqual({ "full-row": 5 });
  });

  it("a join requester this account now administers is read without a version hint", async () => {
    stub("requester");
    f.raw
      .prepare(
        `UPDATE users SET profile_version = 5, profile_tier = 1, profile_digest = 'd' WHERE user_id = 'requester'`,
      )
      .run();
    const sync = makeSync();
    sync.start();
    sync.request(["requester"], "request-administered");
    await settle();
    // MUTATION: `request-administered` not forced — the hint answers `up_to_date`, no blob is
    // opened, no `grant-missing` is seen and no want goes: the new admin keeps "User ?".
    const asked = fetches.filter(x => x.user_ids.includes("requester"));
    expect(asked.length).toBeGreaterThan(0);
    for (const x of asked) expect(x.have).not.toHaveProperty("requester");
  });

  it("at start, and once a day, a DM peer's held profile is looked at again; a group-only member's waits for that group to open", async () => {
    const hold = (id: string) => {
      stub(id);
      f.raw
        .prepare(
          `UPDATE users SET profile_version = 3, profile_tier = 1, profile_digest = 'd', profile_state = NULL WHERE user_id = ?`,
        )
        .run(id);
    };
    const member = (conv: string, type: string, user: string) => {
      f.raw
        .prepare(
          `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES (?, ?, 'x', 't', 't')`,
        )
        .run(conv, type);
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
           VALUES (?, ?, ?, 't')`,
        )
        .run(`${conv}:${user}`, conv, user);
    };
    hold("dm-peer");
    hold("group-only");
    member("dm1", "DIRECT", "dm-peer");
    member("g1", "GROUP", "group-only");

    served["dm-peer"] = { status: "up_to_date" };
    let nowMs = 1_000_000;
    const sync = makeSync({ now: () => nowMs });
    sync.start();
    await settle();
    expect(fetches.flatMap(x => x.user_ids)).toEqual(["dm-peer"]);
    expect(fetches[0].have).toEqual({ "dm-peer": 3 });

    // Looked at: not again within the day, again after it.
    fetches.length = 0;
    sync.requestStale();
    await settle();
    expect(fetches).toEqual([]);
    nowMs += 25 * 60 * 60 * 1000;
    served["dm-peer"] = { status: "up_to_date" };
    sync.requestStale();
    await settle();
    expect(fetches.flatMap(x => x.user_ids)).toEqual(["dm-peer"]);
  });

  it("batches 50 ids a call", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `u${i}`);
    const sync = makeSync();
    sync.start();
    sync.request(ids, "member-row");
    await settle();
    expect(fetches.map(x => x.user_ids.length).sort((a, b) => b - a)).toEqual([50, 50, 20]);
  });

  it("does nothing while the device does not act for its account, and runs when it does", async () => {
    stub(owner.userId);
    let acts = false;
    const sync = makeSync({ acts: () => acts });
    sync.start();
    sync.request([owner.userId], "member-row");
    await settle();
    expect(fetches).toEqual([]);
    acts = true;
    sync.requestBare();
    await settle();
    expect(fetches.length).toBe(1);
  });

  it("an edit of this account still in the outbox keeps its fields; every other field of the own blob is laid", async () => {
    stub(owner.userId);
    f.raw
      .prepare(
        `UPDATE users SET display_name = 'typed, not yet published', bio = NULL WHERE user_id = ?`,
      )
      .run(owner.userId);
    await f.db.runInTransaction(tx =>
      keys.saveOwn(
        { userId: owner.userId, epoch: 1, root: owner.root, version: 0, dirty: false },
        tx,
      ),
    );
    serve(
      publishAs(owner, contentOf({ displayName: "a sibling's", bio: "from the server" }), 1, 3),
    );
    carried = ["display_name"];
    const sync = makeSync({ selfUserId: () => owner.userId });
    await ask(sync);
    // MUTATION: deferred wholesale (the earlier code) — the bio stays blank on a
    // recovered phone until its publish lands.
    expect(row(owner.userId)?.display_name).toBe("typed, not yet published");
    expect(row(owner.userId)?.bio).toBe("from the server");
    // The version is the publish's to name: not taken from the server's blob.
    expect(row(owner.userId)?.profile_version).toBeNull();
    // The restore cover's fact: the own profile is applied.
    expect(
      (
        f.raw
          .prepare(`SELECT profile_ms FROM account_restore WHERE user_id = ?`)
          .get(owner.userId) as { profile_ms: number | null } | undefined
      )?.profile_ms,
    ).not.toBeNull();
    // The publish was refused (or settled): the blob is read again, and the field it held back
    // is laid as any other.
    carried = [];
    sync.ownPublishSettled();
    await settle();
    expect(row(owner.userId)?.display_name).toBe("a sibling's");
    expect(row(owner.userId)?.profile_version).toBe(3);
  });
});

describe("seen on a phone: the own root's restore never waits for the own blob to open", () => {
  it("this account's own blob refused while no root is held asks for the root (own-refused)", async () => {
    stub(owner.userId);
    serve(publishAs(owner, contentOf(), 1, 3));
    // The signer cannot be vouched for (a removed signer's blob the reader refuses by name).
    signer = new Map([[owner.deviceId, null]]);
    await ask(makeSync({ selfUserId: () => owner.userId }));
    // MUTATION: the refusal ends the pass — the escrow never runs and a recovery's profile is
    // never restored (`keyring_pull_skipped no-root`, then nothing).
    expect(missing).toContainEqual({
      ownerUserId: owner.userId,
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "own-refused",
    });
    expect(row(owner.userId)?.profile_state).toBe("profile-signer-unknown");
  });

  it("a resolver that throws the reader's verdict asks for the root too", async () => {
    stub(owner.userId);
    serve(publishAs(owner, contentOf(), 1, 3));
    const { ProfileRefusal } = await import("@/data/crypto/v2/profileBlob");
    await ask(
      makeSync({
        selfUserId: () => owner.userId,
        signerKey: async () => {
          throw new ProfileRefusal("profile-not-the-committed-blob", owner.deviceId);
        },
      }),
    );
    expect(missing.map(m => m.reason)).toEqual(["own-refused"]);
  });

  it("with the root held, a refused own blob is only a refusal; another account's refusal never asks", async () => {
    stub(owner.userId);
    await f.db.runInTransaction(tx =>
      keys.saveOwn(
        { userId: owner.userId, epoch: 1, root: owner.root, version: 0, dirty: false },
        tx,
      ),
    );
    serve(publishAs(owner, contentOf(), 1, 3));
    signer = new Map([[owner.deviceId, null]]);
    await ask(makeSync({ selfUserId: () => owner.userId }));
    expect(missing).toEqual([]);
    // A peer's refused blob: nothing of this account's root.
    await ask(makeSync({ selfUserId: () => "someone-else" }));
    expect(missing).toEqual([]);
  });

  it("an applied profile records the digest of the PAIR beside the blob's own", async () => {
    stub(owner.userId);
    await grant(PROFILE_TIER_CARD, 1, cardKeyOf(owner, 1));
    const p = publishAs(owner, contentOf(), 1, 2);
    serve(p);
    await ask(makeSync());
    // The card was opened; the pair is what a removal this device signs offline commits to.
    expect(row(owner.userId)).toMatchObject({
      profile_tier: PROFILE_TIER_CARD,
      profile_pair_digest: p.pairDigest,
    });
  });
});

describe("a related account with no users row learns its profile", () => {
  // A public group: the server hosts it (`crypto_model = 'archive'`), so its members are related
  // and the bare sweep asks for them (`relatedUserSql`).
  beforeEach(() => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
         VALUES ('c1', 'GROUP', 'x', 't', 't', 'archive')`,
      )
      .run();
  });

  const participant = (userId: string) => ({
    participant_id: `c1:${userId}`,
    conversation_id: "c1",
    user_id: userId,
    role: "MEMBER" as const,
    acceptance_status: "ACCEPTED" as const,
    joined_at: "2026-11-01T00:00:00.000Z",
    left_at: null,
    invited_by: null,
    requested_by: null,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    join_seq: null,
    ghost_trail_exempt: null,
    server_seq: 3,
  });

  it("a participant row makes a stub, announces PROFILE_WANTED after the commit, and the sweep fills it", async () => {
    expect(row(owner.userId)).toBeUndefined();
    let wanted = 0;
    f.emitter.on(PROFILE_WANTED, () => (wanted += 1));
    const participants = new ConversationParticipantRepository(f.db as never);

    await f.db.runInTransaction(tx =>
      participants.upsertFromSync(participant(owner.userId) as never, tx),
    );
    // The stub: the id, its lifecycle and the NAMED reason it has no name.
    expect(row(owner.userId)).toMatchObject({
      username: null,
      display_name: null,
      profile_version: null,
      profile_state: "profile-grant-missing",
    });
    await new Promise(r => setImmediate(r));
    expect(wanted).toBeGreaterThan(0);

    // The key arrives (a grant), the sweep asks the server, the profile lands.
    await grant(PROFILE_TIER_FULL, 1, fullKeyOf(owner, 1));
    serve(publishAs(owner, contentOf(), 1, 1));
    const sync = makeSync();
    sync.start();
    await settle();
    expect(fetches[0].user_ids).toContain(owner.userId);
    expect(row(owner.userId)).toMatchObject({
      username: "Marta",
      display_name: "Marta K",
      profile_state: null,
    });
  });

  it("a second participant row does not make a second stub, and does not blank a profile already held", async () => {
    const participants = new ConversationParticipantRepository(f.db as never);
    stub(owner.userId, "profile-grant-missing");
    f.raw
      .prepare(
        `UPDATE users SET display_name = 'held', profile_version = 2, profile_state = NULL WHERE user_id = ?`,
      )
      .run(owner.userId);
    await f.db.runInTransaction(tx =>
      participants.upsertFromSync(participant(owner.userId) as never, tx),
    );
    expect(row(owner.userId)).toMatchObject({
      display_name: "held",
      profile_version: 2,
      profile_state: null,
    });
  });

  it("a purged account's participant row makes no stub", async () => {
    f.raw
      .prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 't')`)
      .run(owner.userId);
    const participants = new ConversationParticipantRepository(f.db as never);
    await f.db.runInTransaction(tx =>
      participants.upsertFromSync(participant(owner.userId) as never, tx),
    );
    expect(row(owner.userId)).toBeUndefined();
  });

  const message = (sender: string) => ({
    message_id: "m1",
    conversation_id: "c1",
    sender_id: sender,
    encrypted_content: "archived-payload",
    content_type: "TEXT",
    encryption_version: 2,
    sent_at: "2026-12-02T09:00:00.000Z",
    version_id: null,
    server_seq: 1,
    created_seq: 1,
    server_timestamp: 1_764_666_000_000,
    is_forwarded: false,
    is_edited: false,
  });

  it("a sender with no participant row (a former member) gets a stub and is never fetched", async () => {
    let wanted = 0;
    f.emitter.on(PROFILE_WANTED, () => (wanted += 1));
    await f.db.runInTransaction(tx =>
      new MessageRepository(f.db as never).upsertFromSync(message(owner.userId) as never, tx),
    );
    await new Promise(r => setImmediate(r));
    expect(row(owner.userId)?.profile_state).toBe("profile-grant-missing");
    // MUTATION: PROFILE_WANTED emitted for the sender — a sweep woken for nobody related.
    expect(wanted).toBe(0);
    serve(publishAs(owner, contentOf(), 1, 1));
    const sync = makeSync();
    sync.start();
    await settle();
    // MUTATION: the bare sweep's relation filter dropped — the former member is fetched.
    expect(fetches.flatMap(x => x.user_ids)).not.toContain(owner.userId);
  });

  it("a message first, its sender's participant row after: the member is asked for then", async () => {
    await f.db.runInTransaction(tx =>
      new MessageRepository(f.db as never).upsertFromSync(message(owner.userId) as never, tx),
    );
    let wanted = 0;
    f.emitter.on(PROFILE_WANTED, () => (wanted += 1));
    await f.db.runInTransaction(tx =>
      new ConversationParticipantRepository(f.db as never).upsertFromSync(
        participant(owner.userId) as never,
        tx,
      ),
    );
    await new Promise(r => setImmediate(r));
    // MUTATION: `ensureParticipantUser` emits only for a new stub — the row the message made is
    // bare, and the member stays unasked until some later sweep.
    expect(wanted).toBeGreaterThan(0);
    serve(publishAs(owner, contentOf(), 1, 1));
    const sync = makeSync();
    sync.start();
    await settle();
    expect(fetches.flatMap(x => x.user_ids)).toContain(owner.userId);
  });

  it("a purged sender's message makes no stub", async () => {
    f.raw
      .prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 't')`)
      .run(owner.userId);
    await f.db.runInTransaction(tx =>
      new MessageRepository(f.db as never).upsertFromSync(message(owner.userId) as never, tx),
    );
    // MUTATION: the purge check skipped for the sender — a vanished account comes back as a stub.
    expect(row(owner.userId)).toBeUndefined();
  });
});
