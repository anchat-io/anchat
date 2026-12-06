/**
 * The fuzz world of the group log: devices of real SQLite with
 * the real `GroupLogApplier`, `GroupLogBuilder`, `GroupLogReader`, `GroupLogWriter` and the real
 * `OutboxRepository`, writing to the TS double of the server (`groupLogDouble.ts`) in an order a
 * seeded plan controls, with lost answers, dropped requests, lost CAS rounds, parking and a rogue
 * admin's false checkpoint.
 *
 * STANDING IN (stated): the roster chain (`FakeRosters`: versions of a device list, each version a
 * fake link; the claim verifier checks the links against them, the device proof under the device's
 * key and the account key; recovery keys per account), the pair doors (`FakeDoors`: issued, held,
 * adopted, expired after 7 days, revoked), the DM-class deposit of controls (a world mailbox,
 * delivered through a live door), the token wallet (the double issues on demand), the invitation's
 * pairwise delivery (handed to the invitee's device directly), the boot (a revive of parked rows at
 * quiescence), the clock (one world clock), one device per account (`d1`; `d2` is its sibling on
 * the roster, revoked by a revocation).
 * IN THIS WORLD (P2b): `keys` entries (draws and revocations), slots and boxes (door and rejoin),
 * the way back after a full loss (rejoin boxes, `group.rejoin-request`, `rejoin`), the owner's root
 * entries (restate, forced admin key), notices and controls.
 * NOT IN THIS WORLD: sender keys, the group index, transfer, move.
 */

import { heldAccountSigner } from "./accountSigner";
import {
  ed25519PublicKey,
  ed25519Sign,
  glogRecoveryKeys,
  randomBytes,
  sha256,
} from "@/data/crypto/core";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { decodeDeviceProof, rejoinPubMessage, type BoxDoor } from "@/data/crypto/v2/glogMember";
import { keysClaimDeviceMessage, type RosterHead } from "@/data/crypto/v2/glogState";
import { GroupLogMemberKeys } from "@/infrastructure/grouplog/GroupLogMemberKeys";
import { GroupLogReach } from "@/infrastructure/grouplog/GroupLogReach";
import { GroupLogRuntime } from "@/infrastructure/grouplog/GroupLogRuntime";
import { readGroupLogControl } from "@/infrastructure/grouplog/control";
import type { GroupPeerPort, PeerDoorProof, RosterVerdict } from "@/infrastructure/grouplog/ports";
import { StoredOwnerKeys } from "@/infrastructure/grouplog/ownerKeys";
import type { Tx } from "@/infrastructure/db";
import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import {
  deriveAccountIdentity,
  type AccountIdentityKeyPair,
} from "@/data/crypto/v2/accountIdentity";
import { glogOwnerKeys } from "@/data/crypto/core";
import { encodeTierCert } from "@/data/crypto/v2/tierCert";
import { hexOf } from "@/data/crypto/v2/glogWire";
import type { Checkpoint } from "@/data/crypto/v2/glogState";
import type { GroupSettings } from "@/data/crypto/v2/groupStateV4";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import {
  GroupLogApplier,
  type GroupLogApplyReport,
  type KeysClaimRosterVerifier,
} from "@/infrastructure/grouplog/GroupLogApplier";
import { GroupLogBuilder, type GroupLogIntent } from "@/infrastructure/grouplog/GroupLogBuilder";
import { GroupLogReader } from "@/infrastructure/grouplog/GroupLogReader";
import {
  FREEZING_STATUSES,
  GroupLogStore,
  type LogStatus,
} from "@/infrastructure/grouplog/GroupLogStore";
import {
  enqueueGroupLogChange,
  GroupLogWriter,
  GROUP_LOG_APPEND_OP,
  type GroupLogFailure,
  type GroupLogRunOutcome,
} from "@/infrastructure/grouplog/GroupLogWriter";
import { GlogTransportError, type GlogTokenSource } from "@/infrastructure/grouplog/transport";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { cert, T0, TIER_KEY } from "./groupFixtures";
import { GroupLogDouble, TEST_GLOG_RECEIPT_PUB } from "./groupLogDouble";
import { makeTestDb, type TestDb } from "./sqlite";
import { plainOwnSeal } from "./ownSealDouble";

/** Long ids, so the no-ids scan cannot meet one by chance in ciphertext. */
export const USERS = ["own", "adm", "m1", "m2", "m3"] as const;
export type User = (typeof USERS)[number];
export const accountOf = (u: User): string =>
  `acct-${u}-${hexOf(sha256(new TextEncoder().encode(u))).slice(0, 20)}`;
export const CONV = "6d1c2b0e-3f4a-4b5c-8d9e-0a1b2c3d4e5f";

const ROSTER0: RosterHead = { version: 1, hash: new Uint8Array(32) };
/** A verifier that believes every claim (the oracle's; it judges the log, not the rosters). */
export const acceptAllClaims: KeysClaimRosterVerifier = {
  verify: c => ({
    ok: true,
    head: c.record.rosterHead,
    recoveryPub: null,
    deviceIds: [],
    shrank: false,
  }),
  verifyRoster: i => ({
    ok: true,
    head: i.rosterHead,
    recoveryPub: null,
    deviceIds: [],
    shrank: false,
  }),
};
void ROSTER0;

// ── the fake roster chain ───────────────────────────────────────────────────

const enc = (x: string): Uint8Array => new TextEncoder().encode(x);
export const deviceSeedOf = (u: User, d: string): Uint8Array =>
  sha256(enc(`anchat-glog-fuzz-dev:${u}:${d}`));
export const recoverySeedOf = (u: User): Uint8Array => sha256(enc(`anchat-glog-fuzz-R:${u}`));
const userOfAccount = (a: string): User | null => USERS.find(u => accountOf(u) === a) ?? null;

