/**
 * A ProfileDistribution over REAL SQLite (the local schema, the real
 * `ProfileKeyRepository`, the real `OutboxRepository`) with the network and the
 * pairwise crypto replaced by recorders.
 *
 * The recorders are the seams the service owns: who a roster lists, what was
 * published, which reads were asked for. Everything the service DECIDES — the
 * audience, which grants are owed, what is stored — runs against the database.
 */
import { generateProfileRootKey } from "@/data/crypto/v2/profileKeys";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import { ProfileKeyring } from "@/infrastructure/profile/ProfileKeyring";
import {
  ProfileDistribution,
  type MailSession,
} from "@/infrastructure/profile/ProfileDistribution";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import type { ProfileMailCarried, Relation, RelationOf } from "@/infrastructure/delivery/planeOf";
import type { InfraLifetime } from "@/infrastructure/infraLifetime";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import type { ProfileEscrow } from "@/infrastructure/profile/ProfileEscrow";
import { makeLanedTestDb, type LanedTestDb } from "./localDb";
import { fakeSealer } from "./profileFixture";

/**
 * The REAL LocalDb, laned: a call on the database from inside a transaction waits
 * for that very transaction, as on a device, so a spec that drives such a path hangs and fails
 * instead of passing on a helper that answers at once.
 */
export type HarnessDb = LanedTestDb;

export interface Harness {
  db: HarnessDb;
  keys: ProfileKeyRepository;
  outbox: OutboxRepository;
  dist: ProfileDistribution;
  /** The real own-device keyring over the same database; its server is `over.rpc`. */
  keyring: ProfileKeyring;
  /** Each time the root arrived on this device (the keyring read it asked for). */
  rootArrivals: string[];
  /** device ids each account lists (what `devicesOf` answers). */
  devices: Map<string, string[]>;
  /**
   * Change the devices an account lists. A roster that changed has a new version in
   * the table the reconcile reads, exactly as a refreshed one does on a device.
   */
  setDevices: (userId: string, deviceIds: string[]) => void;
  /** How many times the service asked for an account's devices. */
  devicesAsked: { count: number };
  /** Whether this device is the account's primary (the unasked pass runs only there). */
  primary: { value: boolean };
  /** Whether this device acts for its account (a roster member, its session bound). */
  acts: { value: boolean };
  /**
   * Accounts with no open door: the delivery plane holds none it would deposit through
   * (`hasDepositDoor` false), and `devicesOf` throws `no-open-door` for them.
   */
  doorless: Set<string>;
  /**
   * Accounts the delivery plane holds no door to while this device still HOLDS their verified
   * roster: `devicesOf` answers it (no refresh due), `hasDepositDoor` answers false, as
   * seen on a phone for some of its contacts.
   */
  noDepositDoor: Set<string>;
  /**
   * Accounts the scheduler holds a door to while their roster cannot be read through one (an
   * intro door, which a roster refresh never spends a token on): `devicesOf` throws
   * `no-open-door`, `hasDepositDoor` answers true.
   */
  unreadableDoor: Set<string>;
  /**
   * Whether this account's relations (its doors) are built: false is the state before admission,
   * where `depositDoor` answers `relations-not-wired`. `buildRelations()` sets it, settles who
   * waits (`relationsWired`) and tells the service, as CompositionRoot does.
   */
  relationsBuilt: { value: boolean };
  buildRelations: () => void;
  /** What `relationOf` answers per account: `account` unless set (a group co-member). */
  relations: Map<string, Relation>;
  /** What `wantRelationOf` answers where it differs from `relations` (a requested co-member). */
  wantRelations: Map<string, Relation>;
  /** Each `hasDepositDoor` question, in order: the account and the deposit type. */
  depositDoorAsked: Array<{ userId: string; type: string }>;
  /** a publish was queued by an eager rotation. */
  rotations: string[];
  profileReads: Array<{ ids: string[]; reason: string }>;
  emitted: Array<{ topic: string; payload?: unknown }>;
  /** Every pair code a sibling's own mail handed this device, with its server seq. */
  pairCodes: Array<{ code: string | null; seq: number }>;
  ownState: string[];
  /** The reason recorded beside each own state (`users.profile_lost_reason`). */
  ownStateReasons: Array<string | null>;
  /** Whether a publish is already pending (the test sets it after the first rotation). */
  pendingPublish: { value: boolean };
  incognito: { value: boolean };
  /** The pair code the enqueue reads: the code and the server seq it stood at. */
  pairCode: { value: { code: string; seq: number } };
  /** Each Ghost Trail read: whether it was handed the caller's transaction. */
  incognitoReads: { withTx: boolean }[];
  /**
   * The SQL of every statement made on the DATABASE (not on the `tx`) while a
   * transaction was open. Each one waits on that very transaction and holds the
   * write lane for the stall bound — on the laned database here
   * as on a device — so the spec that drives one fails; this list names it.
   */
  dbCallsInsideTx: string[];
  /** The delivery plane's profile deposits (`dm.control`), decoded from the row. */
  deposits: () => Array<{ type: string; recipientUserId: string; recipientDeviceId: string }>;
  /** The rows the outbox holds for profile mail, decoded. */
  mail: () => Array<{
    kind: string;
    recipientUserId: string;
    recipientDeviceId: string;
    profile: Record<string, unknown>;
  }>;
  /** The clock both services read; move `ms` to pass time. Starts at 2026-11-02T12:00:00Z. */
  clock: { ms: number };
  /** A fresh service over the SAME database: what a cold start builds. */
  newDist: () => ProfileDistribution;
  /** Await every job the service started. */
  settle: () => Promise<void>;
  /** Make this device hold a root at `epoch`. */
  giveRoot: (epoch?: number, version?: number) => Promise<Uint8Array>;
  session: (userId: string, deviceId: string) => MailSession;
}

