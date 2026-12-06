/**
 * Building a group-log entry from a change and the head this device holds.
 *
 * A change (`GroupLogIntent`, kept on the overlay row) is turned into bytes ONCE per head:
 * the write loop sends those bytes again after a lost answer, and asks for a rebuild only
 * after a lost CAS, when the change is judged again against the new head.
 * A change the new head no longer allows is SUPERSEDED, by name.
 *
 * What is built here is the core every entry needs: the link (signed under `I_acct`), the
 * set of a rekey (fresh `state_key` and `admin_secret`, each member's `r_m` and `seed_m`,
 * its token blinded from its recorded base, its derandomised wrap, `owner_wrap`), the admin
 * layer with the set index and the bans, the checkpoint (full every `fullEvery` entries or
 * 7 days, light otherwise), the removal copy, and the signatures (the token for
 * the append, the admin key over the clear body, the owner key where its ops need it).
 *
 * Also here (P2b): a member's `keys` entry (from a secret drawn by `GroupLogMemberKeys`),
 * an admin's `rejoin` embedding the member's request, an admin's `owner-offer` signed with
 * its account key over the owner key it drew, and the owner's root entries (restate, forced
 * admin key, transfer, the owner's own rejoin, an owner-key rotation, delete, move) under the
 * owner key a root this device holds derives (never the words).
 * Slots and boxes are `GroupLogReach`'s.
 */

import type { Tx } from "@/infrastructure/db";
import {
  ed25519PublicKey,
  ed25519Sign,
  glogMemberKeys,
  glogTokenPublic,
  glogTokenSign,
  randomBytes,
  sealToKey,
} from "@/data/crypto/core";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  ADMIN_LAYER_LABEL,
  appendMessage,
  assembleEntry,
  bytesOfHex,
  encodeBody,
  encodeClearBody,
  GLOG_MAX_CLASS_LIGHT_SET,
  GLOG_MAX_CLASS_NO_SET,
  GLOG_MAX_CLASS_SET,
  GlogEntryTooLargeError,
  hexOf,
  layerKey,
  newNonce,
  sealLayer,
  u64be,
  writeTokensFor,
  ZERO_HASH,
  type GlogClear,
  type GlogHybridPublic,
} from "@/data/crypto/v2/glogWire";
import {
  adminsCommit,
  encodeAdminLayer,
  encodeCheckpoint,
  encodeInviteHeads,
  encodeKeysClaim,
  encodeOwnerWrapPlain,
  encodeWrapPlain,
  keysClaimDeviceMessage,
  memberKeyHash,
  OWNER_WRAP_LABEL,
  signKeysClaim,
  WRAP_CLASS_BYTES,
  WRAP_LABEL,
  type AdminLayer,
  type BanRow,
  type Checkpoint,
  type KeysClaim,
  type CheckpointMember,
  type KeyChainLink,
  type MemberKeyRecord,
  type RekeyCause,
  type RosterHead,
  type SetIndexRow,
} from "@/data/crypto/v2/glogState";
import {
  groupStateOf,
  judgeLink,
  judgeRestate,
  roomsEqual,
  settingsEqual,
  type RuleContext,
} from "@/data/crypto/v2/groupRules";
import {
  decodeSignedGroupStateLinkV4,
  encodeSignedGroupStateLinkV4,
  groupStateHashV4,
  GROUP_GENESIS_PREV_HASH,
  signGroupStateLinkV4,
  type GroupMemberV4,
  type GroupRoom,
  type GroupSettings,
  type GroupStateLinkV4Fields,
  type SignedGroupStateLinkV4,
} from "@/data/crypto/v2/groupStateV4";
import { decodeTierCert, type TierCert } from "@/data/crypto/v2/tierCert";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { AccountSigner } from "@/data/crypto/v2/accountIdentityStore";
import {
  decodeOwnerOffer,
  decodeRejoinRequest,
  encodeDeviceProof,
  encodeOwnerOffer,
  sealOwnerCopy,
  signOwnerOffer,
} from "@/data/crypto/v2/glogMember";
import { encodeRootExtension, makesManager } from "./GroupLogApplier";
import { dropOwnerKeys, ownerRootAmong } from "./ownerKeys";
import type {
  DeviceSigner,
  OwnRosterSource,
  OwnerKeys,
  OwnerKeySource,
  RejoinKeySource,
} from "./ports";
import { rejoinForClaim } from "./ports";
import {
  adminRotationOwed,
  FREEZING_STATUSES,
  type GenKeys,
  type GroupLogStore,
  type LogState,
  type StoredMemberKeys,
} from "./GroupLogStore";

// ── the change ──────────────────────────────────────────────────────────────

/** A change as the overlay keeps it: JSON, bytes in base64. */
export type GroupLogIntent =
  /** The genesis: built once at enqueue (`buildGenesis`), its bytes never rebuilt. */
  | { kind: "create" }
  | {
      kind: "invite";
      invitees: Array<{
        userId: string;
        accountPublicKey: string;
        inviteSecret: string;
        /** Rev. 25 #4: the invitee's roster head as this device verified it (hash in hex). */
        rosterHead: { version: number; hash: string };
      }>;
      certs?: string[];
    }
  /** The group's rooms after the change (a room created, renamed or deleted). */
  | { kind: "room"; rooms: GroupRoom[] }
  | { kind: "accept"; memberSecret: string }
  | { kind: "decline" }
  | { kind: "cancel"; userIds: string[] }
  | { kind: "remove"; userIds: string[]; ban: boolean }
  | { kind: "unban"; userId: string }
  /** A ban of an account that is no member (a member is banned by its `remove`): the admin layer's. */
  | { kind: "ban"; userId: string }
  | { kind: "leave" }
  | { kind: "role"; userId: string; role: "ADMIN" | "MEMBER"; certs?: string[] }
  | { kind: "settings"; settings: Partial<GroupSettings>; certs?: string[] }
  | { kind: "rekey"; cause: RekeyCause; afterRev: number }
  | { kind: "delete" }
  /** The member's key rotation, with the secret drawn at `keyCounter` (held already). */
  | { kind: "keys"; keyCounter: number; shrank: boolean }
  /** An admin re-records a member from its verified request (base64, without its door). */
  | { kind: "rejoin"; request: string }
  /**
   * An admin offers to take the ownership, naming the owner key (hex) of the
   * root it drew and holds for the offer; signed with its `I_acct`.
   */
  | { kind: "owner-offer"; ownerPubNext: string }
  /** A member left out of a rekey leaves through an admin: its own signed leave link, relayed. */
  | { kind: "relay-leave"; link: string; from: string }
  /** A root entry under the owner key a held owner root derives. */
  | {
      kind: "root";
      action:
        | "restate"
        | "force-admin"
        | "transfer"
        | "owner-rejoin"
        | "rotate-owner"
        | "delete"
        | "move";
      /**
       * rotate-owner, owner-rejoin: the owner key (hex) of the fresh root this device
       * drew and holds, which the entry makes the log's owner key (a device of the
       * owner left the roster, or the owner came back after losing every device).
       */
      ownerPubNext?: string;
      /** Demoted to member by the restate (the repair: everything promoted since is demoted by default). */
      demote?: string[];
      /** Not listed by the restate. */
      remove?: string[];
      /** transfer: the hash (hex) of the offer the log recorded. */
      offerHash?: string;
      /** owner-rejoin: the owner's own signed request (base64). */
      request?: string;
      /** move: the new log and its genesis hash (hex). */
      moveTo?: { logId: string; genesisHash: string };
      /** transfer: the heir's tier certificate (the `owner` rule asks a paid heir). */
      certs?: string[];
    };

/**
 * Rekey, remove, ban, leave and `keys` never park: they retry until
 * they land or are refused by name, waiting out an exhausted budget to the next day.
 */
export function intentNeverParks(i: GroupLogIntent): boolean {
  return (
    i.kind === "rekey" ||
    i.kind === "remove" ||
    i.kind === "leave" ||
    i.kind === "decline" ||
    i.kind === "keys" ||
    i.kind === "rejoin"
  );
}

