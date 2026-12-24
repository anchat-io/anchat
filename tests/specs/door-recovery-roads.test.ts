/**
 * The recovery change's roads (D2-D5), with the REAL DoorKeeper over a real LocalDb:
 *  D2 an `active` contact this account holds no way to (its doors and its intro door expired
 *     before a recovery) is looked up by the handle its record verified, checked against the key
 *     its record pinned, and handed a door through its intro door — bounded per pass,
 *     with a token reserve, and a failed lookup stamped;
 *  D3 a contact's revoked device, seen after a door handed to it, rotates the handed doors;
 *  D4 whether a copy waits for a hand-over is read through the write connection;
 *  D5 a pool stopped mid-upgrade settles the request waiting for the open.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { addW1Tables, RecordListDouble, RecordsDouble } from "../helpers/w1Relations";
import {
  DOORS_CHANGED,
  DOORS_NOT_READY,
  DOORLESS_LOOKUP_EVERY_MS,
  DOORLESS_LOOKUPS_PER_PASS,
  DOORLESS_TOKEN_RESERVE,
  DoorKeeper,
  readContact,
  statedDoors,
  type ContactBody,
  type IntroDoorFinder,
  type ReachOutcome,
} from "@/infrastructure/delivery/doorKeeper";
import {
  FoundAccountKeyMismatchError,
  keyCheckedRoster,
} from "@/infrastructure/delivery/doorlessContacts";
import {
  DoorSocketError,
  DoorSocketPool,
  type DoorSocketLike,
} from "@/infrastructure/delivery/DoorSocketPool";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { mergeRecord, type PoolDoor as PoolDoorBody } from "@/data/crypto/v2/accountRecord";
import { projectRecord } from "@/infrastructure/records/recordProjections";
import { reachWhenReady } from "@/infrastructure/delivery/relationsRuntime";
import { DomainError } from "@/core/use-cases/messages";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 10, 21, 11);
const NOW_MIN = Math.floor(NOW / 60_000);
const hex = (n: number) => n.toString(16).padStart(32, "0");

let f: LocalDbFixture;
let records: RecordsDouble;
let enqueued: OutboxOpInput[];
let now: number;

let republished: number;
let minted: Array<Record<string, unknown>>;

function keeper(
  opts: {
    staleReads?: boolean;
    primary?: boolean;
    recordsCurrent?: boolean;
    wants?: ReadonlySet<string>;
  } = {},
): DoorKeeper {
  // `staleReads`: the read connection answers from before any record was written.
  const reads = {
    get: async <T>(sql: string, args: readonly (string | number | null)[] = []) =>
      opts.staleReads ? null : f.db.get<T>(sql, args),
    getAll: async <T>(sql: string, args: readonly (string | number | null)[] = []) =>
      opts.staleReads ? [] : f.db.getAll<T>(sql, args),
  };
  return new DoorKeeper({
    db: {
      ...reads,
      getFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getFresh<T>(sql, args as never),
      getAllFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getAllFresh<T>(sql, args as never),
      runInTransaction: fn => f.db.runInTransaction(tx => fn(tx as never)),
    },
    records,
    recordList: new RecordListDouble(f.db as never),
    rpc: {
      invoke: async <Res>(op: string, payload: Record<string, unknown>): Promise<Res> => {
        if (op !== "door.mint" || payload.kind !== "intro") throw new Error(`no rpc here: ${op}`);
        minted.push(payload);
        return {
          doors: [
            { door_id: hex(0x1e), token: "intro-new.mac", expires_min: now / 60_000 + 7 * 24 * 60 },
          ],
        } as Res;
      },
    },
    outbox: {
      enqueue: async (_tx, op) => {
        enqueued.push(op);
        return { outbox_id: `o${enqueued.length}` };
      },
    },
    selfUserId: ME,
    deviceId: "me-new",
    isPrimary: async () => opts.primary ?? true,
    recordsCurrent: () => opts.recordsCurrent ?? false,
    wantsDoor: async peer => opts.wants?.has(peer) ?? false,
    ghostTrailOn: async () => false,
    republishDirectory: async () => {
      republished += 1;
    },
    recordsRoot: { withRoot: async work => work(new Uint8Array(32)) },
    ownDeviceIds: async () => new Set(["me-new"]),
    ownStanding: async () => ({ primary: opts.primary ?? true, ownDeviceIds: new Set(["me-new"]) }),
    heldPeerRosterVersion: async () => 3,
    peerRosterDeviceIds: async () => null,
    timing: { doorEpochMs: 3 * 24 * 3600 * 1000 },
    now: () => now,
    serverNowMs: () => now,
    serverTimeMeasured: () => true,
  });
}

/** Bob as the records restored him after a recovery: every door of his expired. */
function bob(over: Partial<ContactBody> = {}): ContactBody {
  return {
    conversation_id: "dm-bob",
    generation: 1,
    state: "active",
    state_at: NOW - 30 * 86_400_000,
    doors_from_peer: [
      {
        door_id: hex(0xb1),
        token: "bob-old.mac",
        expires_min: NOW_MIN - 60,
        issuer_device: "bob-1",
      },
    ],
    doors_to_peer: [
      {
        door_id: hex(0xa1),
        token: "mine-old.mac",
        expires_min: NOW_MIN + 600,
        issued_by_device: "me-old",
        handed_at: NOW - 86_400_000,
      },
    ],
    peer_intro: { door_id: hex(0xbe), token: "bob-intro-old.mac", expires_min: NOW_MIN - 10 },
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
    ...over,
  };
}