/** Records an account's roster head (account id, version, device ids) on one device. */
type SeenSink = (accountId: string, version: number, deviceIds: string[]) => void;

/** `own_roster_seen` as the own roster review records a head, on a test database. */
export function recordOwnRosterSeen(
  raw: { prepare(sql: string): { run(...args: never[]): unknown } },
  accountId: string,
  version: number,
  deviceIds: readonly string[],
): void {
  raw
    .prepare(
      `INSERT INTO own_roster_seen (user_id, roster_version, device_ids, seen_at) VALUES (?, ?, ?, '')
       ON CONFLICT(user_id) DO UPDATE SET roster_version = excluded.roster_version,
         device_ids = excluded.device_ids`,
    )
    .run(...([accountId, version, deviceIds.join(",")] as never[]));
}

export class FakeRosters {
  readonly history = new Map<User, string[][]>();
  constructor() {
    for (const u of USERS) this.history.set(u, [["d1", "d2"]]);
  }
  head(u: User): RosterHead {
    const v = this.history.get(u)!.length;
    return { version: v, hash: this.hashOf(u, v) };
  }
  hashOf(u: User, v: number): Uint8Array {
    return sha256(canonicalBytes(["fake-roster-hash", u, v, ...this.history.get(u)![v - 1]]));
  }
  devices(u: User): string[] {
    const h = this.history.get(u)!;
    return [...h[h.length - 1]].sort();
  }
  /** A new version (a revocation, a recovery): returns whether it shrank. */
  next(u: User, devices: string[]): void {
    this.history.get(u)!.push([...devices]);
    this.writeSeen(u);
  }
  /** Where each account's head is recorded as the review records it (`own_roster_seen`). */
  private readonly seen = new Map<User, SeenSink[]>();
  /**
   * `sink` records `u`'s head now, and every version after it (a sibling's follow
   * reads it). A sink of a device the world let go of records nothing (its database is closed).
   */
  mirrorSeen(u: User, sink: SeenSink): void {
    this.seen.set(u, [...(this.seen.get(u) ?? []), sink]);
    this.writeSeen(u);
  }
  private writeSeen(u: User): void {
    const v = this.history.get(u)!.length;
    for (const sink of this.seen.get(u) ?? []) sink(accountOf(u), v, this.devices(u));
  }
  linksSince(u: User, from: RosterHead | null): Uint8Array[] {
    const h = this.history.get(u)!;
    const out: Uint8Array[] = [];
    for (let v = from?.version ?? 1; v <= h.length; v++) {
      out.push(canonicalBytes(["fake-roster-link", u, v, ...h[v - 1]]));
    }
    return out;
  }
  recoveryPub(u: User): Uint8Array {
    return ed25519PublicKey(recoverySeedOf(u));
  }
  rejoinKey(u: User) {
    const k = glogRecoveryKeys(recoverySeedOf(u)).rejoinKem;
    const pub = { x25519: k.x25519Public, mlkem: k.mlkemPublic };
    return { pub, sig: ed25519Sign(recoverySeedOf(u), rejoinPubMessage(pub)), key: k };
  }
  /** The links as `rosterChain` would walk them: genuine versions, contiguous, ending at the claimed head. */
  judge(
    accountId: string,
    accountPublicKey: Uint8Array,
    links: Uint8Array[],
    head: RosterHead,
    previous: RosterHead | null,
  ): RosterVerdict {
    const u = userOfAccount(accountId);
    if (!u) return { ok: false, reason: "FAKE_ROSTER_UNKNOWN_ACCOUNT" };
    if (hexOf(identityOf(u).publicKey) !== hexOf(accountPublicKey)) {
      return { ok: false, reason: "FAKE_ROSTER_ACCOUNT_KEY" };
    }
    const h = this.history.get(u)!;
    let expect = previous?.version ?? 1;
    let shrank = false;
    let last = 0;
    for (const l of links) {
      const f = parseCanonical(l).map(b => new TextDecoder().decode(b));
      const v = Number(f[2]);
      if (f[0] !== "fake-roster-link" || f[1] !== u || v !== expect || v > h.length) {
        return { ok: false, reason: "FAKE_ROSTER_LINK" };
      }
      if (f.slice(3).join(",") !== h[v - 1].join(","))
        return { ok: false, reason: "FAKE_ROSTER_LINK" };
      if (v > 1 && v > (previous?.version ?? 1) && h[v - 1].length < h[v - 2].length) shrank = true;
      last = v;
      expect = v + 1;
    }
    if (last === 0) last = previous?.version ?? 0;
    if (last !== head.version || hexOf(this.hashOf(u, last)) !== hexOf(head.hash)) {
      return { ok: false, reason: "FAKE_ROSTER_HEAD" };
    }
    return {
      ok: true,
      head,
      recoveryPub: this.recoveryPub(u),
      deviceIds: [...h[last - 1]],
      shrank,
    };
  }
}

export function fakeClaims(rosters: FakeRosters): KeysClaimRosterVerifier {
  return {
    verify(claim, ctx) {
      const r = rosters.judge(
        claim.record.accountId,
        ctx.accountPublicKey,
        claim.rosterLinks,
        claim.record.rosterHead,
        ctx.previousHead,
      );
      if (!r.ok || !ctx.requireDevice) return r;
      if (!claim.deviceProof) return { ok: false, reason: "GROUP_KEYS_DEVICE_PROOF_MISSING" };
      const p = decodeDeviceProof(claim.deviceProof);
      const u = userOfAccount(claim.record.accountId)!;
      if (!r.deviceIds.includes(p.deviceId)) return { ok: false, reason: "FAKE_DEVICE_NOT_LISTED" };
      const { deviceProof: _d, accountSig: _a, ...base } = claim;
      void _d;
      void _a;
      const ok = verifyEd25519Strict(
        p.sig,
        keysClaimDeviceMessage(base),
        ed25519PublicKey(deviceSeedOf(u, p.deviceId)),
      );
      return ok ? r : { ok: false, reason: "FAKE_DEVICE_SIGNATURE" };
    },
    verifyRoster: i =>
      rosters.judge(i.accountId, i.accountPublicKey, i.rosterLinks, i.rosterHead, i.previous),
  };
}

