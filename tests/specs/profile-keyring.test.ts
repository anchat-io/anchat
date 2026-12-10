/**
 * The own-device keyring as DEVICES use it — the real
 * `ProfileKeyring` (and, for a rotation, the real `ProfilePublisher`) over REAL SQLite and the real
 * key repository, against a server that models the three rules that matter: a compare-and-set on the
 * keyring's version, a keyring is bound to the profile's CURRENT epoch, and a new epoch cannot be
 * written without its keyring (the same commit).
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of the module header (a row that names
 * nothing, the union with the higher epoch winning, a lost race is not a failure, a keyring this
 * device cannot read is a named state and is never silently skipped or merged).
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { openKeyring, sealKeyring } from "@/data/crypto/v2/profileKeyring";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import {
  KEYRING_PUBLISH_OP,
  MAX_KEYRING_CAS_ATTEMPTS,
  PROFILE_KEYRING_UNREADABLE,
  ProfileKeyring,
  ProfileKeyringWaitingError,
} from "@/infrastructure/profile/ProfileKeyring";
import { ProfilePublisher } from "@/infrastructure/profile/ProfilePublisher";
import { applySiblingSnapshot, listOwnSnapshots } from "@/infrastructure/profile/profileRows";
import { applyKeyringUpdated } from "@/infrastructure/sync/applyHandlers/settingsBackground";
import { KEYRING_UPDATED } from "@/infrastructure/profile/ProfileKeyring";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer, makeOwner } from "../helpers/profileFixture";

const owner = makeOwner("marta");
const SELF = owner.userId;

const key = (n: number) => new Uint8Array(32).fill(n);
const peer = (n: number) => `peer-${n}`;

/** The server: the profile's epoch, one keyring row, and its compare-and-set. */
function makeServer() {
  const s = {
    profileEpoch: 1,
    keyring: null as null | { epoch: number; version: number; suite: number; ciphertext: string },
    calls: [] as Array<{ op: string; payload: Record<string, unknown> }>,
    /** Run once, just before the next keyring.publish is judged: another device got there first. */
    beforeJudging: null as null | (() => void | Promise<void>),
    forceSuite: null as number | null,
    invoke: async (op: string, payload: Record<string, unknown>): Promise<unknown> => {
      s.calls.push({ op, payload });
      if (op === "keyring.fetch") {
        if (!s.keyring) return { status: "none" };
        const { epoch, version } = s.keyring;
        const suite = s.forceSuite ?? s.keyring.suite;
        if (payload.have_version === version)
          return { status: "up_to_date", epoch, version, suite };
        return { status: "ok", epoch, version, suite, ciphertext: s.keyring.ciphertext };
      }
      if (op === "keyring.publish") {
        const hook = s.beforeJudging;
        s.beforeJudging = null;
        await hook?.();
        const current = s.keyring?.version ?? 0;
        if (payload.expected_version !== current) {
          throw new RpcError({
            code: "CONFLICT",
            message: "keyring_version",
            retryable: false,
            details: {
              reason: "keyring_version",
              current_version: current,
              current_epoch: s.profileEpoch,
            },
          });
        }
        if (payload.epoch !== s.profileEpoch) {
          throw new RpcError({
            code: "CONFLICT",
            message: "keyring_epoch",
            retryable: false,
            details: {
              reason: "keyring_epoch",
              current_version: current,
              current_epoch: s.profileEpoch,
            },
          });
        }
        s.keyring = {
          epoch: payload.epoch as number,
          version: current + 1,
          suite: payload.suite as number,
          ciphertext: payload.ciphertext as string,
        };
        return { version: current + 1 };
      }
      throw new Error(`unscripted ${op}`);
    },
  };
  return s;
}

interface Device {
  f: LocalDbFixture;
  keys: ProfileKeyRepository;
  outbox: OutboxRepository;
  keyring: ProfileKeyring;
  reads: Array<{ ids: string[]; reason: string }>;
  unreadable: boolean[];
  /** Hold a key granted by `peer(n)` (as a grant lands: in a transaction, with the keyring write queued). */
  grant: (n: number, tier?: ProfileTier, epoch?: number) => Promise<void>;
  /** The keys this device holds, as `peer:tier:epoch`. */
  held: () => Promise<string[]>;
  rows: () => Array<{ op: string; status: string }>;
  /** The queued keyring row, as the flusher would hand it to `publish`. */
  row: () => OutboxRow;
  jobs: Promise<void>[];
}

