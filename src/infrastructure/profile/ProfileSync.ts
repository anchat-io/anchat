/**
 * ProfileSync — the read path of the encrypted profile.
 *
 * A device pulls the profile of an account it is RELATED to, when it needs it —
 * never a broadcast, never a browse. It is the ONLY writer of a peer's profile
 * columns on the local `users` row (`profileRows.ts`); every screen keeps
 * reading that row, so the render path still never touches the network.
 *
 * WHEN IT ASKS (coalesced, single flight, 50 ids a call):
 *   - a participant row made a stub `users` row (`PROFILE_WANTED`) — how a
 *     related account that has NO row yet learns its profile;
 *   - a conversation opens, a profile screen opens, the app comes forward
 *     (peers not checked in the last 24 hours);
 *   - a grant was just stored (a key arrived), a sibling device of the owner
 *     published (`profile.updated`), or an answer to a want arrived;
 *   - the owner's device mailed a change notice (`profile.changed`): its profile moved to a version above the one this device holds.
 *
 * WHAT IT CHECKS before a byte reaches the row is the reader rule
 * (`openProfileBlob`): the signer is a device of the owner's VERIFIED roster
 * (`profileSigner.ts`), the signature verifies, the version is not a rollback,
 * the epoch matches the key held, the box opens, and the plaintext agrees with
 * its header. Each way to fail is its own NAMED state: written to
 * `users.profile_state` while the row has no profile, and logged under its own
 * name either way. A profile FIELD is never logged.
 *
 * WHERE IT ASKS, by `readRelationOf` alone: a CONTACT
 * (delivery) through the door they handed us (`door.profile`, one call per
 * contact); this account itself and a group co-member who is not a contact
 * (account) through `profile.fetch`, which the server answers only on the
 * account plane. An account this device holds NO relation with (a stranger a
 * private lookup found, a closed contact with no shared group) is asked
 * NOWHERE: `profile.fetch` naming it would tell the server whom this account
 * looks up. Its row stays as it is and is read when a
 * relation appears (a request, a participant row: `PROFILE_WANTED`). A contact
 * whose door we do not hold open is NOTHING KNOWN: nothing is written, the row
 * stays as it was, and the next pass asks again — never an empty profile and
 * never `no_shared_conversation`, which is the account plane's word for "not
 * related".
 *
 * WHAT IT HANDS ITS SIBLINGS. A contact read live at a version above every one
 * the row held queues the own-device keyring's write in the apply's own transaction
 * (`queueKeyring`, coalesced), so the account's other devices — a new one included, and one
 * recovered with the words once the root escrow exists — draw the name this
 * device read even when no door to the contact is open anywhere. What the keyring brings
 * back the other way is written here too (`applySnapshots`): this is the one writer.
 *
 * ONLY WHEN THE DEVICE ACTS FOR ITS ACCOUNT (`acts`: a member of its roster
 * with the session bound — "An account acts only once it is
 * live"). A request made before that is kept and runs when it starts to.
 */
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { suiteRefusalVerdict, unhandledSuiteRefusal } from "@/data/crypto/v2/cipherSuite";
import {
  ProfileRefusal,
  openProfileBlob,
  profilePairDigestHex,
  type HeldProfileKey,
  type OpenOutcome,
} from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import {
  ProfileWireError,
  decodeProfileBlob,
  type ProfileContent,
} from "@/data/crypto/v2/profileWire";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import { isStopError } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import type { DoorProfiles } from "@/infrastructure/delivery/doorProfile";
import { relatedUserSql, type Relation } from "@/infrastructure/delivery/planeOf";
import type { ProfileSnapshot } from "@/data/crypto/v2/profileKeyring";
import {
  applyPeerProfile,
  applySiblingSnapshot,
  layOwnServerFields,
  setProfileState,
  type ProfileState,
} from "./profileRows";
import {
  PROFILE_FIELDS,
  fieldsStillOwn,
  type ProfileField,
} from "@/core/use-cases/profile/profileContent";
import {
  PROFILE_PUBLISH_OP,
  carriesTypedFields,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { noteRestoreProfile } from "@/data/repositories/AccountRestoreRepository";
import { ensureStubOfParticipant } from "@/data/repositories/userStub";
import { ProfileSignerNotPublishedError, type SignerKeyResolver } from "./profileSigner";

export type ProfileFetchReason =
  | "conversation-open"
  | "member-row"
  | "foreground"
  | "profile-screen"
  | "grant-stored"
  | "sibling-updated"
  | "want-answered"
  | "request-administered"
  | "owner-changed"
  /** A publish of this account settled or was refused: fields it held back are laid now. */
  | "own-publish-settled"
  | "boot";

/**
 * `profile.updated` on this account's own topic means a sibling device published
 * (payload-less on purpose, like `PROFILE_WANTED`): the account's own profile is
 * read again.
 */
export const PROFILE_SIBLING_UPDATED = "profile_sibling_updated";

/** What `profile.fetch` answers. */
interface FetchedProfile {
  user_id?: unknown;
  status?: unknown;
  epoch?: unknown;
  version?: unknown;
  full_blob?: unknown;
  card_blob?: unknown;
  /** For a signer the account revoked after it signed: what it is judged by. */
  signer_evidence?: unknown;
}

/** The server caps a call at 50 ids (profile-fetch). */
export const PROFILE_FETCH_BATCH = 50;
/** A peer is looked at again after this long (foreground / conversation open). */
export const PROFILE_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
/** A bare row is asked for again no sooner than this, whatever woke the sweep. */
export const PROFILE_RETRY_AFTER_MS = 30_000;
/** How many blobs waiting for their key are kept at most (`keepForKey`). */
export const KEPT_BLOBS_MAX = 64;

export interface ProfileSyncDeps {
  selfUserId: () => string | null;
  /** The device acts for its account right now (a roster member, session bound). */
  acts: () => boolean;
  rpc: Pick<RpcClient, "invoke">;
  /**
   * `readRelationOf` for a whole batch, in one statement, from everything committed
   * (`committedReadRelationsOf`): a contact is read through its door, a group co-member by
   * `profile.fetch`, an account with neither relation not at all. A contact we asked who has not
   * answered holds no door to read through: it is read as the public group we share with it
   * would be.
   */
  readRelationsOf: (userIds: readonly string[]) => Promise<ReadonlyMap<string, Relation>>;
  /** `door.profile` on a contact's door (`doorProfile.ts`). */
  doorProfiles: Pick<DoorProfiles, "read">;
  /**
   * A contact's door answered `ACCOUNT_VANISHED` with its proof: the same judge the
   * delivery uses (`PeerVanished`), which erases the contact only when the proof verifies.
   * A profile read is a door op like a send, so it ends the contact the same way (a vanished friend read four times stayed a friend, and its username was taken anew).
   */
  peerVanished?: (input: {
    userId: string;
    proof: unknown;
  }) => Promise<"vanished" | "unverifiable">;
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
    getAllFresh<T>(sql: string, args?: readonly unknown[]): Promise<T[]>;
  };
  keys: Pick<ProfileKeyRepository, "getInboundFresh" | "getOwnFresh">;
  signerKey: SignerKeyResolver;
  /**
   * The fields this account's `profile.publish` rows still carry — pending, in flight or parked
   * (`OutboxRepository.unsettledOrParkedPayloads` read through `readProfilePublishPayload`), in
   * the caller's transaction: each holds a value the person typed, which a blob read from the
   * server must not overwrite. Every other field of the own blob is laid.
   */
  carriedFields: (userId: string, tx: Tx) => Promise<readonly CarriedField[]>;
  /**
   * An authentic blob this device holds no (or too old a) key for: the
   * distribution layer sends a `profile.want` (ProfileDistribution).
   */
  onKeyMissing?: (e: {
    ownerUserId: string;
    tier: ProfileTier;
    heldEpoch: number;
    /**
     * `own-refused`: THIS account's own blob could not be judged (refused, or its signer could
     * not be resolved) while this device holds no root. The root's restore (the escrow, a
     * sibling) never depends on the own blob opening.
     */
    reason: "grant-missing" | "key-stale" | "own-refused";
  }) => void;
  /**
   * THIS account's own read answered `not_published` and this device holds the root: the own
   * profile is reconciled (`reconcileOwnProfile`: a publish of the local row is queued unless one
   * is on its way, a version was recorded, or the row has no name). Awaited; a failure is said
   * and the next own read asks again.
   */
  onOwnNotPublished?: (userId: string) => Promise<unknown>;
  /**
   * Queue the own-device keyring's write in the caller's transaction (`ProfileKeyring.queuePublish`):
   * a contact's profile was read at a version no device of the account had carried.
   */
  queueKeyring: (tx: Tx) => Promise<void>;
  /** A job of the stack: ended and awaited by its shutdown (`lifetime.run`). */
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  isRunning: () => boolean;
  now?: () => number;
}