// ── the fake pair doors ─────────────────────────────────────────────────────

const DOOR_LIFE_MS = 7 * 86_400_000;

interface FakeDoor {
  id: string;
  issuer: User;
  holder: User;
  expiresMs: number;
  adopted: boolean;
  revoked: boolean;
}

export class FakeDoors {
  readonly doors = new Map<string, FakeDoor>();
  readonly blocks = new Set<string>();
  constructor(private readonly now: () => number) {}
  live(d: FakeDoor): boolean {
    return !d.revoked && d.expiresMs > this.now();
  }
  heldFrom(holder: User, issuer: User): boolean {
    for (const d of this.doors.values())
      if (d.issuer === issuer && d.holder === holder && d.adopted && this.live(d)) return true;
    return false;
  }
  handedTo(issuer: User, holder: User): boolean {
    for (const d of this.doors.values())
      if (d.issuer === issuer && d.holder === holder && this.live(d)) return true;
    return false;
  }
  mint(issuer: User, holder: User, adopted: boolean): FakeDoor {
    const d: FakeDoor = {
      id: hexOf(randomBytes(12)),
      issuer,
      holder,
      expiresMs: this.now() + DOOR_LIFE_MS,
      adopted,
      revoked: false,
    };
    this.doors.set(d.id, d);
    return d;
  }
  revokeHanded(issuer: User, holder: User): void {
    for (const d of this.doors.values())
      if (d.issuer === issuer && d.holder === holder) d.revoked = true;
  }
  blocked(a: User, b: User): boolean {
    return this.blocks.has(`${a}>${b}`) || this.blocks.has(`${b}>${a}`);
  }
}

export interface Mail {
  from: User;
  to: User;
  type: string;
  body: Record<string, unknown>;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function identityOf(u: User): AccountIdentityKeyPair {
  return deriveAccountIdentity(sha256(new TextEncoder().encode(`anchat-glog-fuzz:${u}`)));
}

export interface IntentRecord {
  user: User;
  intentId: string;
  outboxId: string;
  kind: GroupLogIntent["kind"];
  rogue: boolean;
}

export interface Device {
  user: User;
  account: string;
  db: TestDb;
  store: GroupLogStore;
  applier: GroupLogApplier;
  builder: GroupLogBuilder;
  reader: GroupLogReader;
  writer: GroupLogWriter;
  outbox: OutboxRepository;
  reports: GroupLogApplyReport[];
  /** Rekeys queued per cause and generation (one per cause and set_gen). */
  dutyQueued: Set<string>;
  rogueNext: boolean;
  following: boolean;
  reach: GroupLogReach;
  /** The pair-door port this device's reach, keys and runtime share (a spec may spy on it). */
  peers: GroupPeerPort;
  memberKeys: GroupLogMemberKeys;
  runtime: GroupLogRuntime;
  /** Lost every device and on its way back: reads, opens rejoin boxes, asks. */
  lost: boolean;
}

export interface PendingInvitation {
  invitee: User;
  inviteSecret: Uint8Array;
  inviter: User;
  intentId: string;
}

export class World {
  clock = T0;
  /**
   * What an account's slot carries, by account id: the bytes and the stamp that names them
   * (`GroupLogReachDeps.profile`). A spec sets an entry to stand for a rotated profile key or a
   * block that moved the tier; absent, each device carries a fixed profile of its own.
   */
  readonly slotProfiles = new Map<string, { bytes: Uint8Array; stamp: string }>();
  /** Every co-member profile an accepted slot handed over, with the device that read it. */
  readonly peerProfiles: Array<{ user: User; accountId: string; profile: Uint8Array }> = [];
  readonly double = new GroupLogDouble(() => this.clock);
  readonly devices = new Map<User, Device>();
  readonly intents: IntentRecord[] = [];
  readonly invitations: PendingInvitation[] = [];
  readonly outcomes: Array<{ user: User; outcome: GroupLogRunOutcome; outboxId: string }> = [];
  /** What each writer said it refused for good or parked (`GroupLogWriter.onFailed`). */
  readonly failures: Array<{ user: User } & GroupLogFailure> = [];
  readonly rogueIntentIds = new Set<string>();
  /** Rekeys whose set a rogue admin's device falsifies. */
  readonly rogueSetIntentIds = new Set<string>();

  /** One wrap more than the index records (a copy, altered): every member still opens its own. */
  private falsifySetOf<T extends { wraps: Uint8Array[] }>(set: T): T {
    const junk = new Uint8Array(set.wraps[0]);
    junk[junk.length - 1] ^= 1;
    return { ...set, wraps: [...set.wraps, junk] };
  }
  logId: Uint8Array | null = null;
  /** The genesis link the creator signed (what its projection starts from). */
  genesisLink: import("@/data/crypto/v2/groupStateV4").SignedGroupStateLinkV4 | null = null;
  ownerSecret: Uint8Array | null = null;
  /** The group's owner root, held on the owner's device. */
  ownerRoot: Uint8Array | null = null;
  readonly rosters = new FakeRosters();
  readonly doors = new FakeDoors(() => this.clock);
  readonly mail: Mail[] = [];
  readonly rand: () => number;
  readonly reachErrors: string[] = [];
  /** The runtimes' timers (the awaiting-door follow-up): fired by the spec, never by the clock. */
  readonly timers: Array<{ fn: () => void; ms: number; cleared: boolean; user: User }> = [];
  /**
   * The stack's lifetime, as production wires the runtime's jobs (`lifetime.run`, failures said by
   * `logStepFailure("glog.job_failed", …)`): a spec closes it and waits for it as a logout does.
   */
  readonly lifetime = new InfraLifetime();
  readonly rejoined: User[] = [];
  /** Every member secret the owner's device ever held: the oracle's keys to the whole log. */
  readonly ownerSecrets: Array<{ k: number; secret: Uint8Array }> = [];

