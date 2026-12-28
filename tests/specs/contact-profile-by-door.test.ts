/**
 * A CONTACT's profile comes through the door they handed us
 * (`door.profile`), never from `profile.fetch`; a group co-member who is not a
 * contact is still read on the account plane; `relationOf` alone decides. A contact
 * whose door we do not hold open is NOTHING KNOWN — no state, no empty profile.
 *
 * The real ProfileSync over real SQLite with the real reader rule; the planes,
 * the door reads and `profile.fetch` are scripted. DoorProfiles is the real one
 * over a scripted door source and caller.
 */
import { relationsBy } from "../helpers/profileFixture";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { PROFILE_RETRY_AFTER_MS, ProfileSync } from "@/infrastructure/profile/ProfileSync";
import {
  DoorAnswerMalformedError,
  DoorProfiles,
  type DoorProfileReading,
} from "@/infrastructure/delivery/doorProfile";
import type { HeldDoor } from "@/infrastructure/delivery/doorKeeper";
import { RpcError } from "@/infrastructure/sync/types";
import { makeDoorSignerKey, ServedKeysCache } from "@/infrastructure/delivery/deliveryPorts";
import type { HeldDoor as ReadableDoor } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import type { SignerKeyResolver } from "@/infrastructure/profile/profileSigner";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { contentOf, fakeSealer, fullKeyOf, makeOwner, publishAs } from "../helpers/profileFixture";

const contact = makeOwner("carol", 7, 1);
const member = makeOwner("gus", 9, 2);
const SELF = "me";

let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let fetched: string[][];
let doorReads: string[];
let doorAnswer: Map<string, () => Promise<DoorProfileReading>>;
let jobs: Promise<void>[];
let syncs: ProfileSync[];

beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  fetched = [];
  doorReads = [];
  doorAnswer = new Map();
  jobs = [];
  syncs = [];
  CONTACTS = new RelatedContacts([contact.userId, "dora"]);
  // The co-members' public group, an archive conversation, in the database too.
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES ('pg', 'GROUP', 'ACTIVE', 'me', 't', 't', 'archive')`,
    )
    .run();
  for (const id of MEMBERS) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at)
         VALUES (?, 'pg', ?, 'MEMBER', 'ACCEPTED', 't', NULL)`,
      )
      .run(`pg:${id}`, id);
  }
});

afterEach(async () => {
  // A read left to its grant holds a timer for the look after it: stopped with
  // the stack, or it fires into a closed database after the run.
  for (const sync of syncs) sync.stop();
  await f.close();
});

/**
 * The contacts, kept in the scripted `readRelationOf` AND in the database's `contacts` table: the
 * bare sweep picks its ids with planeOf's `relatedUserSql` over the tables, the reads ask
 * `readRelationOf`, and production answers both from the same rows. A set held only in memory
 * left the sweep's query with no contact to find.
 */
class RelatedContacts extends Set<string> {
  override add(id: string): this {
    super.add(id);
    f.raw
      .prepare(
        `INSERT OR REPLACE INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES (?, ?, 1, 'active', 0)`,
      )
      .run(id, `dm-${id}`);
    return this;
  }

  override delete(id: string): boolean {
    f.raw.prepare(`DELETE FROM contacts WHERE peer_user_id = ?`).run(id);
    return super.delete(id);
  }
}

let CONTACTS: RelatedContacts;
/** Group co-members who are not contacts: the account plane. Anyone else is unrelated. */
const MEMBERS = new Set([member.userId]);