/** One tier of a served profile, as the reader rule opens it, and what it is judged by. */
interface ServedBlob {
  tier: ProfileTier;
  bytes: Uint8Array;
  /** The digest of the pair it was served in (`profilePairDigestHex`). */
  pairDigestHex: string;
  /** For a signer the account revoked after it signed: what it is judged by. */
  evidence: unknown;
}

interface RowInfo {
  user_id: string;
  profile_version: number | null;
  profile_digest: string | null;
  profile_tier: number | null;
}

export class ProfileSync {
  private readonly wanted = new Set<string>();
  private sweepAsked = false;
  private staleSweepAsked = false;
  private forced = new Set<string>();
  /**
   * Told by the owner that its profile moved (`owner-changed`): asked again even when this run
   * has already asked for it — that answer may be of the version before the notice. The "have"
   * hint stays: the server answers `up_to_date` if the read already got it.
   */
  private readonly changed = new Set<string>();
  /** Asked for in the pass loop now running: a second trigger in the same loop is the same question. */
  private readonly askedThisRun = new Set<string>();
  /**
   * Forced ids read ahead of the pass in hand (`readForcedAhead`): that pass does not read them
   * again. Cleared as each pass starts, so a later ask of the same id is read by the next one.
   */
  private readonly readAhead = new Set<string>();
  private readingAhead = false;
  private draining = false;
  private rerun = false;
  private started = false;
  private readonly lastTried = new Map<string, number>();
  /**
   * Contacts whose first keyless read was left to their grant (`fetchBatch`). A
   * request and an accept carry their grant in a deposit of its own, a moment
   * behind: a read made between the two found no key and sent the owner a
   * `profile.want` it had already answered — a deposit, so a push on the
   * owner's phone for nothing. Held once per contact: the
   * grant's arrival reads (`grant-stored`), and a grant that never came is
   * wanted by the next look, `PROFILE_RETRY_AFTER_MS` later.
   */
  private readonly leftToGrant = new Set<string>();
  /** Ids of the pass in hand that only the bare sweep asked for (nobody named them). */
  private readonly sweptOnly = new Set<string>();
  private readonly lastChecked = new Map<string, number>();
  /**
   * Blobs served and not opened for want of their key, by account (`keepForKey`); memory only,
   * as the rest of this class's state: a restart reads again.
   */
  private readonly keptForKey = new Map<string, ServedBlob>();
  /** Accounts whose key arrived: the next read opens the kept blob first (`openKeptBlob`). */
  private readonly openKept = new Set<string>();