/** The bytes of one build, as the overlay keeps them (sent again unchanged after a lost answer). */
export interface BuiltEntry {
  rev: number;
  prevHash: string;
  clear: string;
  sealed: string;
  removalSealed: string | null;
  tokenPub: string;
  tokenSig: string;
  /** Write tokens to spend: none for an admin-key rekey or an owner append. */
  writeTokens: number;
  /**
   * Appended under the owner key alone: no token signs it; the write loop signs the
   * owner call at send time with the owner key a held root derives (a retry signs a new
   * counter, so the same bytes twice are never `GLOG_REPLAY`).
   */
  ownerAppend?: boolean;
}

export type BuildResult =
  | { kind: "built"; entry: BuiltEntry }
  /**
   * The head no longer allows the change: refused by this name, with the rule's
   * own words when a rule refused it (`detail`, for the log line).
   */
  | { kind: "superseded"; reason: string; detail?: string }
  /**
   * The head already holds what the change asks (a rename to the name the group has, a role the
   * member holds, a removal of someone gone): nothing to append, and nothing refused. A change
   * queued twice (the same Done tapped again while the first waited) lands once; the second
   * meets a head that already says so. Never a refusal: "already so" and
   * "not allowed" are two facts.
   */
  | { kind: "moot"; reason: string }
  /** It cannot be built NOW (frozen log, no head yet, keys unknown): try again later. */
  | { kind: "blocked"; reason: string };

export type { OwnRosterSource } from "./ports";

export interface GroupLogBuilderDeps {
  store: GroupLogStore;
  selfUserId: string;
  /**
   * The account identity: its public half held, its secret unsealed at each build that
   * signs and zeroed after it. Locked, a build throws
   * `AccountIdentityLockedError` before anything is built.
   */
  identity: AccountSigner;
  roster: OwnRosterSource;
  /** This device's signature in a keys claim; absent: no `keys` or rejoin request is built here. */
  device?: DeviceSigner;
  /** The account's rejoin key and its `Sign_R`; absent or null: none is recorded. */
  rejoinKey?: RejoinKeySource;
  /** The owner keys the owner roots this device holds derive. */
  owner?: OwnerKeySource;
  ruleContext: () => RuleContext;
  nowMs: () => number;
  /** A full checkpoint at least every this many entries (64). */
  fullEvery?: number;
  /** Tests only: what a rogue admin's device would write into its checkpoint. */
  falsifyCheckpoint?: (cp: Checkpoint, intentId: string) => Checkpoint;
  /** Tests only: a rogue admin's set (what the other admins' recomputation catches). */
  falsifySet?: (
    set: NonNullable<GlogClear["set"]>,
    intentId: string,
  ) => NonNullable<GlogClear["set"]>;
}

const FULL_EVERY_DEFAULT = 64;
const SEVEN_DAYS_MS = 7 * 86_400_000;
/** The server's bound on landed full checkpoints per log per UTC day. */
export const GLOG_FULL_CHECKPOINTS_PER_DAY = 4;
const utcDayOf = (ms: number): number => Math.floor(ms / 86_400_000);

const eq = (a: Uint8Array, b: Uint8Array): boolean => constantTimeEqual(a, b);

function bytesOfHexStrict(h: string): Uint8Array {
  return bytesOfHex(h);
}
const FULL_MAX_AGE_MS = 7 * 86_400_000;

function shuffled<T>(xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const r = randomBytes(4);
    const j = ((r[0] << 24) | (r[1] << 16) | (r[2] << 8) | r[3]) >>> 0;
    const k = j % (i + 1);
    [out[i], out[k]] = [out[k], out[i]];
  }
  return out;
}

const certsOf = (b64s: string[] | undefined): TierCert[] =>
  (b64s ?? []).map(c => decodeTierCert(fromBase64(c)));

function hybridOf(k: { x25519Public: Uint8Array; mlkemPublic: Uint8Array }): GlogHybridPublic {
  return { x25519: k.x25519Public, mlkem: k.mlkemPublic };
}

/** A member's keys from its secret, as a record. */
export function recordFromSecret(
  accountId: string,
  keyCounter: number,
  secret: Uint8Array,
  rosterHead: RosterHead,
  keysRev: number,
): MemberKeyRecord {
  const k = glogMemberKeys(secret);
  return {
    accountId,
    keyCounter,
    wrapPub: hybridOf(k.wrapKem),
    boxPub: k.boxX.public,
    tokenBase: k.tokenBase.public,
    rejoin: null,
    rosterHead,
    keysRev,
  };
}

function wrapContext(logId: Uint8Array, setGen: number): Uint8Array {
  const c = new Uint8Array(40);
  c.set(logId, 0);
  c.set(u64be(setGen), 32);
  return c;
}

/** The owner key a log is created with: `glogOwnerKeys` of the random owner root drawn at create. */
export interface OwnerKeyMaterial {
  signSeed: Uint8Array;
  kemPublic: GlogHybridPublic;
}

export class GroupLogBuilder {
  constructor(private readonly deps: GroupLogBuilderDeps) {}

  // ── genesis ───────────────────────────────────────────────────────────────

  /** The genesis, signed as the account (its secret unsealed for it and zeroed after). */
  async buildGenesis(input: {
    conversationId: string;
    logId: Uint8Array;
    settings: GroupSettings;
    memberSecret: Uint8Array;
    owner: OwnerKeyMaterial;
    intentId: string;
    certs?: TierCert[];
  }): Promise<{ entry: BuiltEntry; adminSignSeed: Uint8Array; link: SignedGroupStateLinkV4 }> {
    const identity = await this.deps.identity.unseal();
    try {
      return this.buildGenesisAs(identity, input);
    } finally {
      identity.secretKey.fill(0);
    }
  }

  private buildGenesisAs(
    identity: AccountIdentityKeyPair,
    input: Parameters<GroupLogBuilder["buildGenesis"]>[0],
  ): { entry: BuiltEntry; adminSignSeed: Uint8Array; link: SignedGroupStateLinkV4 } {
    const self = this.deps.selfUserId;
    const link = signGroupStateLinkV4(
      {
        suite: CURRENT_SUITE.id,
        conversationId: input.conversationId,
        seq: 0,
        prevStateHash: GROUP_GENESIS_PREV_HASH,
        kind: "genesis",
        members: [
          {
            userId: self,
            accountPublicKey: identity.publicKey,
            role: "OWNER",
            status: "ACCEPTED",
            joinedAtSeq: 0,
          },
        ],
        settings: input.settings,
        rooms: [],
        tierCerts: input.certs ?? [],
        proof: null,
        authorUserId: self,
        createdAt: new Date(this.deps.nowMs()).toISOString(),
      },
      identity,
    );
    const rosterHead = this.deps.roster.head();
    const record = {
      ...recordFromSecret(self, 0, input.memberSecret, rosterHead, 0),
      // A record no reader would accept is thrown by name, never put in the claim.
      rejoin: rejoinForClaim(this.deps.rejoinKey),
    };
    const claim = signKeysClaim(
      {
        logId: input.logId,
        record: { ...record },
        rosterLinks: this.deps.roster.linksSince(null),
        deviceProof: null,
      },
      identity,
    );
    const stateKey = randomBytes(32);
    const adminSecret = randomBytes(32);
    const adminSignSeed = randomBytes(32);
    const rM = randomBytes(32);
    const seedM = randomBytes(32);
    const seedOwner = randomBytes(32);
    const ctx = wrapContext(input.logId, 0);
    const token = glogTokenPublic(record.tokenBase, input.logId, 0, rM);
    const wrap = sealToKey({
      label: WRAP_LABEL,
      context: ctx,
      recipient: {
        form: "hybrid",
        x25519Public: record.wrapPub.x25519,
        mlkemPublic: record.wrapPub.mlkem,
      },
      plaintext: encodeWrapPlain({ stateKey, rM, adminSecret }),
      classBytes: WRAP_CLASS_BYTES,
      seed: seedM,
    });
    const ownerWrap = sealToKey({
      label: OWNER_WRAP_LABEL,
      context: ctx,
      recipient: {
        form: "hybrid",
        x25519Public: input.owner.kemPublic.x25519,
        mlkemPublic: input.owner.kemPublic.mlkem,
      },
      plaintext: encodeOwnerWrapPlain(stateKey, adminSecret),
      classBytes: WRAP_CLASS_BYTES,
      seed: seedOwner,
    });
    const adminsNonce = randomBytes(32);
    const admins = [identity.publicKey];
    const adminPub = ed25519PublicKey(adminSignSeed);
    const ownerPub = ed25519PublicKey(input.owner.signSeed);
    const clearBase: Omit<GlogClear, "sealedLen"> = {
      v: 1,
      logId: input.logId,
      rev: 0,
      prevHash: ZERO_HASH,
      nonce: newNonce(),
      set: { setGen: 0, tokens: [token], wraps: [wrap], ownerWrap },
      admin: { adminGen: 0, adminPubNext: adminPub },
      owner: { ownerGen: 0, ownerPubNext: ownerPub, ownerKemNext: input.owner.kemPublic },
      root: {
        rootSeq: 0,
        prevRootHash: ZERO_HASH,
        adminsCommit: adminsCommit(adminsNonce, admins),
      },
    };
    const cp: Checkpoint = {
      full: true,
      headLink: null,
      headHash: groupHashOf(link),
      members: [{ kind: "full", record, keysAtMs: 0 }],
      tokenMap: [{ accountId: self, tokenPub: token }],
      lastRoot: { rev: 0, entryHash: ZERO_HASH, adminsNonce, admins },
      anchoredOn: null,
      cause: "genesis",
      adminChain: [{ gen: 0, pub: adminPub, rev: 0 }],
      ownerChain: [{ gen: 0, pub: ownerPub, rev: 0 }],
      invited: [],
    };
    const layer: AdminLayer = {
      adminSignSeed,
      setIndex: [{ kind: "member", accountId: self, keyCounter: 0, rM, seedM }],
      seedOwner,
      bans: [],
      removalNonce: new Uint8Array(0),
    };
    const assembled = this.seal({
      clearBase,
      link,
      intentId: input.intentId,
      stateKey,
      adminSecret,
      layer,
      checkpoint: cp,
      memberKeys: encodeKeysClaim(claim),
      removal: null,
      signAdmin: m => ed25519Sign(adminSignSeed, m),
      signOwner: m => ed25519Sign(input.owner.signSeed, m),
      attached: null,
      ownerCopy: null,
    });
    const tokenSeed = glogMemberKeys(input.memberSecret).tokenBase.seed;
    const sig = glogTokenSign(
      tokenSeed,
      input.logId,
      0,
      rM,
      appendMessage(input.logId, 0, ZERO_HASH, assembled.parts),
    );
    return {
      entry: toBuilt(assembled, token, sig, writeTokensFor(assembled.entryClass)),
      adminSignSeed,
      link,
    };
  }