function makeSync(
  served: Record<string, Record<string, unknown>>,
  onKeyMissing?: (e: { ownerUserId: string }) => void,
  now?: () => number,
  peerVanished?: (input: {
    userId: string;
    proof: unknown;
  }) => Promise<"vanished" | "unverifiable">,
  signerKey?: SignerKeyResolver,
): ProfileSync {
  const sync = new ProfileSync({
    onKeyMissing,
    now,
    peerVanished,
    selfUserId: () => SELF,
    acts: () => true,
    readRelationsOf: relationsBy(id =>
      id === SELF || CONTACTS.has(id) ? "delivery" : MEMBERS.has(id) ? "account" : "none",
    ),
    doorProfiles: {
      read: async id => {
        doorReads.push(id);
        const answer = doorAnswer.get(id);
        if (!answer) throw new Error(`unscripted door read ${id}`);
        return answer();
      },
    },
    rpc: {
      invoke: (async (op: string, payload: { user_ids: string[] }) => {
        if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
        fetched.push(payload.user_ids);
        return {
          profiles: payload.user_ids.map(id => ({
            user_id: id,
            ...(served[id] ?? { status: "not_published" }),
          })),
        };
      }) as never,
    },
    db: f.db,
    keys,
    signerKey:
      signerKey ??
      (async (userId, deviceId) =>
        userId === contact.userId && deviceId === contact.deviceId
          ? contact.device.publicKey
          : userId === member.userId && deviceId === member.deviceId
            ? member.device.publicKey
            : null),
    carriedFields: async () => [],
    queueKeyring: async () => undefined,
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
  });
  syncs.push(sync);
  return sync;
}

async function ask(sync: ProfileSync, ids: string[]): Promise<void> {
  sync.start();
  sync.request(ids, "profile-screen");
  for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
}

const row = (id: string) =>
  f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(id) as
    Record<string, unknown> | undefined;

const stub = (id: string, state: string | null) =>
  f.raw
    .prepare(
      `INSERT INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', ?, 't', 't')`,
    )
    .run(id, state);

const grant = (o: ReturnType<typeof makeOwner>, epoch: number) =>
  f.db.runInTransaction(tx =>
    keys.storeInbound(
      { ownerUserId: o.userId, tier: PROFILE_TIER_FULL, epoch, key: fullKeyOf(o, epoch) },
      "t",
      tx,
    ),
  );