  constructor(private readonly deps: ProfileSyncDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  start(): void {
    this.started = true;
    this.sweepAsked = true;
    // Once per run: peers' profiles are looked at again (cheap: `up_to_date`).
    this.staleSweepAsked = true;
    this.kick();
  }

  stop(): void {
    this.started = false;
    for (const timer of this.grantWindowTimers.values()) clearTimeout(timer);
    this.grantWindowTimers.clear();
    this.leftToGrant.clear();
    this.sweptOnly.clear();
    this.keptForKey.clear();
    this.openKept.clear();
    this.readAhead.clear();
    this.wanted.clear();
    this.forced.clear();
    this.changed.clear();
    this.sweepAsked = false;
    this.staleSweepAsked = false;
  }

  /**
   * Ask for these accounts' profiles. Explicit: asked now, whatever was tried
   * lately (neither `lastTried` nor `lastChecked` is read here: those bound the
   * sweeps) — except that a request with no id is a no-op. `grant-stored` and
   * `want-answered` also drop the "have" hint, so a key that just arrived is
   * used on the version the device already holds; so does `request-administered`: a join requester this account now decides on is read in full, so a
   * key it lacks shows as `grant-missing` and is asked for, even when the device
   * already holds the version; `owner-changed` is asked again even inside a run that
   * already asked (`changed`).
   */
  request(userIds: readonly string[], reason: ProfileFetchReason): void {
    if (userIds.length === 0) return;
    const force =
      reason === "grant-stored" ||
      reason === "want-answered" ||
      reason === "request-administered" ||
      reason === "own-publish-settled";
    for (const id of userIds) {
      if (!id) continue;
      this.wanted.add(id);
      if (force) this.forced.add(id);
      // The grant this read was left to has come: the next left-to-grant decision for
      // this contact is a new one, and its timer has nothing left to look for.
      // MUTATION: kept — a later bare read of this contact is never left to a grant
      // again, and its timer fires for a contact that was already read.
      if (reason === "grant-stored") {
        if (this.keptForKey.has(id)) this.openKept.add(id);
        this.leftToGrant.delete(id);
        const timer = this.grantWindowTimers.get(id);
        if (timer) clearTimeout(timer);
        this.grantWindowTimers.delete(id);
      }
      if (reason === "owner-changed") this.changed.add(id);
    }
    if (reason === "boot" || reason === "foreground") this.staleSweepAsked = true;
    this.kick();
  }

  /**
   * A publish of this account settled (landed) or was refused: the own blob is read
   * again, so the fields that publish held back from it are laid.
   */
  ownPublishSettled(): void {
    const self = this.deps.selfUserId();
    if (self) this.request([self], "own-publish-settled");
  }

  /**
   * A conversation opened: its members whose profile is missing or was
   * not looked at in 24 hours. Asked of the database, so an open of a chat whose
   * members are all current asks the server nothing.
   */
  requestConversation(conversationId: string): void {
    this.deps.run(
      "profile.request_conversation",
      async () => {
        const members = await this.deps.db.getAllFresh<{ user_id: string; has: number }>(
          `SELECT p.user_id AS user_id, (u.profile_version IS NOT NULL) AS has
             FROM conversation_participants p
             LEFT JOIN users u ON u.user_id = p.user_id
            WHERE p.conversation_id = ? AND p.left_at IS NULL`,
          [conversationId],
        );
        const t = this.now();
        const due = members
          .filter(m => {
            if (!m.has) return true;
            const checked = this.lastChecked.get(m.user_id);
            return checked === undefined || t - checked >= PROFILE_REFRESH_AFTER_MS;
          })
          .map(m => m.user_id);
        this.request(due, "conversation-open");
      },
      err => logStepFailure("profile.request_conversation_failed", err),
    );
  }

  /**
   * People on screen — a group's members, the people asking to join it — whose row holds no
   * profile (a stub, or a named state such as `profile-not-published`): asked again, each no
   * sooner than `PROFILE_RETRY_AFTER_MS` after its last ask, so a list drawn again and again asks
   * once. A row that holds a profile is left to the 24-hour look. A bare row was asked again only
   * by a sweep a new row woke: a requester read before their first publish landed kept "nobody"
   * until something unrelated swept.
   */
  requestBareShown(userIds: readonly string[]): void {
    const ids = [...new Set(userIds.filter(id => id !== ""))];
    if (ids.length === 0) return;
    this.deps.run(
      "profile.request_shown",
      async () => {
        const marks = ids.map(() => "?").join(", ");
        const bare = await this.deps.db.getAllFresh<{ user_id: string }>(
          `SELECT user_id FROM users WHERE user_id IN (${marks}) AND profile_version IS NULL`,
          ids,
        );
        const t = this.now();
        const due = bare
          .map(r => r.user_id)
          .filter(id => {
            const tried = this.lastTried.get(id);
            // MUTATION: not throttled — every redraw of a list asks the server again.
            return tried === undefined || t - tried >= PROFILE_RETRY_AFTER_MS;
          });
        this.request(due, "member-row");
      },
      err => logStepFailure("profile.request_shown_failed", err),
    );
  }

  /**
   * The readable username THIS account's profile on the server holds, or `null` when it never
   * published one. It opens the owner's own `full` blob with
   * the owner's own key through the whole reader rule and writes NOTHING: the caller decides
   * what to do with the name (`restoreRefusedUsername`). Anything that is not "opened" or "not
   * published" throws by its name — a blob this device cannot read is not "no name".
   */
  async readOwnUsername(): Promise<string | null> {
    const content = await this.readOwnContent();
    return content === null ? null : content.username;
  }

  /**
   * The whole profile THIS account's server copy holds, opened with the owner's own key, or
   * `null` when none was ever published — for the restore of a refused publish as
   * for a refused rename. Writes nothing; anything that is not "opened" or "not published"
   * throws by its name.
   */
  async readOwnContent(): Promise<ProfileContent | null> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("ProfileSync.readOwnContent: no account");
    const answer = (await this.deps.rpc.invoke("profile.fetch", { user_ids: [self], have: {} })) as
      { profiles?: FetchedProfile[] } | undefined;
    const entry = answer?.profiles?.find(p => p.user_id === self);
    if (!entry) throw new Error("profile.fetch did not answer for the account itself");
    if (entry.status === "not_published") return null;
    if (
      entry.status !== "ok" ||
      typeof entry.full_blob !== "string" ||
      typeof entry.card_blob !== "string"
    ) {
      throw new Error(`own profile is not readable: status ${String(entry.status)}`);
    }
    const bytes = fromBase64(entry.full_blob);
    const header = decodeProfileBlob(bytes);
    const signer = await this.deps.signerKey(self, header.signerDeviceId, {
      rosterVersion: header.rosterVersion,
      profileVersion: header.version,
      pairDigestHex: profilePairDigestHex(bytes, fromBase64(entry.card_blob)),
      remembered: false,
      evidence: entry.signer_evidence,
    });
    const fullKey = await this.heldKey(self, PROFILE_TIER_FULL);
    const outcome = openProfileBlob({
      userId: self,
      blob: bytes,
      signerKeyOf: id => (id === header.signerDeviceId ? signer : null),
      applied: null,
      held: t => (t === PROFILE_TIER_FULL ? fullKey : null),
    });
    if (outcome.status !== "opened") {
      throw new Error(`own profile did not open: ${outcome.status}`);
    }
    const { suite: _suite, userId: _u, epoch: _e, version: _v, ...content } = outcome.plaintext;
    return content;
  }

  /**
   * Write the last-read profiles a sibling device carried in the own-device keyring, in
   * the keyring's merge transaction: each only over a row that holds an older version, named
   * `profile-from-sibling` (`applySiblingSnapshot`). Answers how many rows it wrote.
   */
  async applySnapshots(tx: Tx, snapshots: readonly ProfileSnapshot[]): Promise<number> {
    const self = this.deps.selfUserId();
    let written = 0;
    for (const s of snapshots) {
      // The account's own row is the owner's: never a sibling's word about a peer.
      if (s.ownerUserId === self) continue;
      const result = await applySiblingSnapshot(tx, s);
      if (result.kind === "applied") written += 1;
    }
    return written;
  }