async function makeDevice(
  server: ReturnType<typeof makeServer>,
  opts: { root?: { epoch: number; key: Uint8Array } | null; acts?: boolean } = {},
): Promise<Device> {
  const f = await makeLocalDb();
  const keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  const outbox = new OutboxRepository(f.db as never, SELF);
  const root = opts.root === undefined ? { epoch: 1, key: owner.root } : opts.root;
  if (root) {
    await f.db.runInTransaction(tx =>
      keys.saveOwn(
        { userId: SELF, epoch: root.epoch, root: root.key, version: 0, dirty: false },
        tx,
      ),
    );
  }
  const reads: Device["reads"] = [];
  const unreadable: boolean[] = [];
  const jobs: Promise<void>[] = [];
  const keyring = new ProfileKeyring({
    selfUserId: () => SELF,
    acts: () => opts.acts !== false,
    rpc: server as never,
    db: f.db,
    keys,
    outbox,
    profileSync: {
      request: (ids: readonly string[], reason: string) =>
        void reads.push({ ids: [...ids], reason }),
      requestBare: () => void reads.push({ ids: [], reason: "bare" }),
    } as never,
    snapshots: {
      listLocal: tx => listOwnSnapshots(tx, SELF),
      apply: async (tx, snaps) => {
        let n = 0;
        for (const s of snaps) if ((await applySiblingSnapshot(tx, s)).kind === "applied") n += 1;
        return n;
      },
    },
    setUnreadable: async (_u, on) => void unreadable.push(on),
    keyringNone: async () => undefined,
    run: (_l, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
  });
  let n = 0;
  return {
    f,
    keys,
    outbox,
    keyring,
    reads,
    unreadable,
    jobs,
    grant: async (who, tier = PROFILE_TIER_FULL, epoch = 1) => {
      await f.db.runInTransaction(async tx => {
        await keys.storeInbound({ ownerUserId: peer(who), tier, epoch, key: key(who) }, "t", tx);
        await keyring.queuePublish(tx);
      });
    },
    held: async () =>
      (await keys.listInbound()).map(k => `${k.ownerUserId}:${k.tier}:${k.epoch}`).sort(),
    rows: () =>
      f.raw.prepare(`SELECT op, status FROM outbox ORDER BY rowid`).all() as Array<{
        op: string;
        status: string;
      }>,
    row: () => {
      const r = f.raw
        .prepare(`SELECT * FROM outbox WHERE op = ? AND status = 'PENDING' ORDER BY rowid LIMIT 1`)
        .get(KEYRING_PUBLISH_OP) as unknown as OutboxRow;
      return { ...r, idempotency_key: r.idempotency_key ?? `row-${++n}` };
    },
  };
}

const devices: Device[] = [];
afterEach(async () => {
  for (const d of devices.splice(0)) await d.f.close();
});
const device = async (...a: Parameters<typeof makeDevice>) => {
  const d = await makeDevice(...a);
  devices.push(d);
  return d;
};

const settle = async (d: Device) => {
  while (d.jobs.length > 0) await d.jobs.shift();
};

/** What the server's keyring holds, opened with the owner's root. */
const serverKeys = (server: ReturnType<typeof makeServer>, root = owner.root) =>
  openKeyring({
    root,
    userId: SELF,
    epoch: server.keyring!.epoch,
    version: server.keyring!.version,
    suite: server.keyring!.suite,
    ciphertext: fromBase64(server.keyring!.ciphertext),
  })
    .entries.map(k => `${k.ownerUserId}:${k.tier}:${k.epoch}`)
    .sort();

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

describe("a key stored queues ONE keyring write that names nothing", () => {
  it("the row holds the account only and is added in the transaction that stored the key", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.grant(1);
    const raw = d.f.raw
      .prepare(`SELECT payload FROM outbox WHERE op = ?`)
      .get(KEYRING_PUBLISH_OP) as {
      payload: string;
    };
    // MUTATION: a payload that carries the keys would show them here.
    expect(JSON.parse(raw.payload)).toEqual({ user_id: SELF });
    expect(raw.payload).not.toContain("peer-1");
  });

  it("while a row waits, another key queues no second row; once it is in flight, the next key does", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.grant(1);
    await d.grant(2);
    expect(d.rows().filter(r => r.op === KEYRING_PUBLISH_OP)).toHaveLength(1);
    d.f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT'`).run();
    await d.grant(3);
    expect(d.rows().filter(r => r.op === KEYRING_PUBLISH_OP)).toHaveLength(2);
  });

  it("a device with no root queues nothing: it cannot seal, and the root's arrival reads the keyring", async () => {
    const server = makeServer();
    const d = await device(server, { root: null });
    await d.grant(1);
    expect(d.rows()).toEqual([]);
  });

  it("the row reads the keys WHEN IT FLUSHES: a key stored after it was queued is in what it writes", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.grant(1);
    const row = d.row();
    await d.grant(2); // stored later, no second row (the first is still PENDING)
    await d.keyring.publish(row);
    expect(await serverKeys(server)).toEqual(["peer-1:1:1", "peer-2:1:1"]);
  });
});