  private async noteOwnerSecrets(): Promise<void> {
    const d = this.devices.get("own")!;
    const rows = await d.db.getAll<{ key_counter: number; secret: string }>(
      `SELECT key_counter, secret FROM group_log_member_secrets WHERE kind = 'member'`,
    );
    for (const r of rows) {
      const secret = fromBase64(r.secret);
      if (!this.ownerSecrets.some(x => x.k === r.key_counter && hexOf(x.secret) === hexOf(secret)))
        this.ownerSecrets.push({ k: r.key_counter, secret });
    }
  }

  constructor(readonly opts: { fullEvery?: number; seed?: number } = {}) {
    this.rand = mulberry32((opts.seed ?? 7) ^ 0x5eed);
    for (const u of USERS) this.devices.set(u, this.makeDevice(u));
  }

  tick(ms: number): void {
    this.clock += ms;
  }

  private tokens(): GlogTokenSource {
    return {
      writeTokens: async n => this.double.issue(n),
      readToken: async () => this.double.issue(1)[0],
    };
  }

  /**
   * Another device of `user`'s account, added later (a phone joined by link): its own database,
   * the same account, outside `devices` (the world's passes never run it). Its after-commit jobs
   * are its own queue, answered beside it; `user`'s queue is left as it was.
   */
  siblingDevice(user: User): { device: Device; after: Array<() => Promise<void>> } {
    const kept = this.afterQueues.get(user);
    const device = this.makeDevice(user);
    const after = this.afterQueues.get(user)!;
    if (kept) this.afterQueues.set(user, kept);
    return { device, after };
  }