  /**
   * One timer per contact left to its grant: a contact deferred later opens its own retry
   * window, and the look of an earlier one finds it still inside it. `stop` clears them all.
   */
  private readonly grantWindowTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private lookAgainAfterGrantWindow(userId: string): void {
    if (this.grantWindowTimers.has(userId)) return;
    this.grantWindowTimers.set(
      userId,
      setTimeout(() => {
        this.grantWindowTimers.delete(userId);
        this.requestBare();
      }, PROFILE_RETRY_AFTER_MS + 1_000),
    );
  }

  /** Ask the database which rows are bare (a stub, a placeholder) and fetch them. */
  requestBare(): void {
    this.sweepAsked = true;
    this.kick();
  }

  /** Look again at peers not checked in 24 hours (foreground). */
  requestStale(): void {
    this.staleSweepAsked = true;
    this.kick();
  }

  private kick(): void {
    if (!this.started) return;
    if (this.draining) {
      this.rerun = true;
      return;
    }
    this.draining = true;
    this.deps.run(
      "profile.sync",
      async () => {
        try {
          do {
            this.rerun = false;
            if (!this.started || !this.deps.isRunning() || !this.deps.acts()) return;
            await this.pass();
          } while (this.rerun);
        } finally {
          this.askedThisRun.clear();
          this.draining = false;
        }
      },
      err => logStepFailure("profile.sync_failed", err),
    );
  }

  /** One pass over everything asked for. Public for the tests that drive it without a timer. */
  async pass(): Promise<void> {
    this.readAhead.clear();
    const ids = await this.collect();
    // The forced asks first: collected in the same pass as a sweep, they were read after up to
    // a batch of paced door reads.
    // MUTATION: not read first — a requester's grant waits behind the sweep's door reads.
    await this.readForcedAhead();
    for (let i = 0; i < ids.length; i += PROFILE_FETCH_BATCH) {
      if (!this.started || !this.deps.acts()) return;
      await this.readForcedAhead();
      await this.fetchBatch(ids.slice(i, i + PROFILE_FETCH_BATCH));
    }
  }

  /**
   * A key that arrived (or another forced ask: `request`) while a pass is reading is read now,
   * between two reads of that pass, not after all of it. A pass can read for most of a minute:
   * every contact through its own door, and door sockets open at a paced rate. A join
   * requester's grant landed on an admin's phone and its read waited behind such a pass while
   * the request showed "User". Read through `fetchBatch`, so under the same reader rule as any
   * read; one at a time, as every read of this class is.
   * MUTATION: not read ahead — a grant's read waits for the whole pass in hand.
   */
  private async readForcedAhead(): Promise<void> {
    if (this.readingAhead || !this.started || !this.deps.acts()) return;
    const ids = [...this.wanted].filter(id => this.forced.has(id));
    if (ids.length === 0) return;
    for (const id of ids) this.wanted.delete(id);
    this.readingAhead = true;
    try {
      for (const batch of this.forcedBatches(ids)) {
        // Asked again (a second key since the last read ahead): read again.
        for (const id of batch) this.readAhead.delete(id);
        try {
          await this.fetchBatch(batch);
        } catch (err) {
          // The stack's own end ends the pass as it ends any read.
          if (!this.deps.isRunning() && isStopError(err)) throw err;
          // A read ahead that failed is that read's, said by name: the pass it went ahead of
          // goes on, and these ids are asked again by whatever asks for them next.
          // MUTATION: thrown — one failed read ahead ends the whole pass in hand.
          logStepFailure("profile.read_ahead_failed", err);
          continue;
        }
        for (const id of batch) this.readAhead.add(id);
      }
    } finally {
      this.readingAhead = false;
    }
  }

  /**
   * The forced asks in the batches they are read in: this account's own profile first and
   * alone, then the rest. On a new phone the root's arrival forces the own profile, and the
   * keyring it opens forces every contact a moment later; in one batch every contact was read
   * through its door, one after another, before the one account-plane read that carries the
   * own profile, and the person watching "Your profile" waited for all of them.
   * MUTATION: the own account left in the batch — its read waits for every contact's door.
   */
  private forcedBatches(ids: readonly string[]): string[][] {
    const self = this.deps.selfUserId();
    const own = self !== null && ids.includes(self) ? [[self]] : [];
    const rest = ids.filter(id => id !== self);
    const batches: string[][] = [...own];
    for (let i = 0; i < rest.length; i += PROFILE_FETCH_BATCH) {
      batches.push(rest.slice(i, i + PROFILE_FETCH_BATCH));
    }
    return batches;
  }

  private async collect(): Promise<string[]> {
    const out = new Set<string>();
    const forcedLeft: string[] = [];
    for (const id of this.wanted) {
      // A forced ask stays wanted: the pass reads it first (`readForcedAhead`).
      if (this.forced.has(id)) {
        forcedLeft.push(id);
        continue;
      }
      // Coalesced: an id this very run already asked for is not asked again by a
      // second trigger — unless the second is the owner saying its profile moved (changed).
      // A key arriving (forced) is read ahead, above.
      if (!this.askedThisRun.has(id) || this.changed.has(id)) out.add(id);
    }
    this.wanted.clear();
    for (const id of forcedLeft) this.wanted.add(id);
    this.changed.clear();
    const self = this.deps.selfUserId();
    const t = this.now();
    if (this.sweepAsked) {
      this.sweepAsked = false;
      // Only the bare rows a pass would ask about, in one read: a contact, or a member of a
      // conversation the server hosts (the planes `readRelationOf` answers). A row of nobody
      // related (the sender of a message of a former public-group member) stays bare by design;
      // selecting it would re-read its relation inside a write transaction on every sweep, for an
      // answer that is always "none".
      // MUTATION: the relation filter dropped — every unrelated stub is re-decided on each sweep.
      const bare = await this.deps.db.getAllFresh<{ user_id: string }>(
        `SELECT u.user_id AS user_id FROM users u
          WHERE u.profile_version IS NULL AND ${relatedUserSql("u.user_id")}`,
      );
      for (const r of bare) {
        const tried = this.lastTried.get(r.user_id);
        if (tried !== undefined && t - tried < PROFILE_RETRY_AFTER_MS) continue;
        if (this.askedThisRun.has(r.user_id)) continue;
        // Read ahead by name, never as the sweep's.
        if (this.wanted.has(r.user_id)) continue;
        if (!out.has(r.user_id)) this.sweptOnly.add(r.user_id);
        out.add(r.user_id);
      }
      // This account's own profile is asked for once, so a new device learns it.
      if (self) out.add(self);
    }
    if (this.staleSweepAsked) {
      this.staleSweepAsked = false;
      // The people a user talks to directly ("DM peers older than 24
      // hours") and this account itself. A group's members are looked at when
      // that group's chat opens (`requestConversation`).
      const held = await this.deps.db.getAllFresh<{ user_id: string }>(
        `SELECT u.user_id AS user_id FROM users u
          WHERE u.profile_version IS NOT NULL
            AND (u.user_id IS ?
                 OR EXISTS (SELECT 1 FROM conversation_participants p
                              JOIN conversations c ON c.conversation_id = p.conversation_id
                             WHERE p.user_id = u.user_id AND p.left_at IS NULL
                               AND c.conversation_type = 'DIRECT'))`,
        [self],
      );
      for (const r of held) {
        const checked = this.lastChecked.get(r.user_id);
        if (checked === undefined || t - checked >= PROFILE_REFRESH_AFTER_MS) out.add(r.user_id);
      }
    }
    return [...out];
  }