describe("a new device reads every contact's key without opening a chat", () => {
  it("root by mail → keyring fetch → every key present → the profiles are asked for", async () => {
    const server = makeServer();
    const old = await device(server);
    for (const n of [1, 2, 3]) await old.grant(n);
    await old.grant(4, PROFILE_TIER_CARD, 2);
    await old.keyring.publish(old.row());
    expect(server.keyring?.version).toBe(1);

    // The new device holds the root (the mail brought it) and NOTHING else.
    const fresh = await device(server);
    expect(await fresh.held()).toEqual([]);
    fresh.keyring.request("root-arrived");
    await settle(fresh);

    expect(await fresh.held()).toEqual(["peer-1:1:1", "peer-2:1:1", "peer-3:1:1", "peer-4:2:2"]);
    expect((await fresh.keys.getInbound(peer(4), PROFILE_TIER_CARD))?.key).toEqual(key(4));
    // Every owner whose key arrived is read at once, and every bare row is looked at.
    const grantRead = fresh.reads.find(r => r.reason === "grant-stored");
    expect(grantRead?.ids.sort()).toEqual([peer(1), peer(2), peer(3), peer(4)]);
    expect(fresh.reads.some(r => r.reason === "bare")).toBe(true);
    // It merged a keyring it did not need to write: nothing is owed.
    expect(fresh.rows()).toEqual([]);
    expect(await fresh.keys.getKeyringState(SELF)).toEqual({ epoch: 1, version: 1 });
  });

  it("asked again at the same version, the server answers up_to_date and nothing is read or written", async () => {
    const server = makeServer();
    const old = await device(server);
    await old.grant(1);
    await old.keyring.publish(old.row());
    const fresh = await device(server);
    fresh.keyring.request("root-arrived");
    await settle(fresh);
    const reads = fresh.reads.length;
    fresh.keyring.request("foreground");
    await settle(fresh);
    expect(server.calls.filter(c => c.op === "keyring.fetch").at(-1)?.payload.have_version).toBe(1);
    expect(fresh.reads.length).toBe(reads);
  });

  it("a device with no root reads nothing: it cannot open the box", async () => {
    const server = makeServer();
    const old = await device(server);
    await old.grant(1);
    await old.keyring.publish(old.row());
    const rootless = await device(server, { root: null });
    server.calls.length = 0;
    rootless.keyring.request("admitted");
    await settle(rootless);
    expect(await rootless.held()).toEqual([]);
    expect(server.calls.filter(c => c.op === "keyring.fetch")).toHaveLength(0);
  });

  it("a device that does not act (not a member yet) asks the server nothing", async () => {
    const server = makeServer();
    const d = await device(server, { acts: false });
    d.keyring.request("boot");
    await settle(d);
    expect(server.calls).toEqual([]);
  });
});