  // ── every other change ────────────────────────────────────────────────────

  /** The attested roster head of every invitee this device holds one for (Rev. 25 #4). */
  private async invitedHeads(conversationId: string, tx: Tx): Promise<Map<string, RosterHead>> {
    const out = new Map<string, RosterHead>();
    for (const [id, p] of await this.deps.store.peers(conversationId, tx)) {
      if (p.inviteRosterHead) out.set(id, p.inviteRosterHead);
    }
    return out;
  }

  /** A keys claim of this account for `secret`: roster links from the head the log records, and `sig_Idev` when asked. */
  private claimFor(
    identity: AccountIdentityKeyPair,
    logId: Uint8Array,
    keyCounter: number,
    secret: Uint8Array,
    recordedHead: RosterHead | null,
    withDevice: boolean,
  ): { claim: KeysClaim; record: MemberKeyRecord } | { blocked: string } {
    const head = this.deps.roster.head();
    // A `group-keys` record every reader would refuse blocks the claim by name.
    // MUTATION: the answer's `unusable` read as no rejoin key — an accept is sent without the
    // account's rejoin key; read as held — every member refuses GROUP_REJOIN_KEY_MISMATCH.
    const rejoin = this.deps.rejoinKey?.current() ?? { kind: "none" as const };
    if (rejoin.kind === "unusable") return { blocked: rejoin.reason };
    const record: MemberKeyRecord = {
      ...recordFromSecret(this.deps.selfUserId, keyCounter, secret, head, 0),
      rejoin: rejoin.kind === "held" ? rejoin.rejoin : null,
    };
    const { keysRev: _k, ...withoutRev } = record;
    void _k;
    const base = {
      logId,
      record: withoutRev,
      rosterLinks: this.deps.roster.linksSince(recordedHead),
    };
    let deviceProof: Uint8Array | null = null;
    if (withDevice) {
      const dev = this.deps.device;
      if (!dev) return { blocked: "GROUP_LOG_NO_DEVICE_SIGNER" };
      deviceProof = encodeDeviceProof({
        deviceId: dev.deviceId,
        credential: dev.credential(),
        sig: dev.sign(keysClaimDeviceMessage(base)),
      });
    }
    return { claim: signKeysClaim({ ...base, deviceProof }, identity), record };
  }

  /**
   * Build a change on the head this device holds, signed as the account: the identity's
   * secret is unsealed for this build and zeroed when it settles.
   * Throws `AccountIdentityLockedError` while the device is locked: nothing is built and
   * the transaction it runs in rolls back.
   */
  async build(
    conversationId: string,
    intent: GroupLogIntent,
    intentId: string,
    tx: Tx,
  ): Promise<BuildResult> {
    const identity = await this.deps.identity.unseal();
    try {
      return await this.buildAs(identity, conversationId, intent, intentId, tx);
    } finally {
      identity.secretKey.fill(0);
    }
  }