async function put(kind: Parameters<RecordsDouble["put"]>[0], key: string, body: unknown) {
  await f.db.runInTransaction(tx => records.put(kind, key, body, tx));
}

async function seed(contact: ContactBody, username: string | null = "bob") {
  await put("contact", BOB, contact);
  await put("door-pool", "me-new", {
    doors: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => ({
      door_id: hex(0xd0 + i),
      token: `pool-${i}.mac`,
      expires_min: NOW_MIN + 7 * 24 * 60,
      kind: "contact",
    })),
  });
  f.raw
    .prepare(`INSERT INTO users (user_id, username, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(BOB, username, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
}

const foundIntro = { door_id: hex(0xbf), token: "bob-intro.mac", expires_min: NOW_MIN + 600 };

beforeEach(async () => {
  f = await makeLocalDb();
  addW1Tables(f.raw);
  records = new RecordsDouble(ME, () => now);
  enqueued = [];
  now = NOW;
  republished = 0;
  minted = [];
});
afterEach(async () => {
  jest.useRealTimers();
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

const BOB_KEY = Buffer.from(new Uint8Array(32).fill(0x42)).toString("base64");
const recorded = { verified_handle: "bob", pinned_account_key: BOB_KEY };

/** A finder answering `answer`, with `tokens` of each purpose in the wallet. */
function finderOf(
  answer: () => Promise<Awaited<ReturnType<IntroDoorFinder["find"]>>>,
  tokens = 20,
) {
  const asked: Array<{ name: string; key: string }> = [];
  const finder: IntroDoorFinder = {
    spare: async reserve => tokens > reserve,
    find: async (name, key) => {
      asked.push({ name, key });
      return answer();
    },
  };
  return { finder, asked };
}

describe("a contact reached by nothing is looked up by its recorded handle and handed a door", () => {
  it("the found intro door is written, a hand-over queued that goes through it, once a day", async () => {
    // A restored account: no `users` row knows Bob's name; the record does.
    await seed(bob(recorded), null);
    const k = keeper();
    expect(await k.openDoorFor(BOB)).toBeNull();
    const { finder, asked } = finderOf(async () => ({ userId: BOB, introDoor: foundIntro }));
    // MUTATION (not run): Bob is never reached again.
    expect(await k.reachDoorlessContacts(finder)).toEqual({ reached: 1 });
    // MUTATION (the users row's name, not the record's): "no-name" on a restored account.
    expect(asked).toEqual([{ name: "bob", key: BOB_KEY }]);
    expect(
      enqueued.filter(o => (o.payload as { type?: string }).type === "door.handover"),
    ).toHaveLength(1);
    expect(await k.openDoorFor(BOB)).toMatchObject({ kind: "intro", doorId: foundIntro.door_id });
    expect((await readContact(f.db, BOB))?.doorless_lookup_at).toBe(NOW);
    expect(await k.reachDoorlessContacts(finder)).toEqual({ reached: 0 });
    expect(asked).toHaveLength(1);
  });

  it("a lookup that throws is stamped and the pass goes on to the next contact", async () => {
    await seed(bob(recorded), null);
    const CAROL = "33333333-3333-4333-8333-333333333333";
    await put("contact", CAROL, { ...bob(recorded), conversation_id: "dm-carol" });
    let calls = 0;
    const { finder } = finderOf(async () => {
      calls += 1;
      if (calls === 1) throw new Error("TOKENS_EXHAUSTED");
      return null;
    });
    // MUTATION (rethrown): the pass ends at the first contact, its stamp lost.
    await expect(keeper().reachDoorlessContacts(finder)).resolves.toEqual({ reached: 0 });
    expect(calls).toBe(2);
    expect((await readContact(f.db, BOB))?.doorless_lookup_at).toBe(NOW);
    expect((await readContact(f.db, CAROL))?.doorless_lookup_at).toBe(NOW);
  });

  it("a few lookups a pass, never into the token reserve", async () => {
    await seed(bob(recorded), null);
    for (let i = 0; i < 5; i++) {
      await put("contact", `3333333${i}-3333-4333-8333-333333333333`, {
        ...bob(recorded),
        conversation_id: `dm-${i}`,
      });
    }
    const many = finderOf(async () => null);
    // MUTATION (no cap): six lookups from one address in one pass.
    await keeper().reachDoorlessContacts(many.finder);
    expect(many.asked).toHaveLength(DOORLESS_LOOKUPS_PER_PASS);
    now += DOORLESS_LOOKUP_EVERY_MS;
    const poor = finderOf(async () => null, DOORLESS_TOKEN_RESERVE);
    // MUTATION (no reserve): the person's own search finds the wallet empty.
    await keeper().reachDoorlessContacts(poor.finder);
    expect(poor.asked).toEqual([]);
  });

  it("no recorded key or handle, a name that finds another account, or nothing: nothing handed, asked a day later", async () => {
    await seed(bob({ verified_handle: "bob" }), null);
    const { finder, asked } = finderOf(async () => ({ userId: ME, introDoor: foundIntro }));
    // MUTATION (looked up with no pinned key): the found account is believed on first use.
    expect(await keeper().reachDoorlessContacts(finder)).toEqual({ reached: 0 });
    expect(asked).toEqual([]);
    await put("contact", BOB, { ...(await readContact(f.db, BOB))!, ...recorded });
    now += DOORLESS_LOOKUP_EVERY_MS;
    // MUTATION (the found account not compared): our door handed to whoever holds the name now.
    expect(await keeper().reachDoorlessContacts(finder)).toEqual({ reached: 0 });
    expect(enqueued).toEqual([]);
    expect(await keeper().openDoorFor(BOB)).toBeNull();
  });

  it("a sibling of the primary looks up only the contacts it has something waiting on, those first", async () => {
    await seed(bob(recorded), null);
    const CAROL = "33333333-3333-4333-8333-333333333333";
    await put("contact", CAROL, { ...bob(recorded), conversation_id: "dm-carol" });
    const { finder, asked } = finderOf(async () => null);
    // Records not current: nothing.
    expect(
      await keeper({
        primary: false,
        recordsCurrent: false,
        wants: new Set([BOB]),
      }).reachDoorlessContacts(finder),
    ).toEqual({ reached: 0 });
    expect(asked).toEqual([]);
    // MUTATION (the primary alone): a copy to Bob waits for as long as the primary is closed.
    // MUTATION (`wantsDoor` not asked): Carol, with nothing waiting, is looked up too.
    await keeper({
      primary: false,
      recordsCurrent: true,
      wants: new Set([CAROL]),
    }).reachDoorlessContacts(finder);
    expect(asked).toHaveLength(1);
    expect((await readContact(f.db, CAROL))?.doorless_lookup_at).toBe(NOW);
    expect((await readContact(f.db, BOB))?.doorless_lookup_at).toBeUndefined();
  });

  it("the primary looks up first the contacts something waits on, within the cap", async () => {
    await seed(bob(recorded), null);
    const others = Array.from(
      { length: 20 },
      (_, i) => `3333${String(i).padStart(4, "0")}-3333-4333-8333-333333333333`,
    );
    for (const [i, id] of others.entries()) {
      await put("contact", id, { ...bob(recorded), conversation_id: `dm-${i}` });
    }
    const { finder } = finderOf(async () => null);
    // Three passes a day apart: Bob, whose copy waits, is in each (by chance: 1 in 10 a pass).
    // MUTATION (wanted not first): Bob's waiting copy is left to chance among twenty-one.
    for (let pass = 0; pass < 3; pass++) {
      await keeper({ wants: new Set([BOB]) }).reachDoorlessContacts(finder);
      expect((await readContact(f.db, BOB))?.doorless_lookup_at).toBe(now);
      now += DOORLESS_LOOKUP_EVERY_MS;
    }
  });

  it("a door a removed own device handed is no ask: the explicit reach goes", async () => {
    const liveIntro = {
      door_id: hex(0xbd),
      token: "bob-intro-live.mac",
      expires_min: NOW_MIN + 600,
    };
    // Handed after Bob's last door ran out, but by `me-old`, which the own roster no longer lists.
    await seed(
      bob({
        ...recorded,
        peer_intro: liveIntro,
        doors_to_peer: [
          {
            door_id: hex(0xa2),
            token: "mine-gone.mac",
            expires_min: NOW_MIN + 600,
            issued_by_device: "me-old",
            handed_at: NOW - 60_000,
          },
        ],
      }),
      null,
    );
    const { finder } = finderOf(async () => null);
    // MUTATION (the issuer not asked): "already-asked" over a door that died with its device.
    expect(await keeper().reachNow(BOB, finder)).toBe("handed-over");
  });

  it("the explicit reach ignores the daily stamp and the cap, takes the record's live intro door with no lookup, and checks the found account", async () => {
    const liveIntro = {
      door_id: hex(0xbd),
      token: "bob-intro-live.mac",
      expires_min: NOW_MIN + 600,
    };
    await seed(bob({ ...recorded, doorless_lookup_at: NOW - 60_000, peer_intro: liveIntro }), null);
    const { finder, asked } = finderOf(async () => ({ userId: BOB, introDoor: foundIntro }));
    // MUTATION (held by the stamp): an unblock right after a failed pass reaches nobody.
    expect(await keeper().reachNow(BOB, finder)).toBe("handed-over");
    expect(asked).toEqual([]);
    expect(
      enqueued.filter(o => (o.payload as { type?: string }).type === "door.handover"),
    ).toHaveLength(1);
    // Asked again before the peer answers (a second Verify open): nothing more is spent.
    // MUTATION (no once-per-loss check): a second door, and the peer's prekey, for each open.
    expect(await keeper().reachNow(BOB, finder)).toBe("already-asked");
    expect(
      enqueued.filter(o => (o.payload as { type?: string }).type === "door.handover"),
    ).toHaveLength(1);
    // The intro door dead: looked up under the pinned key.
    await put("contact", BOB, {
      ...(await readContact(f.db, BOB))!,
      doors_to_peer: [],
      peer_intro: { ...liveIntro, expires_min: NOW_MIN - 1 },
    });
    expect(await keeper().reachNow(BOB, finder)).toBe("reached");
    expect(asked).toEqual([{ name: "bob", key: BOB_KEY }]);
    // Asked again with the intro door still dead: no second lookup (no lookup token spent).
    // MUTATION (checked only after the lookup): a lookup token per Verify open.
    await put("contact", BOB, {
      ...(await readContact(f.db, BOB))!,
      peer_intro: { ...liveIntro, expires_min: NOW_MIN - 1 },
    });
    expect(await keeper().reachNow(BOB, finder)).toBe("already-asked");
    expect(asked).toEqual([{ name: "bob", key: BOB_KEY }]);
    // A name taken over since: refused by name, nothing handed (the earlier asks long gone).
    // MUTATION (the found account not compared): our door handed to the name's new holder.
    await put("contact", BOB, {
      ...(await readContact(f.db, BOB))!,
      doors_to_peer: [],
      peer_intro: { ...liveIntro, expires_min: NOW_MIN - 1 },
    });
    const before = enqueued.length;
    const other = finderOf(async () => ({ userId: ME, introDoor: foundIntro }));
    expect(await keeper().reachNow(BOB, other.finder)).toBe("other-account");
    // The name found an account serving another key: another account, never "try again".
    // MUTATION (a key mismatch read as a failed lookup): "tried again when online" for good.
    const mismatch = finderOf(async () => {
      throw Object.assign(new Error("key"), { code: "FOUND_ACCOUNT_KEY_MISMATCH" });
    });
    expect(await keeper().reachNow(BOB, mismatch.finder)).toBe("other-account");
    expect(enqueued.length).toBe(before);
    // An open door of theirs: nothing to do.
    await put("contact", BOB, {
      ...(await readContact(f.db, BOB))!,
      doors_from_peer: [
        {
          door_id: hex(0xb9),
          token: "open.mac",
          expires_min: NOW_MIN + 60,
          issuer_device: "bob-1",
        },
      ],
    });
    expect(await keeper().reachNow(BOB, finder)).toBe("moot");
  });

  it("the projection keeps the verified handle and the pinned key in the contact record", async () => {
    await seed(bob(), "bob");
    f.raw.prepare(`UPDATE users SET handle_verified_for = 'bob' WHERE user_id = ?`).run(BOB);
    f.raw
      .prepare(
        `INSERT INTO peer_account_identities (peer_user_id, account_public_key, succession_version,
           first_seen_at, updated_at) VALUES (?, ?, 1, 'x', 'x')`,
      )
      .run(BOB, BOB_KEY);
    // MUTATION (not kept): a restored account has neither, and every lookup is "no-name".
    expect(await keeper().recordContactIdentities()).toEqual({ recorded: 1 });
    expect(await readContact(f.db, BOB)).toMatchObject(recorded);
    expect(await keeper().recordContactIdentities()).toEqual({ recorded: 0 });
  });

  it("a name whose account serves another key is refused before its roster is believed", async () => {
    const verifyServed = jest.fn(async () => ({ userId: BOB }) as never);
    const checked = keyCheckedRoster({ verifyServed }, BOB_KEY);
    // MUTATION (not compared): the substituted key is walked and pinned (trust on first use).
    await expect(
      checked.verifyServed(BOB, { account_public_key: "AAAA" }, []),
    ).rejects.toBeInstanceOf(FoundAccountKeyMismatchError);
    expect(verifyServed).not.toHaveBeenCalled();
    await checked.verifyServed(BOB, { account_public_key: BOB_KEY }, []);
    expect(verifyServed).toHaveBeenCalledTimes(1);
  });
});

describe("a contact's revoked device seen after a door was handed rotates the handed doors", () => {
  const revokedSeen = (atMs: number) =>
    f.raw
      .prepare(
        `INSERT INTO roster_revoked_ids (user_id, device_id, revoked_seen_at) VALUES (?, ?, ?)`,
      )
      .run(BOB, "bob-stolen", new Date(atMs).toISOString());

  it("revoked once, one new door handed, the debt paid by the rotation; a revocation seen before the door owes nothing", async () => {
    const { peer_intro: _intro, ...noIntro } = bob({ doors_from_peer: [] });
    await seed(noIntro);
    const k = keeper();
    expect(await k.rotateForRemovedDevices()).toEqual({ rotated: 0 });
    // Seen BEFORE the door we hold was handed: that door never reached the removed device.
    revokedSeen(NOW - 2 * 86_400_000);
    expect(await k.rotateForRemovedDevices()).toEqual({ rotated: 0 });
    // Seen after it (written by the commit that judged the advance): owed.
    f.raw.prepare(`DELETE FROM roster_revoked_ids`).run();
    revokedSeen(NOW - 3_600_000);
    // MUTATION (not run): the removed device keeps a live door into this account.
    expect(await k.rotateForRemovedDevices()).toEqual({ rotated: 1 });
    const revoke = enqueued.find(o => o.op === "door.revoke")!;
    expect(revoke.payload).toEqual({ door_ids: [hex(0xa1)] });
    const handed = (await readContact(f.db, BOB))!.doors_to_peer;
    expect(handed.map(d => d.door_id)).not.toContain(hex(0xa1));
    expect(handed).toHaveLength(1);
    // Bob has named no door of ours that is still on record (the rotation revoked them all): the
    // hand-over is no relation's first, so its seal proves our roster with the door it hands
    // (`handoverProofNeed` over `statedDoors`).
    // MUTATION (marked first-of-relation): a ratchet Bob cannot judge, waiting `sender-unknown`.
    const handover = enqueued.find(
      o =>
        (o.payload as { type?: string; body?: { doors?: unknown[] } }).type === "door.handover" &&
        ((o.payload as { body: { doors: unknown[] } }).body.doors.length ?? 0) > 0,
    )!;
    expect((handover.payload as { first_of_relation?: unknown }).first_of_relation).toBeUndefined();
    const record = (await readContact(f.db, BOB))!;
    expect(statedDoors(record, Math.floor(now / 60_000), new Set([k.deviceId]))).toEqual([]);
    expect(
      (handover.payload as { body: { doors: Array<{ token: string }> } }).body.doors[0].token,
    ).toBe(handed[0].token);
    // Paid: the door now held was handed after the revocation was seen.
    now += 2 * 3_600_000;
    expect(await k.rotateForRemovedDevices()).toEqual({ rotated: 0 });
  });

  it("at most one rotation per contact an hour", async () => {
    const { peer_intro: _intro, ...noIntro } = bob({ doors_from_peer: [] });
    await seed({
      ...noIntro,
      doors_to_peer: [{ ...noIntro.doors_to_peer[0], handed_at: NOW - 60_000 }],
    });
    revokedSeen(NOW - 30_000);
    // MUTATION (no interval): rotated again a minute after the last hand-over.
    expect(await keeper().rotateForRemovedDevices()).toEqual({ rotated: 0 });
    now += 3_600_000;
    expect(await keeper().rotateForRemovedDevices()).toEqual({ rotated: 1 });
  });
});

describe("whether a copy waits for a hand-over is read through the write connection", () => {
  it("a contact committed after the read connection's view still awaits a hand-over", async () => {
    await seed(bob());
    // MUTATION (read through `this.deps.db`): false on a stale view, and the copy is refused
    //   `no-door` for good.
    expect(await keeper({ staleReads: true }).awaitsHandover(BOB)).toBe(true);
  });
});

describe("a pool stopped mid-upgrade settles the request waiting for the open", () => {
  it("the caller awaiting the socket's open is failed `stopped`, never left hanging", async () => {
    const sockets: DoorSocketLike[] = [];
    const pool = new DoorSocketPool({
      socketUrl: "wss://gw/ws",
      namespace: "ns",
      open: () => {
        const s: DoorSocketLike = {
          send: () => undefined,
          close: () => undefined,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        };
        sockets.push(s);
        return s;
      },
      config: { requestTimeoutMs: 600_000 },
    });
    const call = pool
      .call(
        { doorId: hex(1), token: "t", expiresMin: NOW_MIN + 10, handshake: null },
        "door.keys",
        {},
        { cls: "background" },
      )
      .catch(e => e);
    await new Promise(r => setTimeout(r, 0));
    expect(sockets).toHaveLength(1);
    await pool.stop();
    // MUTATION (`opened` left unsettled): this await never returns.
    const err = await Promise.race([call, new Promise(r => setTimeout(() => r("hung"), 200))]);
    expect(err).toBeInstanceOf(DoorSocketError);
    expect((err as DoorSocketError).failure).toBe("stopped");
  });
});

describe("own doors and the intro door after a full recovery", () => {
  const ownDoor = (n: number, issuer?: string) => ({
    door_id: hex(0x70 + n),
    token: `own-${n}.mac`,
    expires_min: NOW_MIN + 6 * 24 * 60,
    kind: "contact",
    ...(issuer ? { issued_by_device: issuer } : {}),
  });

  it("the restored own doors of the old device (and an issuer-less one) are absent: a new one is minted at once, the dead ones dropped", async () => {
    await seed(bob());
    await put("own-doors", "self", { doors: [ownDoor(1, "me-old"), ownDoor(2)] });
    const k = keeper();
    // MUTATION (issuers not judged): the old device's door is handed out for every own copy.
    expect(await k.ownDoor()).toBeNull();
    // MUTATION (dead doors kept by the keep rule): "current" for six more days.
    expect(await k.ensureOwnDoors()).toBe("added");
    const record = (await readContactLike("own-doors")) as {
      doors: Array<{ issued_by_device?: string }>;
    };
    expect(record.doors.map(d => d.issued_by_device)).toEqual(["me-new"]);
    expect(await k.ownDoor()).toMatchObject({ kind: "own" });
    expect(await k.ensureOwnDoors()).toBe("current");
  });

  it("an own door answered DOOR_CLOSED leaves the own doors", async () => {
    await seed(bob());
    await put("own-doors", "self", { doors: [ownDoor(1, "me-new")] });
    const k = keeper();
    expect(await k.ownDoor()).toMatchObject({ doorId: hex(0x71) });
    // MUTATION (an own door not removed): handed out again, the row fails.
    await f.db.runInTransaction(tx => k.markClosed(ME, hex(0x71), tx as never));
    expect(await k.ownDoor()).toBeNull();
  });

  it("a closed own door is a tombstone: a device still holding it open cannot bring it back, and the primary mints", async () => {
    await seed(bob());
    await put("own-doors", "self", { doors: [ownDoor(1, "me-new")] });
    const k = keeper();
    await f.db.runInTransaction(tx => k.markClosed(ME, hex(0x71), tx as never));
    const closed = (await readContactLike("own-doors")) as { doors: PoolDoorBody[] };
    // A sibling's copy from before the close, merged in.
    // Merged on the sibling's side: its own (open) copy first, this device's closed one second.
    const merged = mergeRecord(
      {
        kind: "own-doors",
        key: "self",
        setAt: 1,
        body: { doors: [ownDoor(1, "me-new")] },
      } as never,
      { kind: "own-doors", key: "self", setAt: 2, body: closed } as never,
      { nowMs: NOW, ownDeviceId: "me-new" },
    ).body as { doors: PoolDoorBody[] };
    // MUTATION (a plain union, or the door deleted): the closed door is open again.
    expect(merged.doors.map(d => d.closed_at)).toEqual([NOW]);
    await put("own-doors", "self", merged);
    expect(await k.ownDoor()).toBeNull();
    expect(await k.ensureOwnDoors()).toBe("added");
    expect(await k.ownDoor()).toMatchObject({ kind: "own" });
  });

  it("an own-doors record laid on any device wakes the own copies waiting for a door (DOORS_CHANGED for self)", async () => {
    const emitted: Array<{ topic: string; payload?: unknown }> = [];
    await f.db.runInTransaction(async tx => {
      const spy = tx as unknown as { emit: (t: string, p?: unknown) => void };
      const real = spy.emit.bind(spy);
      spy.emit = (t, p) => {
        emitted.push({ topic: t, payload: p });
        real(t, p);
      };
      await projectRecord(
        {
          recordId: "o",
          kind: "own-doors",
          key: "self",
          version: 1,
          setAt: 1,
          body: { doors: [ownDoor(1, "me-new")] } as never,
        },
        ME,
        {} as never,
        tx,
        "laid",
      );
    });
    // MUTATION (not raised): a secondary's own copies wait for good after the primary mints.
    expect(emitted).toContainEqual({ topic: DOORS_CHANGED, payload: { userId: ME } });
  });

  it("the restored intro door of the old device is minted again and the directory republished", async () => {
    await seed(bob());
    await put("intro", "self", {
      door_id: hex(0x1d),
      token: "intro-old.mac",
      expires_min: NOW_MIN + 7 * 24 * 60,
      issued_by_device: "me-old",
    });
    // MUTATION (the issuer not judged): "current" — the directory names a dead door for a week.
    expect(await keeper().rotateIntroIfDue()).toBe("rotated");
    expect(minted).toHaveLength(1);
    expect(republished).toBe(1);
    expect(await readContactLike("intro")).toMatchObject({ issued_by_device: "me-new" });
    expect(await keeper().rotateIntroIfDue()).toBe("current");
  });
});

async function readContactLike(kind: string): Promise<unknown> {
  const row = f.raw
    .prepare(`SELECT body FROM account_records_local WHERE kind = ? AND key = 'self'`)
    .get(kind) as { body: string };
  return JSON.parse(row.body);
}

describe("a reach the person asked for waits at the same gate as a request", () => {
  const notReadyKeeper = (calls: string[]) => ({
    doorReady: async () => {
      calls.push("doorReady");
      throw new DomainError(DOORS_NOT_READY);
    },
    reachNow: async (): Promise<ReachOutcome> => {
      calls.push("reachNow");
      return "reached";
    },
  });

  it("not ready: the reach ends DOORS_NOT_READY and nothing is reached", async () => {
    const calls: string[] = [];
    // MUTATION: no gate — the reach takes from an empty pool in the account's first seconds.
    await expect(reachWhenReady(notReadyKeeper(calls), "bob", null)).rejects.toEqual(
      expect.objectContaining({ code: DOORS_NOT_READY }),
    );
    expect(calls).toEqual(["doorReady"]);
  });

  it("ready: the reach goes on after the gate", async () => {
    const calls: string[] = [];
    const keeper = {
      doorReady: async () => void calls.push("doorReady"),
      reachNow: async (): Promise<ReachOutcome> => {
        calls.push("reachNow");
        return "handed-over";
      },
    };
    expect(await reachWhenReady(keeper, "bob", null)).toBe("handed-over");
    expect(calls).toEqual(["doorReady", "reachNow"]);
  });

  it("the unblock's reach and the reconnect both go through it", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: `keeper.reachNow(` called straight from either site.
    expect(root).toContain(
      "reach: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow)",
    );
    expect(root).toContain(
      "reconnect: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow)",
    );
    expect(root).not.toMatch(/keeper\.reachNow\(/);
  });
});