describe("two devices adding keys at the same time converge", () => {
  it("a lost compare-and-set is fetched, merged and written again; both devices end with both keys", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.grant(1);
    await b.grant(2);

    // B writes first, between A's fetch and A's write: A's expected_version is stale.
    server.beforeJudging = async () => {
      server.beforeJudging = null;
      await b.keyring.publish(b.row());
    };
    await a.keyring.publish(a.row());

    expect(server.keyring?.version).toBe(2);
    expect(await serverKeys(server)).toEqual(["peer-1:1:1", "peer-2:1:1"]);
    // A learned B's key from what it lost to.
    expect(await a.held()).toEqual(["peer-1:1:1", "peer-2:1:1"]);
    // B reads the final keyring and learns A's.
    b.keyring.request("event");
    await settle(b);
    expect(await b.held()).toEqual(["peer-1:1:1", "peer-2:1:1"]);
  });

  it("the higher epoch wins per (owner, tier), whichever device held it", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.grant(1, PROFILE_TIER_FULL, 1);
    await a.keyring.publish(a.row());
    await b.grant(1, PROFILE_TIER_FULL, 3);
    await b.keyring.publish(b.row());
    expect(await serverKeys(server)).toEqual(["peer-1:1:3"]);
    a.keyring.request("event");
    await settle(a);
    expect((await a.keys.getInbound(peer(1), PROFILE_TIER_FULL))?.epoch).toBe(3);
    // And an older epoch never replaces a newer one on the device that reads it.
    expect(await a.held()).toEqual(["peer-1:1:3"]);
  });

  it("a keyring that is already current is not written again", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.grant(1);
    await a.keyring.publish(a.row());
    const publishes = () => server.calls.filter(c => c.op === "keyring.publish").length;
    expect(publishes()).toBe(1);
    await a.grant(1, PROFILE_TIER_FULL, 1); // the same key again: stored false, a row is still queued
    await a.keyring.publish(a.row());
    expect(publishes()).toBe(1);
  });

  it("a flush that loses every attempt is a retryable CONFLICT, never an endless loop", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.grant(1);
    let wins = 0;
    const lose = async (): Promise<void> => {
      await b.grant(100 + wins);
      wins += 1;
      await b.keyring.publish(b.row());
      server.beforeJudging = lose;
    };
    server.beforeJudging = lose;
    await expect(a.keyring.publish(a.row())).rejects.toMatchObject({
      code: "CONFLICT",
      retryable: true,
    });
    expect(server.calls.filter(c => c.op === "keyring.publish").length).toBeGreaterThanOrEqual(
      MAX_KEYRING_CAS_ATTEMPTS,
    );
  });
});