  private async rowsOf(ids: readonly string[]): Promise<Map<string, RowInfo>> {
    if (ids.length === 0) return new Map();
    const marks = ids.map(() => "?").join(", ");
    const rows = await this.deps.db.getAllFresh<RowInfo>(
      `SELECT user_id, profile_version, profile_digest, profile_tier
         FROM users WHERE user_id IN (${marks})`,
      ids,
    );
    return new Map(rows.map(r => [r.user_id, r]));
  }

  private async fetchBatch(ids: string[]): Promise<void> {
    const t = this.now();
    // The one decider: this account and a group co-member on the account
    // plane, a contact through its door, anyone else nowhere. Read through the
    // write connection: a pass is woken by the commit that made the relation (a
    // request, a participant row), and the read connection may not show it yet — a contact read as unrelated is left unasked with nothing to
    // wake it, one read as a co-member is named to the server.
    const self = this.deps.selfUserId();
    // One statement for the batch (it used to be up to four an id, inside a transaction).
    // MUTATION: `relationOf` asked — a requested co-member is read through a door it never
    //   handed us, nothing is known, and it shows "Group member" for good.
    const relations = new Map(await this.deps.readRelationsOf(ids.filter(id => id !== self)));
    if (self !== null && ids.includes(self)) relations.set(self, "account");
    const viaDoor: string[] = [];
    const viaAccount: string[] = [];
    let unrelated = 0;
    for (const id of ids) {
      const relation = relations.get(id);
      // MUTATION: `none` sent with the account plane's ids — `profile.fetch`
      // names a looked-up stranger, and the server learns who was looked up.
      if (relation === "none" || relation === undefined) {
        // Not asked, so not "tried": the sweep that a new relation wakes
        // (`PROFILE_WANTED`) must find this row due, whenever it comes.
        unrelated += 1;
        this.sweptOnly.delete(id);
        this.forced.delete(id);
        // Nothing is read for it: no key opens what it was served before the relation ended.
        this.openKept.delete(id);
        this.keptForKey.delete(id);
        continue;
      }
      this.lastTried.set(id, t);
      this.askedThisRun.add(id);
      (relation === "delivery" ? viaDoor : viaAccount).push(id);
    }
    // A count, never the ids: whom this account looked up stays out of the log.
    if (unrelated > 0) logger.info("profile.no_relation", { count: unrelated });
    let rows = await this.rowsOf([...viaDoor, ...viaAccount]);
    // A key that just arrived opens the blob kept for it first: the name is on the row before
    // the server is asked again. The read still follows, to converge.
    // MUTATION: not opened — the requester shows "User" for one more blob round trip.
    let keptOpened = false;
    for (const id of [...viaAccount, ...viaDoor]) {
      if (!this.openKept.delete(id)) continue;
      if (await this.openKeptBlob(id, rows.get(id) ?? null)) {
        // Read with the version now held: `up_to_date`, unless it moved since.
        this.forced.delete(id);
        keptOpened = true;
      }
    }
    if (keptOpened) rows = await this.rowsOf([...viaDoor, ...viaAccount]);
    // The version already held is a hint that spares the blobs — unless a key
    // may have arrived that opens more of the same version (a card row with a
    // full key now; an explicit grant-stored / want-answered request). A door
    // read takes no hint (`door.profile {}`): the reader rule finds the version
    // unchanged.
    const have: Record<string, number> = {};
    for (const id of viaAccount) {
      const row = rows.get(id);
      if (!row || row.profile_version === null || this.forced.has(id)) continue;
      if (row.profile_tier === PROFILE_TIER_CARD && (await this.heldKey(id, PROFILE_TIER_FULL))) {
        continue;
      }
      have[id] = row.profile_version;
    }
    for (const id of ids) this.forced.delete(id);

    // The sweep's claim on a row lasts this classification only: an id read on the account
    // plane keeps none, or a later read of it by name would be taken for the sweep's and
    // left to a grant it does not wait for.
    // MUTATION: only the door ids cleared — an account-plane id stays in `sweptOnly`.
    const sweptOfBatch = new Set<string>();
    for (const id of ids) if (this.sweptOnly.delete(id)) sweptOfBatch.add(id);
    for (const id of viaDoor) {
      await this.readForcedAhead();
      if (this.readAhead.has(id)) continue;
      // MUTATION: read at once — no key yet, `grant-missing`, a want the grant
      // on its way makes pointless, and a push on the owner's phone.
      // Only a row the sweep found bare: a read someone asked for by name (a
      // profile screen, a key that arrived) is made now.
      const swept = sweptOfBatch.has(id);
      if (
        swept &&
        !this.leftToGrant.has(id) &&
        !(await this.heldKey(id, PROFILE_TIER_FULL)) &&
        !(await this.heldKey(id, PROFILE_TIER_CARD))
      ) {
        this.leftToGrant.add(id);
        // Not asked: someone naming this id in the same run is still answered.
        this.askedThisRun.delete(id);
        logger.info("profile.read_left_to_grant", { userId: id });
        // The look that wants a grant that never came: once the retry window
        // this read just opened (`lastTried`) has passed.
        this.lookAgainAfterGrantWindow(id);
        continue;
      }
      await this.readThroughDoor(id, rows.get(id) ?? null);
    }
    await this.readForcedAhead();
    // An id read ahead meanwhile was answered by that read: neither asked again nor hinted (the
    // server is told of no id it is not asked about).
    for (let i = viaAccount.length - 1; i >= 0; i--) {
      if (!this.readAhead.has(viaAccount[i])) continue;
      delete have[viaAccount[i]];
      viaAccount.splice(i, 1);
    }
    if (viaAccount.length === 0) return;

    const answer = (await this.deps.rpc.invoke("profile.fetch", {
      user_ids: viaAccount,
      have,
    })) as { profiles?: FetchedProfile[] } | undefined;
    const profiles = answer?.profiles;
    if (!Array.isArray(profiles)) {
      throw new Error("profile.fetch answered without profiles");
    }
    const answered = new Set<string>();
    for (const p of profiles) {
      if (typeof p.user_id !== "string") {
        logger.error("profile.fetch_entry_unreadable", new Error("an entry without user_id"));
        continue;
      }
      answered.add(p.user_id);
      await this.handle(p.user_id, p, rows.get(p.user_id) ?? null);
    }
    for (const id of viaAccount) {
      if (!answered.has(id)) {
        logger.warn("profile.fetch_unanswered", { userId: id });
      }
    }
  }