describe("ProfileSync: a contact through its door, anyone else through profile.fetch", () => {
  it("reads a contact's profile through door.profile and never asks profile.fetch for it", async () => {
    stub(contact.userId, "profile-grant-missing");
    await grant(contact, 1);
    const p = publishAs(contact, contentOf({ displayName: "Carol" }), 1, 3);
    doorAnswer.set(contact.userId, async () => ({
      kind: "read",
      profile: { user_id: contact.userId, status: "ok", ...p },
      tier: "PREMIUM",
      usernameTag: null,
      tierCert: null,
    }));

    await ask(makeSync({}), [contact.userId]);

    expect(row(contact.userId)).toMatchObject({
      display_name: "Carol",
      profile_version: 3,
      profile_state: null,
    });
    expect(doorReads).toEqual([contact.userId]);
    // MUTATION: routing every id to profile.fetch (no relationOf) asks the account plane for a contact.
    expect(fetched.flat()).not.toContain(contact.userId);
  });

  it("a group co-member who is not a contact is still read by profile.fetch, never through a door", async () => {
    stub(member.userId, "profile-grant-missing");
    await grant(member, 1);
    const p = publishAs(member, contentOf({ displayName: "Gus" }), 1, 1);

    await ask(makeSync({ [member.userId]: { status: "ok", ...p } }), [member.userId]);

    expect(row(member.userId)).toMatchObject({ display_name: "Gus", profile_version: 1 });
    // MUTATION: sending every non-self id through a door leaves the co-member unread.
    expect(fetched.flat()).toContain(member.userId);
    expect(doorReads).not.toContain(member.userId);
  });

  it("this account's own profile stays on the account plane though relationOf names it delivery", async () => {
    await ask(makeSync({}), [SELF]);
    // MUTATION: `id !== self &&` dropped → the own profile is asked through a door it has none of.
    expect(fetched.flat()).toContain(SELF);
    expect(doorReads).not.toContain(SELF);
  });

  it("a contact whose door is not open is nothing known: no state, no profile, no account-plane read", async () => {
    stub(contact.userId, null);
    doorAnswer.set(contact.userId, async () => ({ kind: "no-door" }));

    await ask(makeSync({}), [contact.userId]);

    // MUTATION: treating no-door as `no_access` writes `no_shared_conversation`, a fact this device does not have.
    expect(row(contact.userId)).toMatchObject({
      profile_version: null,
      profile_state: null,
      display_name: null,
    });
    expect(fetched.flat()).not.toContain(contact.userId);
  });

  it("a bare contact with no key yet is left to its grant once, then read (and wanted) by the next look", async () => {
    stub(contact.userId, "profile-grant-missing");
    const p = publishAs(contact, contentOf({ displayName: "Carol" }), 1, 1);
    doorAnswer.set(contact.userId, async () => ({
      kind: "read",
      profile: { user_id: contact.userId, status: "ok", ...p },
      tier: null,
      usernameTag: null,
      tierCert: null,
    }));
    const missing: string[] = [];
    let clock = 1_000_000;
    const sync = makeSync(
      {},
      e => missing.push(e.ownerUserId),
      () => clock,
    );
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    };

    // The sweep of the start finds the stub: a request's grant is a deposit behind it.
    sync.start();
    await settle();
    // MUTATION: read at once — `grant-missing`, a want the owner already
    // answered, and a push on the owner's phone for nothing.
    expect(doorReads).toEqual([]);
    expect(missing).not.toContain(contact.userId);

    // No grant came: the look after the retry window (the sync's own timer asks
    // for it) reads, and the key is wanted.
    clock += PROFILE_RETRY_AFTER_MS + 1_000;
    sync.requestBare();
    await settle();
    // MUTATION: left to the grant for good — a lost grant is "User" for ever.
    expect(doorReads).toEqual([contact.userId]);
    expect(missing).toContain(contact.userId);
    sync.stop();
  });

  describe("what a read left to its grant keeps", () => {
    beforeEach(() =>
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] }),
    );
    afterEach(() => jest.useRealTimers());
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    };
    const noDoor = () => async (): Promise<DoorProfileReading> => ({ kind: "no-door" });

    it("a contact deferred later still gets its own look when its window has passed", async () => {
      stub(contact.userId, "profile-grant-missing");
      doorAnswer.set(contact.userId, noDoor());
      doorAnswer.set("dora", noDoor());
      let clock = 1_000_000;
      const sync = makeSync({}, undefined, () => clock);
      sync.start();
      await settle();
      expect(doorReads).toEqual([]);

      // Dora is deferred half a window after carol: her window ends later than carol's timer.
      const half = Math.floor(PROFILE_RETRY_AFTER_MS / 2);
      clock += half;
      jest.advanceTimersByTime(half);
      stub("dora", "profile-grant-missing");
      sync.requestBare();
      await settle();
      expect(doorReads).toEqual([]);

      // Carol's timer fires with dora still inside her window: carol is read, dora not yet.
      clock += PROFILE_RETRY_AFTER_MS - half + 1_000;
      jest.advanceTimersByTime(PROFILE_RETRY_AFTER_MS - half + 1_000);
      await settle();
      expect(doorReads).toEqual([contact.userId]);

      // MUTATION: one timer for every deferral — dora's look is never made.
      clock += half;
      jest.advanceTimersByTime(half);
      await settle();
      expect(doorReads).toEqual([contact.userId, "dora"]);
    });

    it("the grant's arrival ends the hold: a bare contact is left to a grant again, not read", async () => {
      stub(contact.userId, "profile-grant-missing");
      doorAnswer.set(contact.userId, noDoor());
      let clock = 1_000_000;
      const sync = makeSync({}, undefined, () => clock);
      sync.start();
      await settle();
      sync.request([contact.userId], "grant-stored");
      await settle();
      expect(doorReads).toEqual([contact.userId]);

      // The row is still bare. The sweep after the window finds a contact whose
      // last grant came and went: a new decision, left to a grant once more.
      clock += PROFILE_RETRY_AFTER_MS + 1_000;
      jest.advanceTimersByTime(PROFILE_RETRY_AFTER_MS + 1_000);
      sync.requestBare();
      await settle();
      // MUTATION: leftToGrant kept on grant-stored — the contact is read straight away again.
      expect(doorReads).toEqual([contact.userId]);
    });

    it("an id the sweep read on the account plane keeps no claim: a later named read is made at once", async () => {
      stub(member.userId, "profile-grant-missing");
      const sync = makeSync({});
      sync.start();
      await settle();
      expect(fetched).toEqual([[member.userId, SELF]]);

      // The account became a contact; the screen names it. No key, yet it is not the sweep's read.
      CONTACTS.add(member.userId);
      doorAnswer.set(member.userId, noDoor());
      sync.request([member.userId], "profile-screen");
      await settle();
      // MUTATION: sweptOnly cleared only in the door loop — this named read is left to a grant.
      expect(doorReads).toEqual([member.userId]);
    });
  });

  it("a looked-up stranger's stub is asked nowhere, by the sweep or by name", async () => {
    stub("stranger", null);
    const sync = makeSync({});
    sync.start();
    sync.request(["stranger"], "profile-screen");
    for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));

    // MUTATION: `none` read as the account plane — `profile.fetch` names the
    // account a private lookup just found, and the server learns who was looked up.
    expect(fetched.flat()).not.toContain("stranger");
    expect(doorReads).toEqual([]);
    // The row stays as it was: `no_shared_conversation` is the server's word, never asked for.
    expect(row("stranger")).toMatchObject({ profile_version: null, profile_state: null });
    sync.stop();
  });

  it("the stranger, once a request makes it a contact, is read through its door by the next sweep and never by profile.fetch", async () => {
    // carol before any request: a stub from the lookup, no relation yet.
    CONTACTS.delete(contact.userId);
    stub(contact.userId, null);
    await grant(contact, 1);
    doorAnswer.set(contact.userId, async () => ({ kind: "no-door" }));
    const sync = makeSync({}, undefined, () => 1_000_000);
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    };
    sync.start();
    await settle();
    expect(doorReads).toEqual([]);

    // `requested_out`: the projection's `PROFILE_WANTED` sweeps the bare rows,
    // in the same 30 seconds as the look that found no relation.
    CONTACTS.add(contact.userId);
    sync.requestBare();
    await settle();
    // MUTATION: `lastTried` set for an id that was not asked — the sweep the
    // new relation wakes skips the row, and nothing wakes it after.
    expect(doorReads).toEqual([contact.userId]);
    expect(fetched.flat()).not.toContain(contact.userId);
    sync.stop();
  });

  it("a door that says ACCOUNT_VANISHED hands its proof to the vanish judge", async () => {
    // A vanished friend's profile was read four times, each answered
    // ACCOUNT_VANISHED, and the friend stayed listed while its username was taken anew.
    stub("dora", null);
    const proof = { statement: "signed by dora's account key" };
    doorAnswer.set("dora", async () => {
      throw new RpcError({ code: "ACCOUNT_VANISHED", message: "gone", details: { proof } });
    });
    const judged: Array<{ userId: string; proof: unknown }> = [];
    await ask(
      makeSync({}, undefined, undefined, async input => {
        judged.push(input);
        return "vanished";
      }),
      ["dora"],
    );
    // MUTATION: only warned — the judge never asked, the contact is never erased.
    expect(judged).toEqual([{ userId: "dora", proof }]);
  });

  it("an unproved ACCOUNT_VANISHED ends nothing, and another door failure is not judged", async () => {
    stub("dora", null);
    const judged: string[] = [];
    const judge = async (input: { userId: string }) => {
      judged.push(input.userId);
      return "unverifiable" as const;
    };
    doorAnswer.set("dora", async () => {
      throw new RpcError({ code: "ACCOUNT_VANISHED", message: "gone" });
    });
    await ask(makeSync({}, undefined, undefined, judge), ["dora"]);
    // The judge decides: an unproved claim leaves dora (the server's word alone ends nothing).
    expect(judged).toEqual(["dora"]);
    doorAnswer.set("dora", async () => {
      throw new RpcError({ code: "DOOR_CLOSED", message: "closed" });
    });
    await ask(makeSync({}, undefined, undefined, judge), ["dora"]);
    // MUTATION: every door failure judged as a vanish — a closed door would ask the judge too.
    expect(judged).toEqual(["dora"]);
    expect(doorReads).toEqual(["dora", "dora"]);
  });

  it("one contact's failed door read does not stop the next contact's", async () => {
    // dora first: her bare row is what the sweep reads first.
    stub("dora", null);
    await grant(contact, 1);
    const p = publishAs(contact, contentOf({ displayName: "Carol" }), 1, 2);
    doorAnswer.set("dora", async () => {
      throw new RpcError({ code: "DOOR_CLOSED", message: "closed" });
    });
    doorAnswer.set(contact.userId, async () => ({
      kind: "read",
      profile: { user_id: contact.userId, status: "ok", ...p },
      tier: null,
      usernameTag: null,
      tierCert: null,
    }));

    await ask(makeSync({}), ["dora", contact.userId]);

    // MUTATION: letting the failure escape the batch leaves carol unread behind dora.
    expect(doorReads).toEqual(["dora", contact.userId]);
    expect(row(contact.userId)).toMatchObject({ display_name: "Carol", profile_version: 2 });
  });
});