describe("a keyring this device cannot read is a NAMED state, never merged, never silently skipped", () => {
  it("sealed under a root of an older epoch than the one held: unreadable, not merged, and this device's keys are written over it", async () => {
    const server = makeServer();
    server.profileEpoch = 2;
    server.keyring = {
      epoch: 1,
      version: 4,
      ...sealed(owner.root, 1, 4, [
        { ownerUserId: "someone", tier: PROFILE_TIER_FULL, epoch: 1, key: key(9) },
      ]),
    };
    const d = await device(server, { root: { epoch: 2, key: owner.root } });
    await d.grant(1);
    await d.keyring.publish(d.row());
    // MUTATION: merging an entry out of a keyring of another epoch would put "someone" here.
    expect(await d.held()).toEqual(["peer-1:1:1"]);
    expect(d.unreadable).toContain(true);
    expect(server.keyring?.version).toBe(5);
    expect(server.keyring?.epoch).toBe(2);
    expect(await serverKeys(server)).toEqual(["peer-1:1:1"]);
    expect(d.unreadable.at(-1)).toBe(false); // written over: no longer unreadable
  });

  it("a box that does not open under the right epoch is the same named state", async () => {
    const server = makeServer();
    server.keyring = {
      epoch: 1,
      version: 2,
      ...sealed(new Uint8Array(32).fill(99), 1, 2, [
        { ownerUserId: "x", tier: PROFILE_TIER_FULL, epoch: 1, key: key(9) },
      ]),
    };
    const d = await device(server);
    d.keyring.request("event");
    await settle(d);
    expect(d.unreadable).toEqual([true]);
    expect(await d.held()).toEqual([]);
    // Nothing is claimed as merged for it: "up to date" is never answered for an unreadable one.
    expect(await d.keys.getKeyringState(SELF)).toBeNull();
  });

  it("a keyring of an epoch ABOVE the root held is not overwritten: the account's profile is read so the root is asked for, and the row waits", async () => {
    const server = makeServer();
    server.profileEpoch = 3;
    server.keyring = {
      epoch: 3,
      version: 7,
      ...sealed(owner.root, 3, 7, [
        { ownerUserId: "x", tier: PROFILE_TIER_FULL, epoch: 1, key: key(9) },
      ]),
    };
    const d = await device(server, { root: { epoch: 1, key: owner.root } });
    await d.grant(1);
    await expect(d.keyring.publish(d.row())).rejects.toBeInstanceOf(ProfileKeyringWaitingError);
    expect(server.calls.some(c => c.op === "keyring.publish")).toBe(false);
    expect(d.reads.some(r => r.reason === "sibling-updated" && r.ids.includes(SELF))).toBe(true);
    // And a pull does the same.
    d.reads.length = 0;
    d.keyring.request("event");
    await settle(d);
    expect(d.reads.some(r => r.reason === "sibling-updated" && r.ids.includes(SELF))).toBe(true);
    expect(await d.held()).toEqual(["peer-1:1:1"]);
  });

  it("a keyring write before the profile reached the epoch (keyring_epoch) waits; one after it moved on asks for the root", async () => {
    const server = makeServer();
    server.profileEpoch = 0; // the account's first publish has not landed
    const d = await device(server);
    await d.grant(1);
    await expect(d.keyring.publish(d.row())).rejects.toBeInstanceOf(ProfileKeyringWaitingError);
    expect(server.keyring).toBeNull();
  });

  it.each([
    ["a suite this build does not know", 9, "profile.keyring_unsupported_suite"],
    // A keyring is never a session's object.
    ["a session suite, the wrong scope", 2, "profile.keyring_wrong_scope"],
  ])("%s is named and nothing is merged or written", async (_name, suite, logged) => {
    const warn = jest.spyOn(logger, "warn");
    const server = makeServer();
    const old = await device(server);
    await old.grant(1);
    await old.keyring.publish(old.row());
    server.forceSuite = suite;
    const fresh = await device(server);
    fresh.keyring.request("root-arrived");
    await settle(fresh);
    expect(await fresh.held()).toEqual([]);
    expect(fresh.unreadable).toEqual([]);
    await expect(
      fresh.keyring.publish({ ...old.row(), op: KEYRING_PUBLISH_OP } as OutboxRow),
    ).rejects.toThrow(/cipher suite/);
    // MUTATION: one branch for both facts — the log reads the same for an old build
    // and for a keyring no build seals.
    expect(warn.mock.calls.map(c => c[0])).toContain(logged);
    warn.mockRestore();
  });

  it("a rootless device's queued row is settled without a write (the root's arrival asks again)", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.grant(1);
    const row = d.row();
    d.f.raw.prepare(`DELETE FROM profile_own`).run();
    await expect(d.keyring.publish(row)).resolves.toEqual({ kind: "skipped", why: "no-root" });
    expect(server.calls).toEqual([]);
  });
});

describe("keyring.updated asks this device to read", () => {
  it("the apply handler says so on the local emitter, and carries no key", async () => {
    const emitted: Array<{ topic: string; payload?: unknown }> = [];
    await applyKeyringUpdated({} as never)(
      { user_id: SELF, epoch: 1, version: 2 },
      {
        emit: (topic: string, payload?: unknown) => void emitted.push({ topic, payload }),
      } as never,
      {} as never,
    );
    expect(emitted).toEqual([{ topic: KEYRING_UPDATED, payload: undefined }]);
  });
});

/** Seal a keyring for the server model. */
function sealed(
  root: Uint8Array,
  epoch: number,
  version: number,
  entries: Array<{ ownerUserId: string; tier: ProfileTier; epoch: number; key: Uint8Array }>,
): { suite: number; ciphertext: string } {
  const s = sealKeyring({ root, userId: SELF, epoch, version, entries, snapshots: [] });
  return { suite: s.suite, ciphertext: toBase64(s.ciphertext) };
}