export const SELF = "me";
export const SELF_DEVICE = "dev-me-1";

export async function makeHarness(
  over: {
    rpc?: (op: string, payload: unknown) => unknown;
    /** The profile-root escrow; none held unless a spec says so. */
    escrow?: Pick<ProfileEscrow, "open" | "settleOpeningKey">;
    /**
     * The stack's lifetime, as CompositionRoot hands it: the service's jobs run as its jobs
     * (`run`) and it acts while the lifetime is open (`isRunning`). Absent, jobs are the harness's.
     */
    lifetime?: InfraLifetime;
    /** The plane's decider the mail asks (the real `relationOf`); absent, `relations` answers. */
    relationOf?: RelationOf;
    /** Where a want goes (the real `wantRelationOf`); absent, `wantRelations` then `relations` answer. */
    wantRelationOf?: RelationOf;
    /** Whether account-plane profile mail is owed (the real `profileMailCarried`); absent, it is. */
    profileMailCarried?: ProfileMailCarried;
    /** Awaited before each `devicesOf` answers: a spec holds a pass mid-way with it. */
    devicesGate?: (userId: string) => Promise<void>;
    /** The database to run over (one with a read connection of its own); absent, a fresh one. */
    db?: LanedTestDb;
    /** The cards a public group's members left on the server; absent, the want alone. */
    groupCards?: { resolve: (ownerUserId: string, heldEpoch: number) => Promise<boolean> };
    /** Whether this account shows its card in a group; absent, no card is handed at admission. */
    /** Where work that should hold background time is handed (the lifecycle guard); absent, none. */
    holdBackgroundTime?: (name: string, work: Promise<void>) => void;
  } = {},
): Promise<Harness> {
  const dbCallsInsideTx: string[] = [];
  const db = guardTransactions(over.db ?? (await makeLanedTestDb()), dbCallsInsideTx);
  const keys = new ProfileKeyRepository(db, fakeSealer);
  const outbox = new OutboxRepository(db, SELF);
  const devices = new Map<string, string[]>();
  const devicesAsked = { count: 0 };
  const primary = { value: true };
  const acts = { value: true };
  const doorless = new Set<string>();
  const unreadableDoor = new Set<string>();
  const noDepositDoor = new Set<string>();
  const relationsBuilt = { value: true };
  const relationsWaiters: Array<(wired: boolean) => void> = [];
  const relations = new Map<string, Relation>();
  const wantRelations = new Map<string, Relation>();
  const depositDoorAsked: Array<{ userId: string; type: string }> = [];
  let rosterVersion = 0;
  const rotations: string[] = [];
  const profileReads: Harness["profileReads"] = [];
  const emitted: Harness["emitted"] = [];
  const pairCodes: Harness["pairCodes"] = [];
  const ownState: string[] = [];
  const ownStateReasons: Array<string | null> = [];
  const pendingPublish = { value: false };
  const incognito = { value: false };
  const pairCode = { value: { code: "", seq: 0 } };
  const incognitoReads: { withTx: boolean }[] = [];
  const jobs: Array<Promise<void>> = [];
  const clock = { ms: Date.parse("2026-11-02T12:00:00.000Z") };
  const rootArrivals: string[] = [];
  const profileSync = {
    request: (ids: readonly string[], reason: string) => {
      profileReads.push({ ids: [...ids], reason });
    },
    requestBare: () => void profileReads.push({ ids: [], reason: "bare" }),
  };
  const keyring = new ProfileKeyring({
    selfUserId: () => SELF,
    acts: () => true,
    rpc: {
      invoke: (async (op: string, payload: unknown) =>
        over.rpc ? over.rpc(op, payload) : { profiles: [] }) as never,
    },
    db,
    keys,
    outbox,
    profileSync: profileSync as never,
    snapshots: { listLocal: async () => [], apply: async () => 0 },
    setUnreadable: async () => undefined,
    keyringNone: async () => undefined,
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(err => onFailure(err)));
    },
    isRunning: () => true,
    now: () => clock.ms,
  });

  // The service a delivery-plane enqueue forgets a moot grant through (`forgetGrant`).
  let current: ProfileDistribution | null = null;
  const buildDist = () =>
    (current = new ProfileDistribution({
      selfUserId: () => SELF,
      acts: () => acts.value,
      selfDeviceId: async () => SELF_DEVICE,
      db,
      keys,
      isPrimaryDevice: async () => primary.value,
      depositDoor: async (userId, type) => {
        depositDoorAsked.push({ userId, type });
        if (!relationsBuilt.value) return "relations-not-wired";
        return doorless.has(userId) || noDepositDoor.has(userId) ? "none" : "open";
      },
      relationsWired: () =>
        relationsBuilt.value
          ? Promise.resolve(true)
          : new Promise<boolean>(resolve => relationsWaiters.push(resolve)),
      // A recipient is a group co-member, not a contact, unless a spec says otherwise
      // (`relations`): the account plane's device mail. A `delivery` one is a
      // `dm.control` deposit, its bytes made here from the enqueue's transaction, as
      // CompositionRoot does, sealed under a stand-in for this device's own seal.
      mail: {
        outbox,
        relationOf: over.relationOf ?? (async userId => relations.get(userId) ?? "account"),
        profileMailCarried: over.profileMailCarried ?? (async () => true),
        wantRelationOf:
          over.wantRelationOf ??
          over.relationOf ??
          (async userId => wantRelations.get(userId) ?? relations.get(userId) ?? "account"),
        ownSeal: {
          seal: async b => `own:${Buffer.from(b).toString("base64")}`,
        },
        readsIn: tx => ({
          selfUserId: SELF,
          selfDeviceId: async () => SELF_DEVICE,
          ownKey: () => keys.getOwn(SELF, tx),
          audienceOf: async userId => (await readAudience(tx, SELF, [userId])).get(userId) ?? null,
          pairCode: async () => pairCode.value,
          isIncognito: async () => incognito.value,
        }),
        forgetGrant: async (req, tx) => {
          if (!current) throw new Error("harness: no service to forget the grant through");
          await current.forgetGrant(req, tx);
        },
      },
      outbox,
      directCrypto: {
        devicesOf: async userId => {
          devicesAsked.count += 1;
          await over.devicesGate?.(userId);
          if (doorless.has(userId) || unreadableDoor.has(userId)) {
            throw new NoSharedConversationError(userId, "no-open-door");
          }
          return (devices.get(userId) ?? []).map(deviceId => ({ userId, deviceId })) as never;
        },
      },
      rpc: {
        invoke: (async (op: string, payload: unknown) =>
          over.rpc ? over.rpc(op, payload) : { profiles: [] }) as never,
      },
      profileSync: profileSync as never,
      queueKeyring: async tx => {
        await keyring.queuePublish(tx);
      },
      handover: new OwnHandoverRepository(db),
      // The group log's debt is not this harness's: own-handover.test.ts holds it.
      siblingHandoverRefused: async () => "owed",
      onSiblingAsked: async () => false,
      onRootArrived: () => void rootArrivals.push("root"),
      ...(over.groupCards ? { groupCards: over.groupCards } : {}),
      queueRotation: async userId => void rotations.push(userId),
      hasPendingPublish: async () => pendingPublish.value,
      isIncognito: async (_userId, tx) => {
        incognitoReads.push({ withTx: tx !== undefined });
        return incognito.value;
      },
      storePairCode: async (code, seq) => {
        pairCodes.push({ code, seq });
        return { outcome: "applied" as const, heldSeq: null };
      },
      markOwnState: async (_u, state, reason) => {
        ownState.push(state);
        ownStateReasons.push(reason);
      },
      escrow: over.escrow ?? {
        open: async () => ({ kind: "escrow-no-opening-key" }),
        settleOpeningKey: async () => undefined,
      },
      emit: (topic, payload) => void emitted.push({ topic, payload }),
      run: (label, work, onFailure) => {
        if (over.lifetime) over.lifetime.run(label, work, onFailure);
        else jobs.push(work().catch(err => onFailure(err)));
      },
      isRunning: () => !over.lifetime?.closing,
      now: () => clock.ms,
      ...(over.holdBackgroundTime ? { holdBackgroundTime: over.holdBackgroundTime } : {}),
    }));
  const dist = buildDist();

  return {
    clock,
    newDist: buildDist,
    db,
    keys,
    outbox,
    dist,
    keyring,
    rootArrivals,
    devices,
    devicesAsked,
    primary,
    acts,
    doorless,
    unreadableDoor,
    noDepositDoor,
    relationsBuilt,
    buildRelations: () => {
      relationsBuilt.value = true;
      for (const settle of relationsWaiters.splice(0)) settle(true);
      current?.relationsWired();
    },
    relations,
    wantRelations,
    depositDoorAsked,
    setDevices: (userId, deviceIds) => {
      devices.set(userId, deviceIds);
      rosterVersion += 1;
      db.raw
        .prepare(
          `INSERT INTO peer_rosters (peer_user_id, roster_version, roster_blob, account_sig, expires_at, fetched_at, announced_version)
           VALUES (?, ?, 'b', 's', 't', 't', ?)
           ON CONFLICT(peer_user_id) DO UPDATE SET roster_version = excluded.roster_version, announced_version = excluded.announced_version`,
        )
        .run(userId, rosterVersion, rosterVersion);
    },
    rotations,
    profileReads,
    emitted,
    pairCodes,
    ownState,
    ownStateReasons,
    pendingPublish,
    incognito,
    pairCode,
    incognitoReads,
    dbCallsInsideTx,
    deposits: () =>
      (
        db.raw
          .prepare(`SELECT payload FROM outbox WHERE op = 'dm.control' ORDER BY enqueued_at, rowid`)
          .all() as Array<{ payload: string }>
      ).map(r => {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        return {
          type: p.type as string,
          recipientUserId: p.peer_user_id as string,
          recipientDeviceId: p.to_device_id as string,
        };
      }),
    mail: () =>
      (
        db.raw
          .prepare(
            `SELECT payload FROM outbox WHERE op = 'device-mail.send' ORDER BY enqueued_at, rowid`,
          )
          .all() as Array<{ payload: string }>
      ).map(r => {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        return {
          kind: p.kind as string,
          recipientUserId: p.recipient_user_id as string,
          recipientDeviceId: p.recipient_device_id as string,
          profile: p.profile as Record<string, unknown>,
        };
      }),
    settle: async () => {
      await over.lifetime?.idle();
      while (jobs.length > 0) await jobs.shift();
    },
    giveRoot: async (epoch = 1, version = 0) => {
      const root = generateProfileRootKey();
      await db.runInTransaction(tx =>
        keys.saveOwn({ userId: SELF, epoch, root, version, dirty: false }, tx),
      );
      return root;
    },
    session: (userId, deviceId) => ({ userId, deviceId }),
  };
}