describe("a contact whose signer key is read through a door the contact closed", () => {
  it("records the door closed and goes on to the next contact in the same pass", async () => {
    const dana = makeOwner("dana", 11, 3);
    CONTACTS.add(dana.userId);
    // carol first: her bare row is what the sweep reads first.
    stub(contact.userId, null);
    stub(dana.userId, null);
    await grant(contact, 1);
    await grant(dana, 1);
    for (const [owner, name] of [
      [contact, "Carol"],
      [dana, "Dana"],
    ] as const) {
      const p = publishAs(owner, contentOf({ displayName: name }), 1, 2);
      doorAnswer.set(owner.userId, async () => ({
        kind: "read",
        profile: { user_id: owner.userId, status: "ok", ...p },
        tier: null,
        usernameTag: null,
        tierCert: null,
      }));
    }
    // carol's signer is read through her contact door, which the server answers DOOR_CLOSED.
    const closed: string[] = [];
    const door: ReadableDoor = { doorId: "d1", token: "t1", expiresMin: 10, handshake: null };
    const signerThroughDoor = makeDoorSignerKey({
      selfUserId: SELF,
      caller: {
        raise: () => () => undefined,
        call: async () => {
          throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
        },
      },
      verifier: {
        verifyServedKeys: async () => {
          throw new Error("nothing is served through a closed door");
        },
      },
      ownKeys: async () => {
        throw new Error("not this account");
      },
      refreshOwnRoster: async () => undefined,
      cache: new ServedKeysCache(),
      afterRosterVersion: async () => 0,
      introTokenFor: async () => {
        throw new Error("no intro door here");
      },
      introTokenRefused: () => undefined,
      clock: { nowMs: () => 0 },
      doors: { openDoorFor: async () => (closed.includes(door.doorId) ? null : door) },
      closeDoorNow: async (_peer, doorId) => void closed.push(doorId),
    });
    // The resolver the app builds over it, for a contact: a key, or no key to name.
    const signerKey: SignerKeyResolver = async (userId, deviceId) => {
      if (userId === dana.userId) return deviceId === dana.deviceId ? dana.device.publicKey : null;
      const answer = await signerThroughDoor(userId, deviceId);
      return answer.kind === "key" ? answer.ed25519Pub : null;
    };
    const errors = jest.spyOn(logger, "error").mockImplementation(() => {});

    await ask(makeSync({}, undefined, undefined, undefined, signerKey), [
      contact.userId,
      dana.userId,
    ]);

    // MUTATION: DOOR_CLOSED thrown from the signer read — the pass ends at ERROR
    // (`profile.sync_failed`), dana is not read, and carol's closed door is asked again next pass.
    expect(errors.mock.calls.map(call => call[0])).toEqual([]);
    expect(closed).toEqual(["d1"]);
    expect(doorReads).toEqual([contact.userId, dana.userId]);
    expect(row(dana.userId)).toMatchObject({ display_name: "Dana", profile_version: 2 });
    errors.mockRestore();
  });
});