  private async buildAs(
    identity: AccountIdentityKeyPair,
    conversationId: string,
    intent: GroupLogIntent,
    intentId: string,
    tx: Tx,
  ): Promise<BuildResult> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s) return { kind: "superseded", reason: "GROUP_LOG_NOT_FOLLOWED" };
    if (s.state !== "live")
      return { kind: "superseded", reason: `GROUP_LOG_${s.state.toUpperCase()}` };
    if (s.status && FREEZING_STATUSES.has(s.status)) return { kind: "blocked", reason: s.status };
    if (!s.head || !s.headLink || s.tailRev === null || !s.tailHash || s.setGen === null) {
      return { kind: "blocked", reason: "GROUP_LOG_NO_HEAD" };
    }
    const keys = await st.genKeys(conversationId, tx);
    const cur = keys.get(s.setGen);
    if (intent.kind === "root") {
      if (!cur) return { kind: "blocked", reason: "GROUP_LOG_NO_KEY" };
      return this.buildRoot(identity, s, cur, intent, intentId, tx);
    }
    if (!cur || !cur.rM) return { kind: "blocked", reason: "GROUP_LOG_NO_TOKEN" };
    const members = await st.memberKeys(conversationId, tx);
    const admin = await st.adminLayer(conversationId, tx);
    const head = s.head.link;
    const self = this.deps.selfUserId;

    if (intent.kind === "rekey") {
      // A set after the cause made this rekey moot, unless the admin key still has to rotate:
      // a set that did not rotate it (an older build's) answers nothing of that.
      // MUTATION: dropped on `has_set` alone — after an older build's rekey that kept the key,
      //   the rotation it owes is dropped as not needed.
      const landed = await st.rekeyAtOrAfter(conversationId, intent.afterRev + 1, tx);
      if (landed !== null && !adminRotationOwed(s)) {
        return { kind: "superseded", reason: "GROUP_REKEY_NOT_NEEDED" };
      }
    }
    if (intent.kind === "relay-leave") return this.buildRelayedLeave(s, cur, intent, intentId, tx);

    // The next link, by kind.
    const draft = draftOf(head);
    let kind: GroupStateLinkV4Fields["kind"];
    let certs: TierCert[] = [];
    let endsSelf = false;
    let keysFlag = false;
    let removalTargets: string[] = [];
    let needsSet = false;
    let cause: RekeyCause = "membership";
    let finalDelete = false;
    let attached: Uint8Array | null = null;
    const overrides = new Map<string, MemberKeyRecord>();
    const newInvites: Array<{ userId: string; secret: Uint8Array; rosterHead: RosterHead }> = [];
    let bans = admin?.layer.bans ?? [];
    let memberKeys: Uint8Array | null = null;
    /** The head already holds what the change asks: nothing to append (see `BuildResult`). */
    let moot: string | null = null;
    switch (intent.kind) {
      case "create":
        return { kind: "superseded", reason: "GROUP_LOG_CREATE_IS_BUILT_ONCE" };
      case "invite":
        kind = "invite";
        needsSet = true;
        certs = certsOf(intent.certs);
        for (const iv of intent.invitees) {
          draft.members.push({
            userId: iv.userId,
            accountPublicKey: fromBase64(iv.accountPublicKey),
            role: "MEMBER",
            status: "INVITED",
            joinedAtSeq: 0,
          });
          newInvites.push({
            userId: iv.userId,
            secret: fromBase64(iv.inviteSecret),
            rosterHead: { version: iv.rosterHead.version, hash: bytesOfHex(iv.rosterHead.hash) },
          });
        }
        attached = encodeInviteHeads(
          newInvites.map(n => ({ accountId: n.userId, rosterHead: n.rosterHead })),
        );
        break;
      case "accept": {
        kind = "accept";
        const me = draft.members.find(m => m.userId === self);
        if (!me) return { kind: "superseded", reason: "GROUP_NOT_INVITED" };
        me.status = "ACCEPTED";
        me.joinedAtSeq = head.seq + 1;
        // Rev. 25 #4: the links start at the head the invite recorded for this account.
        const invitedAt = (await st.peer(conversationId, self, tx))?.inviteRosterHead ?? null;
        if (!invitedAt) return { kind: "blocked", reason: "GROUP_ACCEPT_INVITE_HEAD_UNKNOWN" };
        const c = this.claimFor(
          identity,
          s.logId,
          0,
          fromBase64(intent.memberSecret),
          invitedAt,
          false,
        );
        if ("blocked" in c) return { kind: "blocked", reason: c.blocked };
        memberKeys = encodeKeysClaim(c.claim);
        break;
      }
      case "keys": {
        kind = "keys";
        keysFlag = true;
        const mine = members.get(self);
        if (!mine) return { kind: "superseded", reason: "GROUP_KEYS_NOT_RECORDED" };
        if (mine.keyCounter !== null && mine.keyCounter >= intent.keyCounter) {
          // Another draw landed first: this one lost the race, and is discarded.
          return { kind: "superseded", reason: "GROUP_KEYS_DRAW_LOST" };
        }
        if (
          !intent.shrank &&
          mine.keysAtMs !== null &&
          mine.keysAtMs !== undefined &&
          this.deps.nowMs() - mine.keysAtMs < SEVEN_DAYS_MS
        ) {
          return { kind: "superseded", reason: "GROUP_KEYS_TOO_SOON" };
        }
        const secrets = await st.secrets(conversationId, tx);
        const sec = secrets.find(x => x.kind === "member" && x.keyCounter === intent.keyCounter);
        if (!sec) return { kind: "superseded", reason: "GROUP_KEYS_SECRET_GONE" };
        const c = this.claimFor(
          identity,
          s.logId,
          intent.keyCounter,
          sec.secret,
          mine.rosterHead,
          true,
        );
        if ("blocked" in c) return { kind: "blocked", reason: c.blocked };
        memberKeys = encodeKeysClaim(c.claim);
        break;
      }
      case "rejoin": {
        kind = "rejoin";
        needsSet = true;
        const reqBytes = fromBase64(intent.request);
        const req = decodeRejoinRequest(reqBytes);
        const target = head.members.find(m => m.userId === req.claim.record.accountId);
        if (!target || target.status !== "ACCEPTED") {
          return { kind: "superseded", reason: "GROUP_REJOIN_NOT_MEMBER" };
        }
        if (target.role === "OWNER")
          return { kind: "superseded", reason: "GROUP_REJOIN_OWNER_WITHOUT_ROOT" };
        const held = members.get(target.userId);
        if (held && req.tail.rev < held.keysRev)
          return { kind: "superseded", reason: "GROUP_REJOIN_REPLAY" };
        overrides.set(target.userId, { ...req.claim.record, keysRev: s.tailRev + 1 });
        attached = reqBytes;
        break;
      }
      case "owner-offer": {
        kind = "owner-offer";
        const me = head.members.find(m => m.userId === self);
        if (!me || me.role !== "ADMIN")
          return { kind: "superseded", reason: "GROUP_OFFER_NOT_ADMIN" };
        // The offer is the device's own duty: a sibling's that landed first is
        // what this one asks, and this one's root goes unsent.
        // MUTATION: built all the same — every device of a new admin appends an offer.
        const recorded = await st.offerOf(conversationId, self, tx);
        if (recorded) {
          const held = await st.offer(conversationId, recorded.hash, tx);
          const recordedPub = held ? hexOf(decodeOwnerOffer(held.offer).ownerPubNext) : null;
          if (recordedPub !== intent.ownerPubNext) {
            const roots = await st.ownerRoots(conversationId, tx);
            const drawn = ownerRootAmong(roots, s.logId, bytesOfHexStrict(intent.ownerPubNext));
            if (drawn)
              await st.keepOwnerRoots(
                conversationId,
                roots.filter(r => r !== drawn),
                tx,
              );
          }
          return { kind: "moot", reason: "GROUP_OFFER_RECORDED" };
        }
        const next = await this.deps.owner?.keysFor(
          conversationId,
          s.logId,
          bytesOfHexStrict(intent.ownerPubNext),
          tx,
        );
        if (!next) return { kind: "superseded", reason: "GROUP_OFFER_ROOT_GONE" };
        try {
          attached = encodeOwnerOffer(
            signOwnerOffer(
              {
                logId: s.logId,
                accountId: self,
                ownerPubNext: next.sign.public,
                ownerKemNext: { x25519: next.kem.x25519Public, mlkem: next.kem.mlkemPublic },
                rosterLinks: this.deps.roster.linksSince(members.get(self)?.rosterHead ?? null),
                rosterHead: this.deps.roster.head(),
              },
              identity,
            ),
          );
        } finally {
          dropOwnerKeys(next);
        }
        break;
      }
      case "decline":
        kind = "decline";
        endsSelf = true;
        draft.members = draft.members.filter(m => m.userId !== self);
        break;
      case "leave":
        kind = "leave";
        endsSelf = true;
        draft.members = draft.members.filter(m => m.userId !== self);
        break;
      case "cancel":
        kind = "cancel";
        needsSet = true;
        removalTargets = intent.userIds;
        draft.members = draft.members.filter(m => !intent.userIds.includes(m.userId));
        if (draft.members.length === head.members.length) moot = "GROUP_ALREADY_GONE";
        break;
      case "remove":
        kind = "remove";
        needsSet = true;
        removalTargets = intent.userIds;
        draft.members = draft.members.filter(m => !intent.userIds.includes(m.userId));
        // A ban still has its own change to write (the admin layer's list) when the member is gone.
        if (!intent.ban && draft.members.length === head.members.length) {
          moot = "GROUP_ALREADY_GONE";
        }
        if (intent.ban) {
          const at = this.deps.nowMs();
          bans = [
            ...bans.filter(b => !intent.userIds.includes(b.userId)),
            ...intent.userIds.map((u): BanRow => ({ userId: u, bannedBy: self, setAtMs: at })),
          ];
        }
        break;
      case "unban":
        kind = "rekey";
        needsSet = true;
        cause = "membership";
        bans = bans.filter(b => b.userId !== intent.userId);
        break;
      case "ban":
        if (head.members.some(m => m.userId === intent.userId)) {
          return { kind: "superseded", reason: "GROUP_BAN_OF_A_MEMBER_IS_A_REMOVE" };
        }
        kind = "rekey";
        needsSet = true;
        cause = "membership";
        bans = [
          ...bans.filter(b => b.userId !== intent.userId),
          { userId: intent.userId, bannedBy: self, setAtMs: this.deps.nowMs() },
        ];
        break;
      case "role": {
        kind = "role";
        needsSet = true;
        certs = certsOf(intent.certs);
        const t = draft.members.find(m => m.userId === intent.userId);
        if (!t) return { kind: "superseded", reason: "GROUP_TARGET_NOT_MEMBER" };
        if (t.role === intent.role) moot = "GROUP_ROLE_ALREADY";
        t.role = intent.role;
        break;
      }
      case "room":
        kind = "room";
        draft.rooms = intent.rooms;
        if (roomsEqual(head.rooms, draft.rooms)) moot = "GROUP_ROOMS_ALREADY";
        break;
      case "settings":
        kind = "settings";
        certs = certsOf(intent.certs);
        draft.settings = { ...draft.settings, ...intent.settings };
        if (settingsEqual(head.settings, draft.settings)) moot = "GROUP_SETTINGS_ALREADY";
        break;
      case "rekey":
        kind = "rekey";
        needsSet = true;
        cause = intent.cause;
        break;
      case "delete":
        kind = "delete";
        finalDelete = true;
        break;
    }
    if (moot) return { kind: "moot", reason: moot };
    const fields: GroupStateLinkV4Fields = {
      suite: CURRENT_SUITE.id,
      conversationId,
      seq: head.seq + 1,
      prevStateHash: s.head.hash,
      kind,
      members: draft.members,
      settings: draft.settings,
      rooms: draft.rooms,
      tierCerts: certs,
      proof: null,
      authorUserId: self,
      createdAt: new Date(this.deps.nowMs()).toISOString(),
    };
    // The author's judgement, with its own ban list (the ban is enforced when written).
    const banned = new Set(bans.map(b => b.userId));
    const v = judgeLink(s.head, fields, {
      ...this.deps.ruleContext(),
      isBanned: u => banned.has(u),
      groupLog: true,
    });
    if (!v.ok) return { kind: "superseded", reason: v.reason, detail: v.detail };
    if (needsSet && (!cur.adminSecret || !admin)) {
      return { kind: "superseded", reason: "GROUP_NOT_AN_ADMIN_HERE" };
    }
    // A delete is the owner key's alone (as on main): signed by the key a held
    // owner root derives; a device that holds none is not the owner's.
    let deleteSeed: Uint8Array | null = null;
    if (finalDelete) {
      if (!s.ownerPub) return { kind: "blocked", reason: "GROUP_LOG_NO_OWNER_KEY" };
      const ownerKeys = await this.deps.owner?.keysFor(conversationId, s.logId, s.ownerPub, tx);
      if (!ownerKeys) return { kind: "superseded", reason: "GROUP_NOT_THE_OWNER_KEY" };
      deleteSeed = ownerKeys.sign.seed.slice();
      dropOwnerKeys(ownerKeys);
    }
    const link = signGroupStateLinkV4(fields, identity);

    const rev = s.tailRev + 1;
    const prevHash = s.tailHash;
    let assembled;
    try {
      if (needsSet) {
        const removalNonce = removalTargets.length ? newNonce() : new Uint8Array(0);
        const set = this.buildSet({
          s,
          members,
          overrides,
          layer: admin!.layer,
          link,
          newInvites,
          invitedHeads: await this.invitedHeads(conversationId, tx),
          bans,
          cause,
          rev,
          // Any set built while a rotation is owed rotates: an admin who left, or a manager's
          // revoked device, held the seed the key in force derives from.
          // MUTATION: the entry's own diff only — the rekey after an admin's leave keeps the key.
          rotateAdmin: rotatesAdminKey(head, link) || adminRotationOwed(s),
          removedAdmins: head.members
            .filter(m => removalTargets.includes(m.userId) && m.role === "ADMIN")
            .map(m => m.userId),
          intentId,
          ownerKemAfter: s.ownerKemPub,
          removalNonce,
          forceFull: false,
          lastRoot: null,
          ownerChainAfter: s.ownerChain,
        });
        if (set.kind !== "ok") return set;
        assembled = this.seal({
          clearBase: {
            v: 1,
            logId: s.logId,
            rev,
            prevHash,
            nonce: newNonce(),
            set: set.set,
            admin: set.adminRotation,
          },
          link,
          intentId,
          stateKey: set.stateKey,
          adminSecret: set.adminSecret,
          layer: set.layer,
          checkpoint: set.checkpoint,
          memberKeys,
          removal: removalTargets.length
            ? {
                link: encodeSignedGroupStateLinkV4(link),
                stateKeyOld: cur.stateKey,
                nonce: removalNonce,
              }
            : null,
          signAdmin: m => ed25519Sign(admin!.layer.adminSignSeed, m),
          attached,
          ownerCopy: null,
        });
      } else {
        assembled = this.seal({
          clearBase: {
            v: 1,
            logId: s.logId,
            rev,
            prevHash,
            nonce: newNonce(),
            ...(endsSelf ? { endsSelf: true as const } : {}),
            ...(keysFlag ? { keys: true as const } : {}),
            ...(finalDelete ? { final: "delete" as const } : {}),
          },
          link,
          intentId,
          stateKey: cur.stateKey,
          adminSecret: null,
          layer: null,
          checkpoint: null,
          memberKeys,
          removal: null,
          signOwner: deleteSeed ? m => ed25519Sign(deleteSeed!, m) : undefined,
          attached,
          ownerCopy: null,
        });
      }
    } catch (e) {
      if (e instanceof GlogEntryTooLargeError)
        return { kind: "superseded", reason: "GLOG_TOO_LARGE" };
      throw e;
    } finally {
      deleteSeed?.fill(0);
    }

    // The append is signed by this account's token of the CURRENT set.
    const secrets = await st.secrets(conversationId, tx);
    const sec = secrets.find(x => x.kind === cur.tokenBase && x.keyCounter === cur.keyCounter);
    if (!sec) return { kind: "blocked", reason: "GROUP_LOG_NO_TOKEN" };
    const tokenSeed = glogMemberKeys(sec.secret).tokenBase.seed;
    const sig = glogTokenSign(
      tokenSeed,
      s.logId,
      s.setGen,
      cur.rM,
      appendMessage(s.logId, rev, prevHash, assembled.parts),
    );
    const tokenPub = glogTokenPublic(
      glogMemberKeys(sec.secret).tokenBase.public,
      s.logId,
      s.setGen,
      cur.rM,
    );
    // An admin-key rekey spends no write token; everything else pays by bytes.
    const writeTokens = needsSet ? 0 : writeTokensFor(assembled.entryClass);
    return { kind: "built", entry: toBuilt(assembled, tokenPub, sig, writeTokens) };
  }

  /**
   * A member's own signed leave, appended by an admin with its own token and without
   * `ends_self`: valid only while it extends the head as the member signed it.
   */
  private async buildRelayedLeave(
    s: LogState,
    cur: GenKeys,
    intent: Extract<GroupLogIntent, { kind: "relay-leave" }>,
    intentId: string,
    tx: Tx,
  ): Promise<BuildResult> {
    const link = decodeSignedGroupStateLinkV4(fromBase64(intent.link));
    if (link.kind !== "leave" || link.authorUserId !== intent.from) {
      return { kind: "superseded", reason: "GROUP_LEAVE_RELAY_NOT_A_LEAVE" };
    }
    if (link.seq !== s.head!.link.seq + 1 || !eq(link.prevStateHash, s.head!.hash)) {
      return { kind: "superseded", reason: "GROUP_LEAVE_RELAY_STALE" };
    }
    const v = judgeLink(s.head, link, { ...this.deps.ruleContext(), groupLog: true });
    if (!v.ok) return { kind: "superseded", reason: v.reason };
    const rev = s.tailRev! + 1;
    let assembled;
    try {
      assembled = this.seal({
        clearBase: { v: 1, logId: s.logId, rev, prevHash: s.tailHash!, nonce: newNonce() },
        link,
        intentId,
        stateKey: cur.stateKey,
        adminSecret: null,
        layer: null,
        checkpoint: null,
        memberKeys: null,
        removal: null,
        attached: null,
        ownerCopy: null,
      });
    } catch (e) {
      if (e instanceof GlogEntryTooLargeError)
        return { kind: "superseded", reason: "GLOG_TOO_LARGE" };
      throw e;
    }
    const sec = (await this.deps.store.secrets(s.conversationId, tx)).find(
      x => x.kind === cur.tokenBase && x.keyCounter === cur.keyCounter,
    );
    if (!sec || !cur.rM) return { kind: "blocked", reason: "GROUP_LOG_NO_TOKEN" };
    const base = glogMemberKeys(sec.secret).tokenBase;
    const sig = glogTokenSign(
      base.seed,
      s.logId,
      s.setGen!,
      cur.rM,
      appendMessage(s.logId, rev, s.tailHash!, assembled.parts),
    );
    const tokenPub = glogTokenPublic(base.public, s.logId, s.setGen!, cur.rM);
    return {
      kind: "built",
      entry: toBuilt(assembled, tokenPub, sig, writeTokensFor(assembled.entryClass)),
    };
  }

  /**
   * A root entry: a restate of the owner's last verified state as the new head, its
   * own link after it (transfer, the owner's rejoin, delete), a rekey with a forced admin
   * key, the root chain fields and `admins_commit`, a full checkpoint, and `owner_copy`;
   * signed by the owner key and appended with no token. A rotation and the owner's
   * rejoin make the owner key of a fresh root this device drew the log's (`clear.owner`).
   */
  private async buildRoot(
    identity: AccountIdentityKeyPair,
    s: LogState,
    cur: GenKeys,
    intent: Extract<GroupLogIntent, { kind: "root" }>,
    intentId: string,
    tx: Tx,
  ): Promise<BuildResult> {
    if (!s.ownerPub) return { kind: "blocked", reason: "GROUP_LOG_NO_OWNER_KEY" };
    const ownerKeys = await this.deps.owner?.keysFor(s.conversationId, s.logId, s.ownerPub, tx);
    // No held root derives the log's owner key: this device is not (or no longer) the owner's.
    if (!ownerKeys) return { kind: "superseded", reason: "GROUP_NOT_THE_OWNER_KEY" };
    try {
      return await this.buildRootWith(identity, s, cur, intent, intentId, ownerKeys, tx);
    } finally {
      dropOwnerKeys(ownerKeys);
    }
  }

  private async buildRootWith(
    identity: AccountIdentityKeyPair,
    s: LogState,
    cur: GenKeys,
    intent: Extract<GroupLogIntent, { kind: "root" }>,
    intentId: string,
    ownerKeys: OwnerKeys,
    tx: Tx,
  ): Promise<BuildResult> {
    const st = this.deps.store;
    const admin = await st.adminLayer(s.conversationId, tx);
    if (!admin || !cur.adminSecret) return { kind: "blocked", reason: "GROUP_LOG_NO_ADMIN_LAYER" };
    const members = await st.memberKeys(s.conversationId, tx);
    const head = s.head!.link;
    const self = this.deps.selfUserId;
    const me = head.members.find(m => m.userId === self);
    if (!me || me.role !== "OWNER") return { kind: "superseded", reason: "GROUP_NOT_THE_OWNER" };
    const now = new Date(this.deps.nowMs()).toISOString();
    const demote = new Set(intent.demote ?? []);
    const remove = new Set(intent.remove ?? []);
    const restateFields: GroupStateLinkV4Fields = {
      suite: CURRENT_SUITE.id,
      conversationId: s.conversationId,
      seq: head.seq + 1,
      prevStateHash: s.head!.hash,
      kind: "restate",
      members: head.members
        .filter(m => !remove.has(m.userId))
        .map(m =>
          demote.has(m.userId) && m.role === "ADMIN" ? { ...m, role: "MEMBER" as const } : { ...m },
        ),
      settings: { ...head.settings },
      rooms: head.rooms.map(r => ({ ...r })),
      tierCerts: [...head.tierCerts],
      proof: null,
      authorUserId: self,
      createdAt: now,
    };
    const restate = signGroupStateLinkV4(restateFields, identity);
    const removalTargets = head.members.filter(m => remove.has(m.userId)).map(m => m.userId);

    // The link after the restate.
    let ext: SignedGroupStateLinkV4 | null = null;
    let extAttached: Uint8Array | null = null;
    let ownerChange: GlogClear["owner"] | undefined;
    let ownerKemAfter: GlogHybridPublic | null = s.ownerKemPub;
    const overrides = new Map<string, MemberKeyRecord>();
    let final: GlogClear["final"] | undefined;
    let moveTo: { logId: Uint8Array; genesisHash: Uint8Array } | null = null;
    const extend = (f: Partial<GroupStateLinkV4Fields>): SignedGroupStateLinkV4 =>
      signGroupStateLinkV4(
        {
          ...restateFields,
          seq: restateFields.seq + 1,
          prevStateHash: groupStateHashV4(restate),
          kind: "rekey",
          tierCerts: [],
          ...f,
        },
        identity,
      );
    // rotate-owner and owner-rejoin: the fresh root's owner key becomes the log's.
    if (
      intent.action === "rotate-owner" ||
      (intent.action === "owner-rejoin" && intent.ownerPubNext)
    ) {
      if (!intent.ownerPubNext) return { kind: "superseded", reason: "GROUP_ROTATION_WITHOUT_KEY" };
      const next = await this.deps.owner?.keysFor(
        s.conversationId,
        s.logId,
        bytesOfHexStrict(intent.ownerPubNext),
        tx,
      );
      if (!next) return { kind: "superseded", reason: "GROUP_ROTATION_ROOT_GONE" };
      ownerChange = {
        ownerGen: (s.ownerGen ?? 0) + 1,
        ownerPubNext: next.sign.public,
        ownerKemNext: { x25519: next.kem.x25519Public, mlkem: next.kem.mlkemPublic },
      };
      ownerKemAfter = ownerChange.ownerKemNext;
      dropOwnerKeys(next);
    }
    switch (intent.action) {
      case "restate":
      case "force-admin":
      case "rotate-owner":
        break;
      case "transfer": {
        if (!intent.offerHash)
          return { kind: "superseded", reason: "GROUP_TRANSFER_WITHOUT_OFFER" };
        const held = await st.offer(s.conversationId, bytesOfHexStrict(intent.offerHash), tx);
        if (!held) return { kind: "superseded", reason: "GROUP_TRANSFER_OFFER_UNKNOWN" };
        const offer = decodeOwnerOffer(held.offer);
        const heir = restateFields.members.find(m => m.userId === offer.accountId);
        if (!heir || heir.role !== "ADMIN" || heir.status !== "ACCEPTED") {
          return { kind: "superseded", reason: "GROUP_TRANSFER_HEIR_NOT_ADMIN" };
        }
        ext = extend({
          kind: "owner",
          members: restateFields.members.map(m =>
            m.userId === self
              ? { ...m, role: "ADMIN" as const }
              : m.userId === heir.userId
                ? { ...m, role: "OWNER" as const }
                : m,
          ),
          tierCerts: certsOf(intent.certs),
        });
        // The offer whole, so a reader that never applied its entry judges it.
        extAttached = held.offer;
        ownerChange = {
          ownerGen: (s.ownerGen ?? 0) + 1,
          ownerPubNext: offer.ownerPubNext,
          ownerKemNext: offer.ownerKemNext,
        };
        ownerKemAfter = offer.ownerKemNext;
        break;
      }
      case "owner-rejoin": {
        if (!intent.request) return { kind: "superseded", reason: "GROUP_REJOIN_REQUEST_MISSING" };
        const reqBytes = fromBase64(intent.request);
        const req = decodeRejoinRequest(reqBytes);
        if (req.claim.record.accountId !== self) {
          return { kind: "superseded", reason: "GROUP_OWNER_REJOIN_NOT_OWNERS" };
        }
        ext = extend({ kind: "rejoin" });
        extAttached = reqBytes;
        overrides.set(self, { ...req.claim.record, keysRev: s.tailRev! + 1 });
        break;
      }
      case "delete":
        ext = extend({ kind: "delete" });
        final = "delete";
        break;
      case "move":
        if (!intent.moveTo) return { kind: "superseded", reason: "GROUP_MOVE_WITHOUT_TARGET" };
        final = "move";
        moveTo = {
          logId: bytesOfHexStrict(intent.moveTo.logId),
          genesisHash: bytesOfHexStrict(intent.moveTo.genesisHash),
        };
        break;
    }
    const finalLink = ext ?? restate;
    // The judgement of the asserted state and of its extension, as every member will.
    const ctx = { ...this.deps.ruleContext(), groupLog: true as const };
    const rv = judgeRestate(restateFields, ctx, true);
    if (!rv.ok) return { kind: "superseded", reason: rv.reason };
    if (ext) {
      const xv = judgeLink(groupStateOf(restate), ext, ctx);
      if (!xv.ok) return { kind: "superseded", reason: xv.reason };
    }
    const rev = s.tailRev! + 1;
    const prevHash = s.tailHash!;
    const adminsNonce = randomBytes(32);
    const admins = finalLink.members
      .filter(m => m.status === "ACCEPTED" && (m.role === "OWNER" || m.role === "ADMIN"))
      .map(m => m.accountPublicKey);
    const removalNonce = removalTargets.length ? newNonce() : new Uint8Array(0);
    const set = this.buildSet({
      s,
      members,
      overrides,
      layer: admin.layer,
      link: finalLink,
      newInvites: [],
      invitedHeads: await this.invitedHeads(s.conversationId, tx),
      bans: admin.layer.bans,
      cause: "restate",
      rev,
      rotateAdmin: true,
      removedAdmins: head.members
        .filter(m => remove.has(m.userId) && m.role === "ADMIN")
        .map(m => m.userId),
      intentId,
      ownerKemAfter,
      removalNonce,
      forceFull: true,
      lastRoot: { rev, entryHash: ZERO_HASH, adminsNonce, admins },
      ownerChainAfter: ownerChange
        ? [...s.ownerChain, { gen: ownerChange.ownerGen, pub: ownerChange.ownerPubNext, rev }]
        : s.ownerChain,
    });
    if (set.kind !== "ok") return set;
    const ownerCopy = ownerKemAfter
      ? sealOwnerCopy(s.logId, rev, ownerKemAfter, {
          stateHash: groupStateHashV4(finalLink),
          adminsNonce,
        })
      : null;
    let assembled;
    try {
      assembled = this.seal({
        clearBase: {
          v: 1,
          logId: s.logId,
          rev,
          prevHash,
          nonce: newNonce(),
          set: set.set,
          admin: set.adminRotation,
          ...(ownerChange ? { owner: ownerChange } : {}),
          root: {
            rootSeq: (s.lastRoot?.rootSeq ?? 0) + 1,
            prevRootHash: s.lastRoot?.hash ?? ZERO_HASH,
            adminsCommit: adminsCommit(adminsNonce, admins),
          },
          restate: true,
          ...(final ? { final } : {}),
        },
        link: restate,
        intentId,
        stateKey: set.stateKey,
        adminSecret: set.adminSecret,
        layer: set.layer,
        checkpoint: set.checkpoint,
        memberKeys: null,
        removal: removalTargets.length
          ? {
              link: encodeSignedGroupStateLinkV4(restate),
              stateKeyOld: cur.stateKey,
              nonce: removalNonce,
            }
          : null,
        signOwner: m => ed25519Sign(ownerKeys.sign.seed, m),
        attached: ext ? encodeRootExtension(encodeSignedGroupStateLinkV4(ext), extAttached) : null,
        ownerCopy,
        moveTo,
      });
    } catch (e) {
      if (e instanceof GlogEntryTooLargeError)
        return { kind: "superseded", reason: "GLOG_TOO_LARGE" };
      throw e;
    }
    return {
      kind: "built",
      entry: {
        ...toBuilt(assembled, new Uint8Array(32), new Uint8Array(64), 0),
        ownerAppend: true,
      },
    };
  }

  /** A rekey's set. */
  private buildSet(a: {
    s: LogState;
    members: Map<string, StoredMemberKeys>;
    /** Keys a rejoin records in this very entry: wrapped to instead of the stored ones. */
    overrides: Map<string, MemberKeyRecord>;
    layer: AdminLayer;
    link: SignedGroupStateLinkV4;
    newInvites: Array<{ userId: string; secret: Uint8Array; rosterHead: RosterHead }>;
    /** Every invitee's attested head this device holds (Rev. 25 #4), for the checkpoint. */
    invitedHeads: Map<string, RosterHead>;
    bans: BanRow[];
    cause: RekeyCause;
    rev: number;
    rotateAdmin: boolean;
    removedAdmins: string[];
    intentId: string;
    /** The owner key chain's `owner_kem` AFTER the entry (the new owner's on a transfer). */
    ownerKemAfter: GlogHybridPublic | null;
    removalNonce: Uint8Array;
    forceFull: boolean;
    /** A root entry's own admins list (its checkpoint names itself). */
    lastRoot: Checkpoint["lastRoot"] | null;
    ownerChainAfter: KeyChainLink[];
  }):
    | {
        kind: "ok";
        set: NonNullable<GlogClear["set"]>;
        adminRotation?: NonNullable<GlogClear["admin"]>;
        stateKey: Uint8Array;
        adminSecret: Uint8Array;
        layer: AdminLayer;
        checkpoint: Checkpoint;
      }
    | { kind: "blocked"; reason: string } {
    const { s, link } = a;
    const gen = s.setGen! + 1;
    const ctx = wrapContext(s.logId, gen);
    const stateKey = randomBytes(32);
    const adminSecret = randomBytes(32);
    const adminSignSeed = a.rotateAdmin ? randomBytes(32) : a.layer.adminSignSeed;
    const tokens: Uint8Array[] = [];
    const wraps: Uint8Array[] = [];
    const tokenMap: Array<{ accountId: string; tokenPub: Uint8Array }> = [];
    const setIndex: SetIndexRow[] = [];
    const cpMembers: CheckpointMember[] = [];
    const now = this.deps.nowMs();
    // Full every `fullEvery` entries or 7 days, and whenever the entry makes a
    // manager: a new admin must hold every member's publics to wrap to them, and one that
    // anchored after the last full checkpoint holds only hashes (decided here, see header).
    //
    // The server lands at most GLOG_FULL_CHECKPOINTS_PER_DAY full checkpoints a day per log.
    // Once the day's are used, a due full (the 64 entries, the 7
    // days, a promotion) is written light and the next full checkpoint after the day turns
    // carries the keys; a promoted admin meanwhile takes the publics it lacks from the members'
    // slots and boxes (`box_pub` rides every light member, so it can reach everyone). A root
    // entry (`forceFull`) and the log's first rekey are full regardless: a root entry is under
    // the owner's own cap (20 a day), and with no full checkpoint yet nothing could be judged.
    const fullsUsed = s.fullsToday?.day === utcDayOf(now) ? s.fullsToday.count : 0;
    const due =
      a.rev - (s.lastFull?.rev ?? 0) >= (this.deps.fullEvery ?? FULL_EVERY_DEFAULT) ||
      now - (s.lastFull?.ms ?? 0) >= FULL_MAX_AGE_MS ||
      makesManager(s.head!.link, link) ||
      s.fullOwed;
    const full = a.forceFull || !s.lastFull || (due && fullsUsed < GLOG_FULL_CHECKPOINTS_PER_DAY);
    const oldInvites = new Map(
      a.layer.setIndex
        .filter((r): r is Extract<SetIndexRow, { kind: "invite" }> => r.kind === "invite")
        .map(r => [r.accountId, r]),
    );
    for (const m of link.members) {
      const rM = randomBytes(32);
      const seedM = randomBytes(32);
      let base: Uint8Array;
      let wrapPub: GlogHybridPublic;
      if (m.status === "ACCEPTED") {
        const override = a.overrides.get(m.userId);
        const record = override ?? a.members.get(m.userId)?.record ?? null;
        if (!record) return { kind: "blocked", reason: `GROUP_KEYS_UNKNOWN ${m.userId}` };
        // A rejoin recorded in this entry is made now (its link's `createdAt`).
        const keysAtMs = override
          ? Date.parse(link.createdAt)
          : (a.members.get(m.userId)?.keysAtMs ?? 0);
        base = record.tokenBase;
        wrapPub = record.wrapPub;
        setIndex.push({
          kind: "member",
          accountId: m.userId,
          keyCounter: record.keyCounter,
          rM,
          seedM,
        });
        cpMembers.push(
          full
            ? { kind: "full", record, keysAtMs }
            : {
                kind: "light",
                accountId: m.userId,
                keyHash: memberKeyHash(record),
                boxPub: record.boxPub,
                rosterHead: record.rosterHead,
                keysRev: record.keysRev,
                keysAtMs,
              },
        );
      } else {
        const fresh = a.newInvites.find(x => x.userId === m.userId);
        const old = oldInvites.get(m.userId);
        let inviteWrapPub: GlogHybridPublic;
        let inviteBasePub: Uint8Array;
        let inviter: string;
        let lapsed = false;
        if (fresh) {
          const k = glogMemberKeys(fresh.secret);
          inviteWrapPub = hybridOf(k.wrapKem);
          inviteBasePub = k.tokenBase.public;
          inviter = this.deps.selfUserId;
        } else if (old) {
          inviteWrapPub = old.inviteWrapPub;
          inviteBasePub = old.inviteBasePub;
          inviter = old.inviter;
          // The removal of an admin lapses its open invitations in the same entry.
          lapsed = old.lapsed || a.removedAdmins.includes(old.inviter);
        } else {
          return { kind: "blocked", reason: `GROUP_INVITE_UNKNOWN ${m.userId}` };
        }
        setIndex.push({
          kind: "invite",
          accountId: m.userId,
          rM,
          seedM,
          inviteWrapPub,
          inviteBasePub,
          inviter,
          lapsed,
        });
        if (lapsed) continue;
        base = inviteBasePub;
        wrapPub = inviteWrapPub;
      }
      const token = glogTokenPublic(base, s.logId, gen, rM);
      const manager = m.status === "ACCEPTED" && (m.role === "OWNER" || m.role === "ADMIN");
      tokens.push(token);
      tokenMap.push({ accountId: m.userId, tokenPub: token });
      wraps.push(
        sealToKey({
          label: WRAP_LABEL,
          context: ctx,
          recipient: { form: "hybrid", x25519Public: wrapPub.x25519, mlkemPublic: wrapPub.mlkem },
          plaintext: encodeWrapPlain({ stateKey, rM, adminSecret: manager ? adminSecret : null }),
          classBytes: WRAP_CLASS_BYTES,
          seed: seedM,
        }),
      );
    }
    const seedOwner = randomBytes(32);
    const ownerWrap = a.ownerKemAfter
      ? sealToKey({
          label: OWNER_WRAP_LABEL,
          context: ctx,
          recipient: {
            form: "hybrid",
            x25519Public: a.ownerKemAfter.x25519,
            mlkemPublic: a.ownerKemAfter.mlkem,
          },
          plaintext: encodeOwnerWrapPlain(stateKey, adminSecret),
          classBytes: WRAP_CLASS_BYTES,
          seed: seedOwner,
        })
      : new Uint8Array(0);
    const adminRotation = a.rotateAdmin
      ? { adminGen: (s.adminGen ?? 0) + 1, adminPubNext: ed25519PublicKey(adminSignSeed) }
      : undefined;
    const adminChain: KeyChainLink[] = adminRotation
      ? [
          ...s.adminChain,
          { gen: adminRotation.adminGen, pub: adminRotation.adminPubNext, rev: a.rev },
        ]
      : s.adminChain;
    // Rev. 25 #4: every pending invitee with the head its invite recorded, so a reader that
    // anchors after the invite can judge the accept.
    const invited: Checkpoint["invited"] = [];
    for (const m of link.members) {
      if (m.status !== "INVITED") continue;
      const head =
        a.newInvites.find(n => n.userId === m.userId)?.rosterHead ?? a.invitedHeads.get(m.userId);
      if (!head) return { kind: "blocked", reason: `GROUP_INVITE_HEAD_UNKNOWN ${m.userId}` };
      invited.push({ accountId: m.userId, rosterHead: head });
    }
    let checkpoint: Checkpoint = {
      invited,
      full,
      headLink: null,
      headHash: groupHashOf(link),
      members: cpMembers,
      tokenMap,
      lastRoot: a.lastRoot ?? {
        rev: s.lastRoot?.rev ?? 0,
        entryHash: s.lastRoot?.hash ?? ZERO_HASH,
        adminsNonce: s.lastRoot?.nonce ?? new Uint8Array(32),
        admins: s.lastRoot?.admins ?? [],
      },
      anchoredOn:
        s.mode === "anchor" && s.anchor
          ? {
              rev: s.anchor.rev,
              entryHash: s.anchor.hash,
              chainAuthors: [...s.anchor.chain, s.anchor.author],
            }
          : null,
      cause: a.cause,
      adminChain,
      ownerChain: a.ownerChainAfter,
    };
    if (this.deps.falsifyCheckpoint)
      checkpoint = this.deps.falsifyCheckpoint(checkpoint, a.intentId);
    let set = { setGen: gen, tokens: shuffled(tokens), wraps: shuffled(wraps), ownerWrap };
    if (this.deps.falsifySet) set = this.deps.falsifySet(set, a.intentId);
    return {
      kind: "ok",
      set,
      adminRotation,
      stateKey,
      adminSecret,
      layer: {
        adminSignSeed,
        setIndex,
        seedOwner: a.ownerKemAfter ? seedOwner : new Uint8Array(0),
        bans: a.bans,
        removalNonce: a.removalNonce,
      },
      checkpoint,
    };
  }

  /** The body sealed to its class, the admin layer under `admin_secret[g']`. */
  private seal(i: {
    clearBase: Omit<GlogClear, "sealedLen">;
    link: SignedGroupStateLinkV4;
    intentId: string;
    stateKey: Uint8Array;
    adminSecret: Uint8Array | null;
    layer: AdminLayer | null;
    checkpoint: Checkpoint | null;
    memberKeys: Uint8Array | null;
    removal: { link: Uint8Array; stateKeyOld: Uint8Array; nonce?: Uint8Array } | null;
    signAdmin?: (m: Uint8Array) => Uint8Array;
    signOwner?: (m: Uint8Array) => Uint8Array;
    attached: Uint8Array | null;
    ownerCopy: Uint8Array | null;
    moveTo?: { logId: Uint8Array; genesisHash: Uint8Array } | null;
  }) {
    // The admin layer's key binds the clear body, whose `sealed_len` depends on the body's
    // length; the layer's length does not depend on its key, so it is measured with a
    // provisional one, then sealed for real under the final clear.
    const layerPlain = i.layer ? encodeAdminLayer(i.layer) : null;
    const bodyOf = (adminLayer: Uint8Array | null) =>
      encodeBody({
        intentId: i.intentId,
        link: encodeSignedGroupStateLinkV4(i.link),
        adminLayer,
        checkpoint: i.checkpoint ? encodeCheckpoint(i.checkpoint) : null,
        memberKeys: i.memberKeys,
        moveTo: i.moveTo ?? null,
        attached: i.attached,
        ownerCopy: i.ownerCopy,
      });
    // A full checkpoint marks its clear (`full`) and may use the 2 MiB class; a light rekey 512 KiB.
    if (i.clearBase.set && i.checkpoint?.full) i.clearBase = { ...i.clearBase, full: true };
    const maxClass = i.clearBase.set
      ? i.clearBase.full
        ? GLOG_MAX_CLASS_SET
        : GLOG_MAX_CLASS_LIGHT_SET
      : GLOG_MAX_CLASS_NO_SET;
    const provisional = layerPlain ? sealLayer(new Uint8Array(32), layerPlain) : null;
    const first = assembleEntry({
      clear: i.clearBase,
      body: bodyOf(provisional),
      stateKey: i.stateKey,
      removal: i.removal ?? undefined,
      signAdmin: i.signAdmin,
      signOwner: i.signOwner,
      maxClass,
    });
    if (!layerPlain) return first;
    const clearBody = encodeClearBody(first.clear);
    const lk = layerKey(
      i.adminSecret!,
      i.clearBase.logId,
      ADMIN_LAYER_LABEL,
      i.clearBase.rev,
      i.clearBase.prevHash,
      clearBody,
    );
    const sealedLayer = sealLayer(lk, layerPlain);
    const again = assembleEntry({
      clear: { ...i.clearBase },
      body: bodyOf(sealedLayer),
      stateKey: i.stateKey,
      removal: i.removal ?? undefined,
      signAdmin: i.signAdmin,
      signOwner: i.signOwner,
      maxClass,
    });
    if (again.clear.sealedLen !== first.clear.sealedLen)
      throw new Error("glog: the admin layer moved the class");
    return again;
  }
}