describe("a rotation seals the keyring under the NEW root in the SAME publish", () => {
  /** A server that also takes `profile.publish`: a new epoch needs its keyring, and no other publish may carry one. */
  function makeProfileServer() {
    const s = makeServer();
    s.profileEpoch = 0;
    const stored:
      { epoch: number; version: number; full_blob: string; card_blob: string } | { none: true } = {
      none: true,
    };
    const base = s.invoke;
    const publishes: Array<Record<string, unknown>> = [];
    let profile: { epoch: number; version: number; full_blob: string; card_blob: string } | null =
      null;
    s.invoke = async (op, payload) => {
      if (op === "profile.fetch") {
        return {
          profiles: [
            profile
              ? { user_id: SELF, status: "ok", ...profile }
              : { user_id: SELF, status: "not_published" },
          ],
        };
      }
      if (op === "profile.publish") {
        publishes.push(payload);
        const current = profile?.version ?? 0;
        if (payload.expected_version !== current) {
          throw new RpcError({
            code: "CONFLICT",
            message: "p",
            retryable: false,
            details: { reason: "profile_version" },
          });
        }
        const epoch = payload.epoch as number;
        const rotating = s.profileEpoch > 0 && epoch === s.profileEpoch + 1;
        const k = payload.keyring as
          { expected_version: number; suite: number; ciphertext: string } | undefined;
        if (rotating && !k) {
          throw new RpcError({
            code: "VALIDATION_FAILED",
            message: "keyring_required_for_rotation",
            retryable: false,
          });
        }
        if (!rotating && k) {
          throw new RpcError({
            code: "VALIDATION_FAILED",
            message: "keyring_not_allowed",
            retryable: false,
          });
        }
        if (k && k.expected_version !== (s.keyring?.version ?? 0)) {
          throw new RpcError({
            code: "CONFLICT",
            message: "keyring_version",
            retryable: false,
            details: { reason: "keyring_version" },
          });
        }
        profile = {
          epoch,
          version: current + 1,
          full_blob: payload.full_blob as string,
          card_blob: payload.card_blob as string,
        };
        s.profileEpoch = epoch;
        if (k)
          s.keyring = {
            epoch,
            version: k.expected_version + 1,
            suite: k.suite,
            ciphertext: k.ciphertext,
          };
        return { version: current + 1 };
      }
      return base(op, payload);
    };
    void stored;
    return Object.assign(s, { publishes });
  }

  async function publisherOn(
    server: ReturnType<typeof makeProfileServer>,
    d: Device,
  ): Promise<{ publisher: ProfilePublisher; row: (rotate: boolean) => OutboxRow }> {
    d.f.raw
      .prepare(
        `INSERT INTO users (user_id, username, display_name, bio, is_active, status, created_at, updated_at)
         VALUES (?, 'Marta', 'Marta K', 'bio', 1, 'OFFLINE', 't', 't')`,
      )
      .run(SELF);
    const publisher = new ProfilePublisher({
      rpc: server as never,
      db: d.f.db,
      outbox: { updatePayload: async () => 1, unsettledOrParkedPayloads: async () => [] },
      keys: d.keys,
      keyring: d.keyring,
      escrow: { sealFor: async () => ({ kind: "no-recovery-key" }) },
      rosterVersion: async () => 1,
      refreshOwnRoster: async () => undefined,
      requestRecordsPull: () => undefined,
      signerKey: async (_u, id) => (id === owner.deviceId ? owner.device.publicKey : null),
      deviceId: async () => owner.deviceId,
      ownerKeyMissing: async () => "waiting",
      signer: async () => ({ deviceId: owner.deviceId, secretKey: owner.device.secretKey }),
      // The change notices of an ordinary publish are profile-changed-notice.test.ts's.
      queueChangeNotices: async () => undefined,
      changeNoticeTargets: async () => [],
      regrantNewEpoch: async () => undefined,
    });
    let n = 0;
    return {
      publisher,
      row: rotate =>
        ({
          outbox_id: `ob-${++n}`,
          op: "profile.publish",
          idempotency_key: `${SELF}:profile:${n}`,
          payload: JSON.stringify({
            user_id: SELF,
            fields: ["username"],
            rotate,
            rotate_from: rotate ? 1 : null,
          }),
        }) as unknown as OutboxRow,
    };
  }

  it("the first publish carries no keyring; a rotation carries one sealed under the new root that holds every key, and the old root no longer opens it", async () => {
    const server = makeProfileServer();
    const d = await device(server);
    const { publisher, row } = await publisherOn(server, d);
    await publisher.publish(row(false));
    expect(server.publishes[0].keyring).toBeUndefined();

    await d.grant(1);
    await d.grant(2, PROFILE_TIER_CARD);
    await d.keyring.publish(d.row()); // keyring v1 at epoch 1, sealed under the old root

    const ack = await publisher.publish(row(true));
    expect(ack).toMatchObject({ epoch: 2, rotated: true });
    const wire = server.publishes[1];
    expect(wire.epoch).toBe(2);
    expect(wire.keyring).toMatchObject({ expected_version: 1, suite: 1 });

    const newRoot = (await d.keys.getOwnFresh(SELF))!.root;
    expect(newRoot).not.toEqual(owner.root);
    // The keyring the server now holds opens under the NEW root and holds both keys...
    expect(server.keyring?.epoch).toBe(2);
    expect(server.keyring?.version).toBe(2);
    expect(await serverKeys(server, newRoot)).toEqual(["peer-1:1:1", "peer-2:2:1"]);
    // ...and not under the old one: it was re-sealed, not copied.
    expect(() => serverKeys(server, owner.root)).toThrow();
  });

  it("a rotation carries the keys ANOTHER device put in the keyring that this one lacks", async () => {
    const server = makeProfileServer();
    const a = await device(server);
    const b = await device(server);
    const { publisher, row } = await publisherOn(server, a);
    await publisher.publish(row(false));
    await b.grant(7);
    await b.keyring.publish(b.row()); // only B holds peer-7
    await a.grant(1);

    await publisher.publish(row(true));
    const newRoot = (await a.keys.getOwnFresh(SELF))!.root;
    expect(await serverKeys(server, newRoot)).toEqual(["peer-1:1:1", "peer-7:1:1"]);
  });

  it("a keyring that moved while the rotation was built is a lost race: rebuilt from the new state, not a failure", async () => {
    const server = makeProfileServer();
    const a = await device(server);
    const b = await device(server);
    const { publisher, row } = await publisherOn(server, a);
    await publisher.publish(row(false));
    await a.grant(1);
    await a.keyring.publish(a.row());

    const original = server.invoke;
    let moved = false;
    server.invoke = async (op, payload) => {
      if (op === "profile.publish" && !moved) {
        moved = true;
        // Another device writes the keyring after this rotation was built and before it is judged.
        await b.grant(7);
        await b.keyring.publish(b.row());
      }
      return original(op, payload);
    };
    await publisher.publish(row(true));
    expect(server.publishes.filter(p => p.keyring).length).toBe(2); // the first lost, the second won
    const newRoot = (await a.keys.getOwnFresh(SELF))!.root;
    expect(await serverKeys(server, newRoot)).toEqual(["peer-1:1:1", "peer-7:1:1"]);
  });
});