/**
 * The test database with a note of every call on it while a transaction is open:
 * a call on `db` from inside `runInTransaction` is the hang the write lane makes
 * of it (the rule: "inside a transaction, only `tx`") — here too, since the
 * database is the laned LocalDb; the note says WHICH statement it was.
 */
function guardTransactions(db: HarnessDb, calls: string[]): HarnessDb {
  let open = 0;
  const note =
    <A extends unknown[], R>(fn: (sql: string, ...rest: A) => R) =>
    (sql: string, ...rest: A): R => {
      if (open > 0) calls.push(sql);
      return fn(sql, ...rest);
    };
  return {
    ...db,
    execute: note(db.execute) as HarnessDb["execute"],
    get: note(db.get) as HarnessDb["get"],
    getAll: note(db.getAll) as HarnessDb["getAll"],
    getFresh: note(db.getFresh) as HarnessDb["getFresh"],
    getAllFresh: note(db.getAllFresh) as HarnessDb["getAllFresh"],
    runInTransaction: (async (fn: Parameters<HarnessDb["runInTransaction"]>[0]) => {
      open += 1;
      try {
        return await db.runInTransaction(fn);
      } finally {
        open -= 1;
      }
    }) as HarnessDb["runInTransaction"],
  };
}

let seq = 0;
export function conversation(
  h: Harness,
  id: string,
  type: "DIRECT" | "GROUP" | "CHANNEL",
  createdBy: string,
  over: { isPublic?: boolean; cryptoModel?: string; status?: string } = {},
): void {
  h.db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, crypto_model, status)
       VALUES (?, ?, ?, 't', 't', ?, ?, ?)`,
    )
    .run(
      id,
      type,
      createdBy,
      over.isPublic ? 1 : 0,
      over.cryptoModel ?? "sender-keys",
      over.status ?? "ACTIVE",
    );
}

export function member(
  h: Harness,
  conv: string,
  user: string,
  status: string | null = "ACCEPTED",
  left = false,
): void {
  h.db.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at)
       VALUES (?, ?, ?, ?, 't', ?)`,
    )
    .run(`pp${++seq}`, conv, user, status, left ? "t" : null);
}

export function block(h: Harness, blocker: string, blocked: string): void {
  h.db.raw
    .prepare(
      `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at) VALUES (?, ?, 't')`,
    )
    .run(blocker, blocked);
}