function draftOf(head: GroupStateLinkV4Fields) {
  return {
    members: head.members.map((m): GroupMemberV4 => ({ ...m })),
    settings: { ...head.settings },
    rooms: head.rooms.map(r => ({ ...r })),
  };
}

/** A demotion, or the removal of an admin, rotates the admin key. */
function rotatesAdminKey(before: GroupStateLinkV4Fields, after: SignedGroupStateLinkV4): boolean {
  const now = new Map(after.members.map(m => [m.userId, m]));
  return before.members.some(m => {
    if (m.role !== "ADMIN") return false;
    const a = now.get(m.userId);
    return !a || a.role !== "ADMIN";
  });
}

const groupHashOf = (l: GroupStateLinkV4Fields): Uint8Array => groupStateHashV4(l);

function toBuilt(
  a: ReturnType<typeof assembleEntry>,
  tokenPub: Uint8Array,
  tokenSig: Uint8Array,
  writeTokens: number,
): BuiltEntry {
  return {
    rev: a.rev,
    prevHash: toBase64(a.prevHash),
    clear: toBase64(a.parts.clear),
    sealed: toBase64(a.parts.sealed),
    removalSealed: a.parts.removalSealed ? toBase64(a.parts.removalSealed) : null,
    tokenPub: toBase64(tokenPub),
    tokenSig: toBase64(tokenSig),
    writeTokens,
  };
}