  /**
   * A contact's profile row through its door, judged like any other. A contact
   * whose door is not open to us is nothing known: nothing written. A read that
   * fails is that one contact's, said by name and asked again on a later pass
   * (`lastTried`): the other contacts of the batch are still read.
   */
  private async readThroughDoor(userId: string, row: RowInfo | null): Promise<void> {
    let reading;
    try {
      reading = await this.deps.doorProfiles.read(userId);
    } catch (err) {
      // Cut by this stack's own teardown (the door pool stopped under the read): not a failed read, and not this contact's. The job ends here and its lifetime
      // says so (`infra.job_ended_by_shutdown`); a real door failure stays an error below.
      // MUTATION: judged as a read — `profile.door_read_failed` ERROR for the stack's own end.
      if (!this.deps.isRunning() && isStopError(err)) throw err;
      if (err instanceof RpcError && err.code === "ACCOUNT_VANISHED" && this.deps.peerVanished) {
        // MUTATION: only warned — the vanished contact stays listed under a username anyone may take.
        // A judge that throws (a malformed proof, a failed transaction) is "unverifiable": the
        // contact stays, and the rest of the batch is still read.
        const verdict = await this.deps
          .peerVanished({
            userId,
            proof: (err as { details?: { proof?: unknown } }).details?.proof,
          })
          .catch((judgeErr: unknown) => {
            logger.warn("profile.vanish_judge_failed", {
              userId,
              error: judgeErr instanceof Error ? judgeErr.message : String(judgeErr),
            });
            return "unverifiable" as const;
          });
        if (verdict === "vanished") logger.info("peer_vanish.applied", { via: "profile-read" });
        // The server's word alone ends nothing: an unproved claim leaves the contact.
        else logger.warn("profile.vanish_unverified", { userId });
        return;
      }
      if (err instanceof RpcError) {
        logger.warn("profile.door_read_failed", { userId, code: err.code });
      } else {
        logger.error("profile.door_read_failed", err, { userId });
      }
      return;
    }
    if (reading.kind === "no-door") {
      logger.info("profile.no_open_door", { userId });
      return;
    }
    await this.handle(userId, reading.profile as FetchedProfile, row);
  }

  private async heldKey(ownerUserId: string, tier: ProfileTier): Promise<HeldProfileKey | null> {
    const self = this.deps.selfUserId();
    if (ownerUserId === self) {
      const own = await this.deps.keys.getOwnFresh(ownerUserId);
      if (!own) return null;
      return { epoch: own.epoch, key: deriveProfileKey(own.root, tier, ownerUserId, own.epoch) };
    }
    const k = await this.deps.keys.getInboundFresh(ownerUserId, tier);
    return k ? { epoch: k.epoch, key: k.key } : null;
  }

  /** One answer about one account, judged by the reader rule and applied. */
  private async handle(
    userId: string,
    p: FetchedProfile,
    row: RowInfo | null,
  ): Promise<"opened" | "not-opened"> {
    // A fresh answer outruns a blob kept before it.
    // MUTATION: kept past a fresh answer — a key arriving later opens a blob the server no
    //   longer serves to this device.
    this.keptForKey.delete(userId);
    const status = p.status;
    if (status === "up_to_date") {
      this.lastChecked.set(userId, this.now());
      return "not-opened";
    }
    if (status === "not_published") {
      logger.info("profile.not_published", { userId });
      await this.state(userId, "profile-not-published");
      // This account has published nothing AND this device holds no root: nobody holds one
      // (a signup mints it in its own transaction), so the account is in the named state
      // `profile-owner-key-lost` — not an account waiting to be published.
      if (userId === this.deps.selfUserId()) {
        if (!(await this.heldKey(userId, PROFILE_TIER_FULL))) {
          this.deps.onKeyMissing?.({
            ownerUserId: userId,
            tier: PROFILE_TIER_FULL,
            heldEpoch: 0,
            reason: "grant-missing",
          });
        } else if (this.deps.onOwnNotPublished) {
          // The root is here and the server holds nothing: the own profile is queued again
          // (unless one is on its way). Nothing else ever queued it after signup.
          // MUTATION: not asked — an account whose first publish never landed stays without a
          //   profile, and every admin it asks sees nobody.
          try {
            await this.deps.onOwnNotPublished(userId);
          } catch (err) {
            logStepFailure("profile.own_reconcile_failed", err);
          }
        }
      }
      return "not-opened";
    }
    if (status === "no_access") {
      // An unrelated and a nonexistent id are one answer by design.
      logger.info("profile.no_access", { userId });
      await this.state(userId, "no_shared_conversation");
      return "not-opened";
    }
    if (status !== "ok") {
      logger.error("profile.fetch_status_unknown", new Error(`unknown status`), { userId });
      return "not-opened";
    }
    const full = typeof p.full_blob === "string" ? p.full_blob : null;
    const card = typeof p.card_blob === "string" ? p.card_blob : null;
    if (!full || !card) {
      logger.error("profile.fetch_blobs_missing", new Error("ok without both blobs"), { userId });
      await this.state(userId, "profile-malformed");
      return "not-opened";
    }

    // The tier to open: the full blob if its key is held, else the card.
    const fullKey = await this.heldKey(userId, PROFILE_TIER_FULL);
    const cardKey = await this.heldKey(userId, PROFILE_TIER_CARD);
    const tier = fullKey ? PROFILE_TIER_FULL : PROFILE_TIER_CARD;
    let bytes: Uint8Array;
    // The pair it was served in: the blob opened is judged by the digest of BOTH, so
    // the other one is hashed too, never opened.
    let pairDigestHex: string;
    try {
      const fullBytes = fromBase64(full);
      const cardBytes = fromBase64(card);
      bytes = tier === PROFILE_TIER_FULL ? fullBytes : cardBytes;
      pairDigestHex = profilePairDigestHex(fullBytes, cardBytes);
    } catch {
      logger.error("profile.blob_not_base64", new Error("not base64"), { userId, tier });
      await this.state(userId, "profile-malformed");
      return "not-opened";
    }
    return this.openServed(
      userId,
      { tier, bytes, pairDigestHex, evidence: p.signer_evidence },
      row,
      { full: fullKey, card: cardKey },
      false,
    );
  }