  private makeDevice(user: User): Device {
    const db = makeTestDb();
    this.rosters.mirrorSeen(user, (a, v, ids) => recordOwnRosterSeen(db.raw, a, v, ids));
    const account = accountOf(user);
    const identity = identityOf(user);
    const store = new GroupLogStore();
    const nowMs = () => this.clock;
    const ruleContext = () => ({ tierKey: TIER_KEY.publicKey });
    const claims = fakeClaims(this.rosters);
    const rejoin = this.rosters.rejoinKey(user);
    const applier = new GroupLogApplier({
      store,
      selfUserId: account,
      selfAccountPublicKey: identity.publicKey,
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      ruleContext,
      claims,
      nowMs,
      senderKeys: new SenderKeyRepository(db as never),
      ownRejoinKey: () => ({ pub: rejoin.pub, sig: rejoin.sig }),
    });
    const device = {} as Device;
    const roster = {
      head: () => this.rosters.head(user),
      linksSince: (h: RosterHead | null) => this.rosters.linksSince(user, h),
      deviceIds: () => this.rosters.devices(user),
      isPrimary: () => true,
    };
    const signer = {
      deviceId: "d1",
      credential: () => enc(`fake-credential:${user}:d1`),
      sign: (m: Uint8Array) => ed25519Sign(deviceSeedOf(user, "d1"), m),
    };
    const owner = new StoredOwnerKeys(store);
    const builder = new GroupLogBuilder({
      store,
      selfUserId: account,
      identity: heldAccountSigner(identity),
      roster,
      device: signer,
      rejoinKey: {
        current: () => ({ kind: "held" as const, rejoin: { pub: rejoin.pub, sig: rejoin.sig } }),
      },
      owner,
      ruleContext,
      nowMs,
      fullEvery: this.opts.fullEvery ?? 8,
      falsifyCheckpoint: (cp: Checkpoint, intentId: string) =>
        this.rogueIntentIds.has(intentId) ? falsify(cp) : cp,
      falsifySet: (set, intentId) =>
        this.rogueSetIntentIds.has(intentId) ? this.falsifySetOf(set) : set,
    });
    const transport = this.double;
    const tokens = this.tokens();
    const reader = new GroupLogReader({ db, store, applier, transport, tokens });
    const outbox = new OutboxRepository(db, account);
    const writer = new GroupLogWriter({
      db,
      store,
      outbox,
      applier,
      builder,
      reader,
      transport,
      tokens,
      nowMs,
      owner,
      onReport: (_conv, r) => this.onReport(device, r),
      onFailed: f => void this.failures.push({ user, ...f }),
      onLanded: (conv, l) => this.landed.push({ user, conv, ...l }),
    });
    const peers = this.peerPort(user);
    const reach = new GroupLogReach({
      db,
      store,
      transport,
      tokens,
      peers,
      roster,
      device: signer,
      identity: heldAccountSigner(identity),
      selfUserId: account,
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      profile: async () =>
        this.slotProfiles.get(account) ?? { bytes: enc(`profile:${user}`), stamp: "first" },
      onPeerProfile: async (accountId, profile) => {
        this.peerProfiles.push({ user, accountId, profile });
        return { after: () => undefined };
      },
      ownDeviceKey: async id =>
        this.rosters.devices(user).includes(id)
          ? { kind: "key" as const, key: ed25519PublicKey(deviceSeedOf(user, id)) }
          : { kind: "unknown" as const },
      nowMs,
    });
    const memberKeys = new GroupLogMemberKeys({
      store,
      outbox,
      peers,
      roster,
      selfUserId: account,
      deviceId: "d1",
      nowMs,
      random: this.rand,
    });
    const after: Array<() => Promise<void>> = [];
    const runtime = new GroupLogRuntime({
      db,
      store,
      outbox,
      applier,
      reader,
      reach,
      memberKeys,
      peers,
      transport,
      tokens,
      claims,
      roster,
      device: signer,
      rejoinKey: {
        current: () => ({ kind: "held" as const, rejoin: { pub: rejoin.pub, sig: rejoin.sig } }),
      },
      identity: heldAccountSigner(identity),
      selfUserId: account,
      nowMs,
      random: this.rand,
      afterCommit: (_tx, work) => void after.push(work),
      ownSeal: plainOwnSeal,
      run: (label, work) =>
        this.lifetime.run(label, work, err => logStepFailure("glog.job_failed", err, { label })),
      readdress: async () => undefined,
      tellInvitation: async () => undefined,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, user };
        this.timers.push(t);
        return t;
      },
      clearTimer: t => void ((t as { cleared: boolean }).cleared = true),
    });
    this.afterQueues.set(user, after);
    Object.assign(device, {
      reach,
      peers,
      memberKeys,
      runtime,
      lost: false,
      user,
      account,
      db,
      store,
      applier,
      builder,
      reader,
      writer,
      outbox,
      reports: [],
      dutyQueued: new Set<string>(),
      rogueNext: false,
      following: false,
    });
    return device;
  }

  private onReport(d: Device, r: GroupLogApplyReport): void {
    d.reports.push(r);
    if (r.selfRemoved) d.following = false;
    // A read that applied nothing leaves nothing to do.
    if (r.entriesApplied > 0) this.pendingDuties.push({ user: d.user, report: r });
  }

  private readonly pendingDuties: Array<{ user: User; report: GroupLogApplyReport }> = [];
  private readonly landed: Array<{
    user: User;
    conv: string;
    rev: number;
    entryHash: Uint8Array;
    receipt: Uint8Array;
  }> = [];
  /** Each device's after-commit jobs, run by `deliver` (a spec may hold them back: a kill). */
  readonly afterQueues = new Map<User, Array<() => Promise<void>>>();

  /** What the pages and the landed entries leave, through each device's runtime. */
  async runDuties(): Promise<void> {
    const duties = this.pendingDuties.splice(0);
    for (const duty of duties) {
      const d = this.devices.get(duty.user)!;
      if (!d.following) continue;
      await this.guard(() => d.runtime.afterReport(CONV, duty.report));
    }
    for (const l of this.landed.splice(0)) {
      const d = this.devices.get(l.user)!;
      if (!d.following) continue;
      await d.runtime.afterOwnEntry(l.conv, l.rev, l.entryHash, l.receipt);
      // The reach an entry starts for a member held no door from runs on its own (it never holds
      // the index put): this world's database has no lane, so it is waited for here.
      await d.runtime.reachSettled(l.conv);
    }
  }

  /** Network work whose request or answer the double lost: the next pass does it again. */
  private async guard(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (e) {
      if (!(e instanceof GlogTransportError)) throw e;
      this.reachErrors.push(e.message);
    }
  }

  // ── the pair world ───────────────────────────────────────────────────────

  private peerPort(self: User): GroupPeerPort {
    const doors = this.doors;
    const proof = (peer: User): PeerDoorProof => ({
      accountPublicKey: identityOf(peer).publicKey,
      rosterHead: this.rosters.head(peer),
      recoveryPub: this.rosters.recoveryPub(peer),
      devices: new Map(
        this.rosters.devices(peer).map(d => [d, ed25519PublicKey(deviceSeedOf(peer, d))]),
      ),
    });
    const u = (a: string): User => {
      const x = userOfAccount(a);
      if (!x) throw new Error(`no user for ${a}`);
      return x;
    };
    const boxDoor = (d: FakeDoor): BoxDoor => ({
      doorId: d.id,
      token: `tok-${d.id}`,
      expiresMin: Math.floor(d.expiresMs / 60_000),
      issuerDevice: "d1",
    });
    return {
      hasLiveDoorFrom: async peer => doors.heldFrom(self, u(peer)),
      ownStandingDevices: async () => null,
      roads: async peer => ({
        from: doors.heldFrom(self, u(peer)),
        to: doors.handedTo(self, u(peer)),
        // This world's doors carry no hand-over in flight: the box rule reads the two roads.
        handing: false,
      }),
      handedDoorLive: async (peer, doorId) => {
        const d = doors.doors.get(doorId);
        return !!d && d.issuer === self && d.holder === u(peer) && doors.live(d);
      },
      handDoorFor: async (_tx, peer) => ({ door: boxDoor(doors.mint(self, u(peer), false)) }),
      proveDoor: async (door, peer) => {
        const p = u(peer);
        if (door) {
          const d = doors.doors.get(door.doorId);
          if (!d || d.issuer !== p || !doors.live(d)) throw new Error("DoorClosed");
        } else if (!doors.heldFrom(self, p)) {
          throw new Error("NoDoor");
        }
        return proof(p);
      },
      adoptDoorFrom: async (_tx, peer, _conv, door) => {
        const d = doors.doors.get(door.doorId);
        if (d && d.issuer === u(peer) && d.holder === self) d.adopted = true;
      },
      isBlocked: async peer => doors.blocked(self, u(peer)),
      removalCut: async (_tx, _conv, peer) => {
        // One group in this world: no relation remains once the group leaves it.
        doors.revokeHanded(self, u(peer));
      },
      rehandAfterRevocation: async (_tx, peer) => {
        const p = u(peer);
        const reachable = doors.heldFrom(self, p);
        doors.revokeHanded(self, p);
        // Handed over the live door to another device of the peer; by a box otherwise.
        if (reachable) doors.mint(self, p, true);
      },
      sendControl: async (_tx, peer, type, body) => {
        this.mail.push({ from: self, to: u(peer), type, body });
        return `mail-${this.mail.length}`;
      },
      sendToOwnDevices: async () => undefined,
    };
  }

  /** Deliver every control whose sender holds a live door from its recipient (AWAITING_DOOR otherwise). */
  async deliverMail(): Promise<number> {
    let n = 0;
    const waiting: Mail[] = [];
    for (const m of this.mail.splice(0)) {
      const to = this.devices.get(m.to)!;
      if (!this.doors.heldFrom(m.from, m.to) || this.doors.blocked(m.from, m.to)) {
        waiting.push(m);
        continue;
      }
      n++;
      if (!to.following) continue;
      const c = readGroupLogControl(m.type, m.body);
      await to.db.runInTransaction((tx: Tx) =>
        to.runtime.onControl({ userId: accountOf(m.from), deviceId: "d1" }, c, tx),
      );
      for (const w of this.afterQueues.get(m.to)!.splice(0)) await this.guard(w);
    }
    // A job for a member whose door expired waits in the outbox; kept, bounded.
    this.mail.push(...waiting.slice(-200));
    return n;
  }

  /** One reach pass for every device that follows: boxes read, slots judged, own slot and boxes written. */
  async reachAll(writeSlot: boolean): Promise<void> {
    for (const d of this.devices.values()) {
      if (!d.following || d.lost) continue;
      await this.guard(() => d.reach.pass(CONV, { writeSlot }));
    }
    this.w1Renewal();
  }

  /**
   * The door renewal (`DoorKeeper.renewDue`): a device that holds a live
   * door from a peer and has handed it none hands the next door over that live door.
   */
  w1Renewal(): void {
    for (const a of USERS) {
      for (const b of USERS) {
        if (a === b || this.doors.blocked(a, b)) continue;
        const da = this.devices.get(a)!;
        if (!da.following || da.lost) continue;
        if (this.doors.heldFrom(a, b) && !this.doors.heldFrom(b, a)) {
          for (const d of this.doors.doors.values())
            if (d.issuer === a && d.holder === b && !d.adopted) d.revoked = true;
          this.doors.mint(a, b, true);
        }
      }
    }
  }

  /** The way back of a device that lost everything: read, open rejoin boxes, ask. */
  async wayBack(user: User): Promise<number> {
    const d = this.devices.get(user)!;
    if (!d.lost || !this.logId) return 0;
    await this.read(user);
    const s = await d.db.runInTransaction(tx => d.store.load(CONV, tx));
    if (s && s.mode !== "awaiting") {
      d.lost = false;
      this.rejoined.push(user);
      return 0;
    }
    let sent = 0;
    await this.guard(async () => {
      const key = this.rosters.rejoinKey(user).key;
      const boxes = await d.reach.openRejoinBoxes(
        this.logId!,
        d.account,
        { form: "hybrid", x25519Secret: key.x25519Secret, mlkemSeed: key.mlkemSeed },
        async a => this.doors.blocked(user, userOfAccount(a)!),
      );
      if (boxes.length === 0) return;
      sent = await d.runtime.requestRejoin(
        CONV,
        boxes.map(b => ({ userId: b.adminAccountId, viaDoor: b.door })),
      );
    });
    return sent;
  }

  async enqueue(user: User, intent: GroupLogIntent): Promise<IntentRecord | null> {
    const d = this.devices.get(user)!;
    // A device on its way back holds no head: it changes nothing until it rejoined.
    if (!d.following || d.lost) return null;
    const rogue = intent.kind !== "create" && d.rogueNext && setIntent(intent);
    if (rogue) d.rogueNext = false;
    const out = await d.db.runInTransaction(tx =>
      enqueueGroupLogChange(
        tx,
        { outbox: d.outbox, store: d.store },
        { conversationId: CONV, intent },
      ),
    );
    if (rogue) this.rogueIntentIds.add(out.intentId);
    const rec: IntentRecord = {
      user,
      intentId: out.intentId,
      outboxId: out.outboxId,
      kind: intent.kind,
      rogue,
    };
    this.intents.push(rec);
    return rec;
  }

  // ── the actions ──────────────────────────────────────────────────────────

  async create(): Promise<void> {
    const d = this.devices.get("own")!;
    this.logId = randomBytes(32);
    const memberSecret = randomBytes(32);
    this.ownerSecret = memberSecret;
    this.ownerRoot = randomBytes(32);
    const ok = glogOwnerKeys(this.ownerRoot, this.logId);
    const settings: GroupSettings = {
      name: "Trip",
      description: "",
      avatar: null,
      screenshotBlock: false,
      memberListHidden: false,
      backgroundId: "",
      settingsJson: "",
    };
    const intentId = `create-${hexOf(this.logId).slice(0, 8)}`;
    const { entry, link } = await d.builder.buildGenesis({
      conversationId: CONV,
      logId: this.logId,
      settings,
      memberSecret,
      owner: {
        signSeed: ok.ownerSign.seed,
        kemPublic: { x25519: ok.ownerKem.x25519Public, mlkem: ok.ownerKem.mlkemPublic },
      },
      intentId,
    });
    this.genesisLink = link;
    const out = await d.db.runInTransaction(async tx => {
      await d.applier.beginAsCreator(CONV, this.logId!, memberSecret, link, tx);
      await d.store.putOwnerRoot(CONV, this.ownerRoot!, tx);
      return enqueueGroupLogChange(
        tx,
        { outbox: d.outbox, store: d.store },
        { conversationId: CONV, intent: { kind: "create" }, intentId, built: entry },
      );
    });
    d.following = true;
    this.intents.push({
      user: "own",
      intentId: out.intentId,
      outboxId: out.outboxId,
      kind: "create",
      rogue: false,
    });
  }

  async invite(actor: User, target: User): Promise<void> {
    const inviteSecret = randomBytes(32);
    const rec = await this.enqueue(actor, {
      kind: "invite",
      invitees: [
        {
          userId: accountOf(target),
          accountPublicKey: toBase64(identityOf(target).publicKey),
          inviteSecret: toBase64(inviteSecret),
          // Rev. 25 #4: the invitee's head as the inviter verified it (the fake roster's now).
          rosterHead: {
            version: this.rosters.head(target).version,
            hash: hexOf(this.rosters.head(target).hash),
          },
        },
      ],
    });
    if (rec)
      this.invitations.push({
        invitee: target,
        inviteSecret,
        inviter: actor,
        intentId: rec.intentId,
      });
  }

  /** Hand an invitation whose entry landed to the invitee's device (the pairwise invitation). */
  async deliver(target: User): Promise<boolean> {
    const d = this.devices.get(target)!;
    if (d.following || !this.logId) return false;
    for (let i = this.invitations.length - 1; i >= 0; i--) {
      const inv = this.invitations[i];
      if (inv.invitee !== target) continue;
      const inviter = this.devices.get(inv.inviter)!;
      const landed = await inviter.db.runInTransaction(async tx => {
        const rows = await inviter.store.entriesOfIntent(CONV, inv.intentId, tx);
        const applied = rows.find(r => r.verdict === "applied");
        if (!applied) return null;
        return (await inviter.store.entries(CONV, tx)).find(e => e.rev === applied.rev) ?? null;
      });
      if (!landed) continue;
      this.invitations.splice(i, 1);
      const kept = this.double.keptOf(this.logId);
      // A device that followed this log before (removed, then invited again) starts afresh.
      d.db.raw
        .exec(`DELETE FROM group_logs; DELETE FROM group_log_entries; DELETE FROM group_log_keys;
        DELETE FROM group_log_member_keys; DELETE FROM group_log_tokens; DELETE FROM group_log_membership;
        DELETE FROM group_log_receipts_held; DELETE FROM group_log_member_secrets; DELETE FROM group_log_admin_layer;
        DELETE FROM group_log_overlay; DELETE FROM outbox;`);
      const ok = await d.db.runInTransaction(tx =>
        d.applier.beginAsInvitee(
          CONV,
          this.logId!,
          {
            inviteSecret: inv.inviteSecret,
            inviteRev: landed.rev,
            inviteEntryHash: landed.entryHash,
            inviteReceipt: landed.receipt,
          },
          kept[0],
          kept.slice(1),
          tx,
        ),
      );
      if (!ok.ok) throw new Error(`beginAsInvitee: ${ok.reason}`);
      d.following = true;
      d.dutyQueued.clear();
      await this.read(target);
      return true;
    }
    return false;
  }

  async accept(actor: User): Promise<void> {
    await this.enqueue(actor, { kind: "accept", memberSecret: toBase64(randomBytes(32)) });
  }

  async role(actor: User, target: User, role: "ADMIN" | "MEMBER"): Promise<void> {
    const c = cert(accountOf(target), "PREMIUM", { fromMs: T0 - 3_600_000 });
    await this.enqueue(actor, {
      kind: "role",
      userId: accountOf(target),
      role,
      certs: [toBase64(encodeTierCert(c))],
    });
  }

  /** A member's 30-day draw, made now: the secret, then its `keys` entry. */
  async draw(user: User): Promise<void> {
    const d = this.devices.get(user)!;
    if (!d.following || d.lost) return;
    await d.db.runInTransaction(tx =>
      d.memberKeys.draw(CONV, { cause: "periodic", dueMs: this.clock, drawerDevice: null }, tx),
    );
    if (user === "own") await this.noteOwnerSecrets();
  }

  /** The account revokes its sibling device `d2`: a draw is due, the revoking device first. */
  async revokeSibling(user: User): Promise<void> {
    const d = this.devices.get(user)!;
    if (!this.rosters.devices(user).includes("d2")) return;
    this.rosters.next(user, ["d1"]);
    if (!d.following || d.lost) return;
    await d.db.runInTransaction(async tx => {
      await d.memberKeys.onOwnRosterShrank("revocation", "d1", tx);
      await d.memberKeys.runDue(tx);
    });
    if (user === "own") await this.noteOwnerSecrets();
  }

  /**
   * The account loses every device and recovers: a recovery link (the roster
   * shrinks), the doors it held and handed gone, its group state gone; the new device knows
   * the log id (its group index) and finds its way back through the admins' rejoin boxes.
   */
  async loseEverything(user: User): Promise<void> {
    const d = this.devices.get(user)!;
    if (!d.following || d.lost || user === "own" || !this.logId) return;
    const listed = await d.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM conversation_participants WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND acceptance_status = 'ACCEPTED'`,
      [CONV, d.account],
    );
    if (!listed?.n) return;
    this.rosters.next(user, [...this.rosters.devices(user)]);
    for (const door of this.doors.doors.values()) {
      if (door.issuer === user) door.revoked = true;
      if (door.holder === user) door.adopted = false;
    }
    d.db.raw
      .exec(`DELETE FROM group_logs; DELETE FROM group_log_entries; DELETE FROM group_log_keys;
      DELETE FROM group_log_member_keys; DELETE FROM group_log_tokens; DELETE FROM group_log_membership;
      DELETE FROM group_log_receipts_held; DELETE FROM group_log_member_secrets; DELETE FROM group_log_admin_layer;
      DELETE FROM group_log_overlay; DELETE FROM group_log_peers; DELETE FROM group_log_my_slot;
      DELETE FROM group_log_boxes; DELETE FROM group_log_draws; DELETE FROM outbox;`);
    const ans = await this.double.read({
      logId: this.logId,
      sinceRev: 0,
      readToken: this.double.issue(1)[0],
      wantKept: true,
    });
    const ok = await d.db.runInTransaction(tx =>
      d.applier.beginAfterLoss(CONV, this.logId!, ans.oldestRev, ans.genesis, ans.kept ?? [], tx),
    );
    if (!ok.ok) throw new Error(`beginAfterLoss: ${ok.reason}`);
    d.lost = true;
    d.dutyQueued.clear();
  }

  /** The owner's root entry: a restate with a forced admin key, demoting `demote`. */
  async root(demote: User[]): Promise<void> {
    const d = this.devices.get("own")!;
    if (!d.following || !this.ownerRoot) return;
    const intentId = `root-${hexOf(randomBytes(8))}`;
    const out = await d.db.runInTransaction(tx =>
      enqueueGroupLogChange(
        tx,
        { outbox: d.outbox, store: d.store },
        {
          conversationId: CONV,
          intentId,
          intent: { kind: "root", action: "force-admin", demote: demote.map(accountOf) },
        },
      ),
    );
    this.intents.push({
      user: "own",
      intentId,
      outboxId: out.outboxId,
      kind: "root",
      rogue: false,
    });
  }

  /** B blocks X: the doors B handed X are revoked; no box for X while it holds. */
  block(b: User, x: User): void {
    this.doors.blocks.add(`${b}>${x}`);
    this.doors.revokeHanded(b, x);
  }

  async read(user: User): Promise<void> {
    const d = this.devices.get(user)!;
    if (!d.following) return;
    try {
      await d.reader.catchUp(CONV).then(reports => reports.forEach(r => this.onReport(d, r)));
    } catch (e) {
      // A read whose request or answer was lost: the next read reads on.
      if (!(e instanceof GlogTransportError)) throw e;
    }
  }

  async tailOf(user: User): Promise<number> {
    const d = this.devices.get(user)!;
    const r = await d.db.get<{ tail_rev: number | null }>(
      `SELECT tail_rev FROM group_logs WHERE conversation_id = ?`,
      [CONV],
    );
    return r?.tail_rev ?? -1;
  }

  /** Run the device's oldest unsettled group-log row, if it is due. */
  async pump(user: User): Promise<boolean> {
    const d = this.devices.get(user)!;
    const row = await d.db.get<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND user_id = ?
         AND (status IN ('PENDING','INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
       ORDER BY enqueued_at, rowid LIMIT 1`,
      [GROUP_LOG_APPEND_OP, d.account],
    );
    if (!row || row.status === "FAILED") return false;
    if (row.status === "INFLIGHT")
      await d.db.execute(`UPDATE outbox SET status = 'PENDING' WHERE outbox_id = ?`, [
        row.outbox_id,
      ]);
    const claim = await d.outbox.claimForStart(row.outbox_id);
    if (claim.kind !== "claimed") return false;
    const outcome = await d.writer.run(claim.row);
    this.outcomes.push({ user, outcome, outboxId: row.outbox_id });
    return true;
  }

  /** The boot: parked rows sent again (`rehydrateInflightOnBoot`). */
  async boot(user: User): Promise<void> {
    await this.devices.get(user)!.outbox.rehydrateInflightOnBoot();
  }

  /** Until nothing moves: invitations delivered, rows pumped, duties queued, every device caught up. */
  async quiesce(maxRounds = 60): Promise<void> {
    for (let round = 0; round < maxRounds; round++) {
      let moved = false;
      for (const u of USERS) await this.boot(u);
      await this.runDuties();
      for (const u of USERS) {
        for (let i = 0; i < 20; i++) {
          if (!(await this.pump(u))) break;
          moved = true;
        }
      }
      await this.runDuties();
      for (const u of USERS) await this.read(u);
      await this.reachAll(false);
      if ((await this.deliverMail()) > 0) moved = true;
      for (const u of USERS) if ((await this.wayBack(u)) > 0) moved = true;
      if (this.pendingDuties.length || this.landed.length) moved = true;
      if (!moved && (await this.allSettled())) return;
    }
    throw new Error("the world did not quiesce");
  }

  private async allSettled(): Promise<boolean> {
    const tail = this.logId ? this.double.tailOf(this.logId) : -1;
    for (const d of this.devices.values()) {
      if (d.following) {
        const s = await d.db.get<{ tail_rev: number | null; state: string; status: string | null }>(
          `SELECT tail_rev, state, status FROM group_logs WHERE conversation_id = ?`,
          [CONV],
        );
        const frozen = s?.status ? FREEZING_STATUSES.has(s.status as LogStatus) : false;
        if (s && s.state === "live" && !frozen && s.tail_rev !== tail && !d.lost) return false;
      }
      const n = await d.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM outbox WHERE op = ? AND (status IN ('PENDING','INFLIGHT') OR (status = 'FAILED' AND terminal = 0))`,
        [GROUP_LOG_APPEND_OP],
      );
      if ((n?.n ?? 0) > 0) return false;
    }
    return true;
  }
}

function setIntent(i: GroupLogIntent): boolean {
  return ["invite", "cancel", "remove", "role", "rekey", "unban"].includes(i.kind);
}

/** A rogue admin's checkpoint: one member's recorded keys restated wrongly. */
function falsify(cp: Checkpoint): Checkpoint {
  if (cp.members.length === 0) return cp;
  const [first, ...rest] = cp.members;
  const lie =
    first.kind === "full"
      ? {
          kind: "full" as const,
          record: { ...first.record, boxPub: sha256(first.record.boxPub) },
          keysAtMs: first.keysAtMs,
        }
      : { ...first, keyHash: sha256(first.keyHash) };
  return { ...cp, members: [lie, ...rest] };
}

export const b64 = toBase64;
export const unb64 = fromBase64;