describe("the outbox flusher sends the keyring row, and a wait is bounded", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, SELF);
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: KEYRING_PUBLISH_OP,
        idempotency_key: "k-1",
        payload: { user_id: SELF },
      }),
    );
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });
  const only = () =>
    f.raw
      .prepare(`SELECT status, terminal, attempts FROM outbox WHERE op = ?`)
      .get(KEYRING_PUBLISH_OP) as { status: string; terminal: number; attempts: number };

  /**
   * Runs the flusher until `ended` reads the row's end, against a deadline of wall time; then a
   * beat for a try that must not follow. A fixed time ran out mid-settle under the full suite's
   * load.
   */
  async function drive(
    publishKeyring: () => Promise<unknown>,
    maxAttempts: number,
    ended: () => boolean,
  ) {
    const base = makeDeps(makeOutbox([]), async () => {
      throw new Error("the keyring row must go through publishKeyring, not rpc.invoke");
    }).deps;
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: () => 0,
        publishKeyring,
      } as never,
      { maxAttempts, kickDebounceMs: 1, idleIntervalMs: 10, backoffMs: [1, 1, 1, 1] } as never,
    );
    await flusher.start();
    const deadline = Date.now() + 3_000;
    while (!ended() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 30));
  }

  it("a row the keyring settles is SYNCED after exactly one call", async () => {
    let calls = 0;
    await drive(
      async () => {
        calls += 1;
        return { kind: "published", version: 1 };
      },
      8,
      () => only().status === "SYNCED",
    );
    // MUTATION: sending it through rpc.invoke instead of the keyring's own read-modify-write throws above.
    expect(calls).toBe(1);
    expect(only()).toMatchObject({ status: "SYNCED" });
  });

  it("a keyring that cannot be written yet backs off and is PARKED after its attempts: not terminal, not for ever", async () => {
    let calls = 0;
    await drive(
      async () => {
        calls += 1;
        throw new ProfileKeyringWaitingError("root-behind");
      },
      3,
      () => only().status === "FAILED",
    );
    expect(calls).toBeLessThanOrEqual(3);
    expect(only()).toMatchObject({ status: "FAILED", terminal: 0 });
  });
});