  /**
   * The served blob of one tier, judged by the reader rule and applied. `kept`: a blob this
   * device was served moments ago and could not open for want of a key, opened now that the key
   * has come (`openKeptBlob`); a kept blob that still cannot be opened says nothing (the read
   * that follows does), and is neither kept again nor wanted for.
   */
  private async openServed(
    userId: string,
    blob: ServedBlob,
    row: RowInfo | null,
    keys: { full: HeldProfileKey | null; card: HeldProfileKey | null },
    kept: boolean,
  ): Promise<"opened" | "not-opened"> {
    const { tier, bytes, pairDigestHex } = blob;
    const fullKey = keys.full;
    const cardKey = keys.card;
    let outcome: OpenOutcome;
    try {
      // Step 2 needs the signer's key before the synchronous rule runs.
      const header = decodeProfileBlob(bytes);
      // Judged at the roster the blob names: a signer removed afterwards by the
      // evidence served with it.
      const signer = await this.deps.signerKey(userId, header.signerDeviceId, {
        rosterVersion: header.rosterVersion,
        profileVersion: header.version,
        pairDigestHex,
        // The applied version is this reader's own floor; without one, the removal's committed
        // point is.
        remembered: row !== null && row.profile_version !== null,
        evidence: blob.evidence,
      });
      outcome = openProfileBlob({
        userId,
        blob: bytes,
        signerKeyOf: id => (id === header.signerDeviceId ? signer : null),
        applied:
          row && row.profile_version !== null && row.profile_digest !== null
            ? {
                version: row.profile_version,
                tier: row.profile_tier,
                digestHex: row.profile_digest,
              }
            : null,
        held: t => (t === PROFILE_TIER_FULL ? fullKey : cardKey),
      });
    } catch (err) {
      // THE OWN ROOT'S RESTORE NEVER WAITS FOR THE OWN BLOB: a
      // recovered device with no root whose own blob is refused (or whose signer cannot be
      // resolved) asks for its root all the same — the escrow, then a sibling — as a blob it
      // cannot open would have. It used to end here, and the escrow never ran.
      // MUTATION: not asked — a recovery's profile is never restored while the own blob refuses.
      if (userId === this.deps.selfUserId() && !fullKey) {
        logger.info("profile.own_refused_without_root", { userId });
        this.deps.onKeyMissing?.({
          ownerUserId: userId,
          tier: PROFILE_TIER_FULL,
          heldEpoch: 0,
          reason: "own-refused",
        });
      }
      await this.refused(userId, tier, err);
      return "not-opened";
    }

    switch (outcome.status) {
      case "opened": {
        const self = this.deps.selfUserId();
        const result = await this.deps.db.runInTransaction(async tx => {
          if (userId === self) {
            // Own account: a field a queued publish still carries is what the person
            // typed and has not published; the server's value must not go over it. Every OTHER
            // field is laid — a recovered phone used to keep its whole profile blank while the
            // publish that restored its root waited (ProfileSync deferred the apply wholesale).
            // The version is not taken: that publish names the next one when it lands, and its
            // settling (or refusal) reads the blob again (`ownPublishSettled`).
            // MUTATION: deferred wholesale again — a recovered phone draws "User" until its
            // publish lands.
            // A field a queued publish carries stays the person's only while no other device
            // of the account set it later; a later one is laid, and the publish takes
            // it as it stands (ProfilePublisher, the same rule).
            const carried = new Set(
              (await this.deps.carriedFields(userId, tx))
                .filter(c => fieldsStillOwn([c.field], c.setAt, outcome.plaintext.setAt).length > 0)
                .map(c => c.field),
            );
            if (carried.size > 0) {
              const {
                suite: _s,
                userId: _u,
                epoch: _e,
                version: _v,
                ...content
              } = outcome.plaintext;
              const free = PROFILE_FIELDS.filter(f => !carried.has(f));
              const laid = await layOwnServerFields(tx, userId, free, content);
              await noteRestoreProfile(tx, userId, this.now());
              return { kind: "own-fields-laid" as const, laid, carried: [...carried] };
            }
          }
          const applied = await applyPeerProfile(
            tx,
            userId,
            {
              plaintext: outcome.plaintext,
              tier: outcome.tier,
              digestHex: outcome.digestHex,
              pairDigestHex,
            },
            { own: userId === self },
          );
          // A version no device of the account carried yet: the siblings are owed it.
          // MUTATION: not queued — a sibling keeps an older name, and a new device draws "User".
          if (applied.kind === "applied" && applied.advanced && userId !== self) {
            await this.deps.queueKeyring(tx);
          }
          if (applied.kind === "applied" && userId === self) {
            await noteRestoreProfile(tx, userId, this.now());
          }
          return applied;
        });
        this.lastChecked.set(userId, this.now());
        if (result.kind === "own-fields-laid") {
          logger.info("profile.own_fields_laid", {
            userId,
            laid: result.laid,
            held_back: result.carried,
          });
        } else if (result.kind !== "applied") {
          logger.info("profile.apply_skipped", { userId, why: result.kind });
        }
        return "opened";
      }
      case "unchanged":
        this.lastChecked.set(userId, this.now());
        return "not-opened";
      case "grant-missing":
        // MUTATION: judged like a fresh answer — kept again and wanted again for the same bytes.
        if (kept) return "not-opened";
        this.keepForKey(userId, blob);
        // The keys were read before the signer was resolved, which waits on the network: a
        // grant stored in that window is in the store now, and its arrival found no kept blob
        // to open. Read again once the blob is kept, so the key that came first opens it here
        // instead of being asked for a second time.
        // MUTATION: not read again — a requester whose grant lands during the roster read is
        //   wanted again, and its name waits for the answer.
        if (await this.heldKey(userId, outcome.tier)) {
          logger.info("profile.key_came_while_judging", { userId, tier: outcome.tier });
          return (await this.openKeptBlob(userId, row)) ? "opened" : "not-opened";
        }
        logger.info("profile.grant_missing", { userId, tier: outcome.tier });
        await this.state(userId, "profile-grant-missing");
        this.deps.onKeyMissing?.({
          ownerUserId: userId,
          tier: outcome.tier,
          heldEpoch: 0,
          reason: "grant-missing",
        });
        return "not-opened";
      case "key-stale":
        if (kept) return "not-opened";
        this.keepForKey(userId, blob);
        // The cached profile stays, unmarked; the want asks for the new key.
        logger.info("profile.key_stale", { userId, tier: outcome.tier, held: outcome.heldEpoch });
        await this.state(userId, "profile-key-stale");
        this.deps.onKeyMissing?.({
          ownerUserId: userId,
          tier: outcome.tier,
          heldEpoch: outcome.heldEpoch,
          reason: "key-stale",
        });
        return "not-opened";
      case "epoch-below-held":
        logger.info("profile.epoch_below_held", { userId, tier: outcome.tier });
        return "not-opened";
    }
  }