describe("DoorProfiles: only a contact door is asked, and its answer is held to its account", () => {
  const door = (kind: HeldDoor["kind"]): HeldDoor =>
    kind === "intro" || kind === "qr"
      ? {
          kind,
          doorId: "d".repeat(32),
          token: "t",
          expiresMin: 9e9,
          replyDoor: { door_id: "r".repeat(32), token: "r", expires_min: 9e9 },
        }
      : { kind, doorId: "d".repeat(32), token: "t", expiresMin: 9e9 };

  function reader(held: HeldDoor | null, answer: unknown) {
    const calls: Array<{ op: string; payload: unknown }> = [];
    const profiles = new DoorProfiles({
      doors: { openDoorFor: async () => held, markClosedNow: async () => undefined },
      caller: {
        call: async (_d, op, payload) => {
          calls.push({ op, payload });
          return answer as never;
        },
      },
    });
    return { profiles, calls };
  }

  it("a stranger's way in (intro, QR) or no door at all is no-door, and nothing is asked", async () => {
    for (const held of [null, door("intro"), door("qr")]) {
      const { profiles, calls } = reader(held, {});
      // MUTATION: asking door.profile through an intro or QR door reads a requester's profile before the accept.
      expect(await profiles.read("carol")).toEqual({ kind: "no-door" });
      expect(calls).toEqual([]);
    }
  });

  it("a contact door is asked door.profile {} and its answer read whole", async () => {
    const tag = "b".repeat(64);
    const { profiles, calls } = reader(door("contact"), {
      profile: { user_id: "carol", status: "not_published" },
      tier: "VIP",
      username_tag: tag,
    });
    expect(await profiles.read("carol")).toEqual({
      kind: "read",
      profile: { user_id: "carol", status: "not_published" },
      tier: "VIP",
      usernameTag: tag,
      // An older server states none: unknown, never a made-up Free certificate.
      tierCert: null,
    });
    expect(calls).toEqual([{ op: "door.profile", payload: {} }]);
  });

  it("a row of another account, a tier or a tag that does not read, is refused by name", async () => {
    // MUTATION: not checking profile.user_id lets a door answer for an account that is not its own.
    await expect(
      reader(door("contact"), {
        profile: { user_id: "mallory" },
        tier: null,
        username_tag: null,
      }).profiles.read("carol"),
    ).rejects.toBeInstanceOf(DoorAnswerMalformedError);
    await expect(
      reader(door("contact"), {
        profile: { user_id: "carol" },
        tier: "GOLD",
        username_tag: null,
      }).profiles.read("carol"),
    ).rejects.toThrow("door.profile tier");
    await expect(
      reader(door("contact"), {
        profile: { user_id: "carol" },
        tier: null,
        username_tag: "x",
      }).profiles.read("carol"),
    ).rejects.toThrow("door.profile username_tag");
    await expect(reader(door("contact"), { tier: null }).profiles.read("carol")).rejects.toThrow(
      "door.profile profile",
    );
  });
});