  /**
   * Keep a blob this device could not open for want of its key: the grant that the want asks
   * for usually lands seconds later, and the read it starts (`grant-stored`) opens this one
   * first instead of waiting for the server to serve the same bytes again. Only the tier that
   * failed, with the digest of the pair it was served in (what the signer is judged against).
   * Never this account's own. At most `KEPT_BLOBS_MAX`, the oldest dropped first.
   */
  private keepForKey(userId: string, blob: ServedBlob): void {
    // MUTATION: the own blob kept — a root that arrives opens the own profile from a stale read.
    if (userId === this.deps.selfUserId()) return;
    this.keptForKey.delete(userId);
    this.keptForKey.set(userId, blob);
    // MUTATION: no cap — a large group's members each keep a blob for the life of the stack.
    while (this.keptForKey.size > KEPT_BLOBS_MAX) {
      const oldest = this.keptForKey.keys().next().value;
      if (oldest === undefined) break;
      this.keptForKey.delete(oldest);
      this.openKept.delete(oldest);
    }
  }

  /**
   * The key for a kept blob has come: open it now, under the same reader rule as any blob (the
   * signer, the signature, no rollback, the epoch of the key held). Opened, the read that follows
   * carries the version it holds now, so the server answers `up_to_date` unless the profile moved
   * meanwhile; not opened, that read is the full one it always was.
   * MUTATION: the kept blob applied without `handle` — a blob is laid unjudged.
   */
  private async openKeptBlob(userId: string, row: RowInfo | null): Promise<boolean> {
    const kept = this.keptForKey.get(userId);
    this.keptForKey.delete(userId);
    if (!kept) return false;
    const full = await this.heldKey(userId, PROFILE_TIER_FULL);
    const card = await this.heldKey(userId, PROFILE_TIER_CARD);
    // The key that came is for another tier than the blob kept: the read that follows serves it.
    if ((full ? PROFILE_TIER_FULL : PROFILE_TIER_CARD) !== kept.tier) {
      logger.info("profile.kept_blob_opened", { userId, opened: false, why: "other-tier" });
      return false;
    }
    const outcome = await this.openServed(userId, kept, row, { full, card }, true);
    logger.info("profile.kept_blob_opened", { userId, opened: outcome === "opened" });
    return outcome === "opened";
  }

  /** A blob refused, by its own name. Never retried on the same bytes. */
  private async refused(userId: string, tier: ProfileTier, err: unknown): Promise<void> {
    const refusal = suiteRefusalVerdict(err);
    if (refusal !== null) {
      switch (refusal.kind) {
        case "unsupported":
          logger.warn("profile.unsupported_suite", { userId, suite: refusal.suite });
          await this.state(userId, "profile-unsupported-suite");
          return;
        // A session suite on a profile blob: no build seals one under it. It is
        // refused as malformed, the log naming the scope, never retried on the same bytes;
        // so is a blob naming no suite, or two copies that disagree.
        case "wrong-scope":
        case "missing":
        case "mismatch":
          logger.warn("profile.refused", { userId, tier, reason: refusal.kind });
          await this.state(userId, "profile-malformed");
          return;
        default:
          return unhandledSuiteRefusal(refusal);
      }
    }
    if (err instanceof ProfileRefusal) {
      logger.warn("profile.refused", { userId, tier, reason: err.reason });
      await this.state(userId, err.reason);
      return;
    }
    if (err instanceof ProfileWireError) {
      logger.warn("profile.refused", { userId, tier, reason: "profile-malformed" });
      await this.state(userId, "profile-malformed");
      return;
    }
    // The network or the database, or a signer whose keys are on their way (said by the
    // resolver, `profile.signer_not_published`): not a verdict about the blob. Asked again.
    if (err instanceof RpcError) {
      logger.warn("profile.signer_lookup_failed", { userId, code: err.code });
    } else if (!(err instanceof ProfileSignerNotPublishedError)) {
      logger.error("profile.open_failed", err, { userId });
    }
    this.lastTried.delete(userId);
    throw err;
  }

  private async state(userId: string, state: ProfileState): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      // A member whose participant row came without its stub has no row to say the state on,
      // and is drawn as nothing; the stub makes them the named placeholder (`userStub.ts`).
      await ensureStubOfParticipant(tx, userId, new Date(this.now()).toISOString());
      await setProfileState(tx, userId, state);
    });
  }
}

/**
 * The fields the publish rows still carry (`ProfileSyncDeps.carriedFields`): the union of each
 * unsettled or parked `profile.publish` row's own fields.
 */
export async function publishCarriedFields(
  outbox: {
    unsettledOrParkedPayloads(
      op: string,
      userId: string,
      tx: Tx,
    ): Promise<Array<{ outbox_id: string; payload: string }>>;
  },
  userId: string,
  tx: Tx,
): Promise<CarriedField[]> {
  // Per field, the latest time a queued publish set it: what the lay judges against
  // the server's field times, by the publisher's own rule (`fieldsStillOwn`).
  const latest = new Map<ProfileField, number>();
  for (const r of await outbox.unsettledOrParkedPayloads(PROFILE_PUBLISH_OP, userId, tx)) {
    const p = readProfilePublishPayload(r.payload);
    // A first publish queued for the person carries nothing they typed: the server's is laid.
    // MUTATION: counted — a new device's own fields wait behind a publish that will be moot.
    if (!carriesTypedFields(p)) continue;
    for (const f of p.fields) latest.set(f, Math.max(latest.get(f) ?? 0, p.set_at));
  }
  return [...latest].map(([field, setAt]) => ({ field, setAt }));
}

/** A field a queued publish carries, and when it was set (ms; 0 for a row from before). */
export interface CarriedField {
  field: ProfileField;
  setAt: number;
}
