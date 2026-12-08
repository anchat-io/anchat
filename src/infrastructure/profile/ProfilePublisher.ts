/**
 * The write half of the encrypted profile: the
 * read-modify-write the outbox flusher performs WHEN IT SENDS a `profile.publish`.
 *
 * "Seal at send": the row holds the NAMES of the fields that changed
 * (`publishProfile.ts`), never a ciphertext. Sending it:
 *
 *   1. reads what the server holds for this account (`profile.fetch` of itself)
 *      and opens it — the signed `full` blob, verified like any reader would;
 *   2. replaces the named fields with the local row's values at this moment — and lays
 *      the server's values of every field no queued publish names onto the local row
 *      (`layOwnServerFields`), so the row draws the version it is about to record;
 *   3. seals BOTH tiers under the epoch's keys, with version + 1, and signs them
 *      with this device's key;
 *   4. stores the sealed request in the row, then sends it with
 *      `expected_version` — a compare-and-set.
 *
 * A retry after a lost answer resends the SAME bytes under the SAME nonce (the
 * server answers a landed request as it did); only a lost compare-and-set
 * (`CONFLICT profile_version`: another device published first) discards the
 * sealed request and rebuilds from the new state — at most `MAX_CAS_ATTEMPTS`
 * times in one flush, then the row is left for the next pass with the ordinary
 * backoff. A lost race is not a failure; a refusal that names the request as the
 * fault is final. `classifyPublishFailure` is the one place that says which.
 *
 * A NEW KEY EPOCH (a block, a device revocation, a dirty audience) is
 * drawn here and held, SEALED under the wrap key, inside the row; it becomes this
 * account's `profile_own` only in the transaction that follows the server's
 * answer. A rotation that lost its race therefore never leaves this device
 * holding a root no blob was signed under — two devices rotating at once cannot
 * end with two roots for one epoch.
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  ProfileRefusal,
  blobDigestHex,
  openProfileBlob,
  profilePairDigestHex,
  sealProfilePair,
} from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
  generateProfileRootKey,
} from "@/data/crypto/v2/profileKeys";
import { decodeProfileBlob, type ProfileContent } from "@/data/crypto/v2/profileWire";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import {
  PROFILE_PUBLISH_OP,
  carriesTypedFields,
  readProfilePublishPayload,
  type ProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import {
  PROFILE_FIELDS,
  applyFields,
  fieldTimesAfter,
  fieldsStillOwn,
  contentFromColumns,
  ownAvatarCid,
  type ProfileColumns,
  type ProfileField,
} from "@/core/use-cases/profile/profileContent";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";
import { KEYRING_VERSION_CONFLICT, type ProfileKeyring } from "./ProfileKeyring";
import { layOwnServerFields, markOwnPublished } from "./profileRows";
import { ESCROW_REQUIRED_FOR_NEW_EPOCH, type EscrowSealAnswer } from "./ProfileEscrow";
import type { SignerKeyResolver } from "./profileSigner";
import type { OwnerKeyOutcome } from "./ProfileDistribution";

/** One flush tries this many times to win the compare-and-set before it backs off. */
export const MAX_CAS_ATTEMPTS = 5;

/** The server's reason for a lost compare-and-set (`CONFLICT profile_version`). */
export const PROFILE_VERSION_CONFLICT = "profile_version";

/**
 * The server's reason for a blob that names another roster version than the account's roster head
 * (`CONFLICT profile_roster_version_not_head`): this device's recorded roster is
 * behind (a device was added or removed meanwhile). The roster is read again and the request
 * rebuilt — a lost race of another kind, never a failure.
 */
export const PROFILE_ROSTER_NOT_HEAD = "profile_roster_version_not_head";

/** The server's reason for an epoch that is neither its own nor the next (`CONFLICT profile_epoch`). */
export const PROFILE_EPOCH_CONFLICT = "profile_epoch";

/**
 * This device holds no root for the account's profile (`profile-owner-key-lost`).
 * Two facts, never one:
 *   - `lost`: no device has the root, a new epoch was minted and the row says
 *     `profile-owner-key-lost` — this publish ENDS (the flusher closes the row, named); the
 *     person enters their profile again, and that is a new row;
 *   - `waiting`: the account's other devices were asked for the root and it may still arrive —
 *     the row backs off like any other and is parked after its attempts, never retried for ever.
 */
export class ProfileOwnerKeyLostError extends Error {
  constructor(
    userId: string,
    readonly outcome: OwnerKeyOutcome = "waiting",
  ) {
    super(`profile-owner-key-lost: no profile root for ${userId} on this device (${outcome})`);
    this.name = "ProfileOwnerKeyLostError";
  }
}

/** The server holds a newer epoch than this device's root: a sibling rotated, its key has not arrived. */
export class ProfileOwnerKeyStaleError extends Error {
  constructor(
    readonly serverEpoch: number,
    readonly heldEpoch: number,
  ) {
    super(
      `profile-key-stale: the server's epoch ${serverEpoch} is above this device's ${heldEpoch}`,
    );
    this.name = "ProfileOwnerKeyStaleError";
  }
}

/**
 * The server served this account's own profile at a version below the one this device recorded: an older blob, genuine and signed, or none at all after a publish. Never laid on
 * the row and never built on: the flusher backs the row off and parks it after its attempts, by
 * name, as it does any other wait — the server's state is what has to come back.
 */
export class ProfileServerRollbackError extends Error {
  constructor(
    readonly serverVersion: number,
    readonly recordedVersion: number,
  ) {
    super(
      `profile-server-rollback: the server serves version ${serverVersion}, this device recorded ${recordedVersion}`,
    );
    this.name = "ProfileServerRollbackError";
  }
}

function serverRollback(
  serverVersion: number,
  recordedVersion: number,
): ProfileServerRollbackError {
  logger.error("profile.own_server_rollback", undefined, { serverVersion, recordedVersion });
  return new ProfileServerRollbackError(serverVersion, recordedVersion);
}

/**
 * A rotation request whose epoch the server has already left: another device of
 * the account saw the same departure and rotated first. The row is moot BY NAME
 * (`rotation-superseded`) and nothing is published — every device that sees a device leave
 * queues a rotation, and without this each would advance the epoch again. A rebuild after a
 * lost compare-and-set re-asks the question, so it can never become a second rotation.
 */
export class ProfileRotationSupersededError extends Error {
  constructor(
    readonly rotateFrom: number,
    readonly serverEpoch: number,
  ) {
    super(`rotation-superseded: the server's epoch ${serverEpoch} is past ${rotateFrom}`);
    this.name = "ProfileRotationSupersededError";
  }
}

/**
 * The publish creates an epoch, the account's chain commits a recovery key, and this device
 * holds no `profile-escrow-key` record yet (`escrow-key-absent`): the server refused it
 * `escrow_required_for_new_epoch`. The record exists — it is put while `R` is open —
 * and has not reached this device; an account-record pull is asked for. A wait by name, backed
 * off and parked after its attempts like `ProfileKeyringWaitingError`; never "publish without".
 */
export class ProfileEscrowKeyWaitingError extends Error {
  constructor(readonly epoch: number) {
    super(`profile escrow: the escrow key record has not reached this device (epoch ${epoch})`);
    this.name = "ProfileEscrowKeyWaitingError";
  }
}

/**
 * A `profile-escrow-key` record is held and fails its verification (`escrow-key-unverified`): forged or damaged. NOTHING is sent and the row is parked (the flusher), with
 * `profile.escrow_key_unverified` logged as an error. Never "publish without".
 */
export class ProfileEscrowKeyUnverifiedError extends Error {
  constructor(readonly reason: string) {
    super(`escrow-key-unverified: the profile escrow key record failed its check (${reason})`);
    this.name = "ProfileEscrowKeyUnverifiedError";
  }
}

/**
 * The first publish queued for the person (`if_unpublished`) found a profile on the server: a
 * sibling's, or one that landed meanwhile. It owes nothing and writes nothing: the row settles
 * without a request, so what waits behind it goes on.
 */
class ProfileAlreadyPublished {
  constructor(
    readonly version: number,
    readonly epoch: number,
  ) {}
}

/**
 * What a failed attempt means. ONE function, the way `refusalOfUpload` is for
 * uploads: a lost compare-and-set is retried in place; a refusal
 * that names the request as the fault is final and the flusher closes the row;
 * everything else (the network, the gateway, an account not yet finished) is the
 * flusher's to back off.
 */
export function classifyPublishFailure(err: unknown): "lost-race" | "final" | "retry" {
  if (err instanceof RpcError) {
    // The profile's own compare-and-set, or the keyring's that a rotation carries (same commit):
    // either way another device wrote first and the request is rebuilt from the new state.
    // `profile_epoch` too: the request names an epoch neither the server's nor the
    // next one — this device's root is behind a sibling's rotation. It heals: the rebuild reads
    // the server's epoch and, while the new root has not arrived, waits by name
    // (`ProfileOwnerKeyStaleError`, backed off and parked like the keyring's epoch wait). It
    // was final, and closed a write nothing was wrong with.
    if (
      err.code === "CONFLICT" &&
      (err.details?.reason === PROFILE_VERSION_CONFLICT ||
        err.details?.reason === PROFILE_EPOCH_CONFLICT ||
        err.details?.reason === KEYRING_VERSION_CONFLICT)
    ) {
      return "lost-race";
    }
    return err.retryable ? "retry" : "final";
  }
  return "retry";
}

interface SealedRequest {
  nonce: string;
  expected_version: number;
  epoch: number;
  version: number;
  full_blob: string;
  card_blob: string;
  digest_hex: string;
  avatar_claim: { cid: string | null; prev_cid: string | null } | null;
  /** A new root, sealed under the wrap key, until the server's answer lands it. */
  new_root_sealed: string | null;
  /**
   * The own-device keyring sealed under THIS request's root, written by the server in the same
   * commit as a new epoch: required when the epoch advances, absent otherwise.
   */
  keyring: { expected_version: number; suite: number; ciphertext: string } | null;
  /**
   * The epoch's root sealed to the account's escrow key, carried by every request
   * that CREATES an epoch (the first publish, every rotation, the lost-epoch publish) when the
   * account has one; absent otherwise. `escrow_state` names which fact decided it.
   */
  escrow?: { suite: number; sealed: string } | null;
  escrow_state?: "no-new-epoch" | EscrowSealAnswer["kind"];
}

export interface ProfilePublishAck {
  version: number;
  epoch: number;
  rotated: boolean;
}

export interface ProfilePublisherDeps {
  rpc: Pick<RpcClient, "invoke">;
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
    getFresh<T>(sql: string, args?: readonly unknown[]): Promise<T | null>;
  };
  outbox: {
    updatePayload(outboxId: string, payload: Record<string, unknown>): Promise<number>;
    /** `OutboxRepository.unsettledOrParkedPayloads`: the publishes that still carry a typed value. */
    unsettledOrParkedPayloads(
      op: string,
      userId: string,
      tx: Tx,
    ): Promise<Array<{ outbox_id: string; payload: string }>>;
  };
  keys: Pick<
    ProfileKeyRepository,
    "getOwnFresh" | "saveOwn" | "raiseOwnVersion" | "sealForPayload" | "openFromPayload"
  >;
  /** The own-device keyring a new epoch carries. */
  keyring: Pick<ProfileKeyring, "sealForRotation">;
  /** The escrow a new epoch carries (`ProfileEscrow.sealFor`). */
  escrow: {
    sealFor(input: { userId: string; epoch: number; root: Uint8Array }): Promise<EscrowSealAnswer>;
  };
  /** The escrow key record has not reached this device: pull the account's records again. */
  requestRecordsPull: () => void;
  /**
   * The roster version of this account's VERIFIED roster head as this device records it: what a
   * publish names in its blobs (the server requires the head).
   */
  rosterVersion: (userId: string) => Promise<number>;
  /** Read this account's roster chain again (a publish refused as not naming the head). */
  refreshOwnRoster: () => Promise<void>;
  /**
   * There is no root on this device: ask what became of it (`ProfileDistribution.ownerKeyMissing`).
   * It leaves the account in the named state `profile-owner-key-lost` when no device has one.
   */
  ownerKeyMissing: (userId: string) => Promise<OwnerKeyOutcome>;
  signerKey: SignerKeyResolver;
  /** This device's roster id: the signer the server checks against the calling session. */
  deviceId: () => Promise<string>;
  /** This device's id and Ed25519 secret key (tweetnacl, 64 bytes), opened for the signature. */
  signer: () => Promise<{ deviceId: string; secretKey: Uint8Array }>;
  /**
   * A publish of the SAME epoch landed: queue, in the transaction that makes its version this
   * device's, the change notice every holder of the epoch is owed
   * (`ProfileDistribution.queueChangeNotices`). Not called for a rotation:
   * its new grants carry the version and make every holder fetch at once.
   */
  queueChangeNotices: (
    tx: Tx,
    e: { userId: string; epoch: number; version: number },
    unasked: ReadonlyArray<{ userId: string; deviceId: string }>,
  ) => Promise<void>;
  /**
   * Beside the holders of the epoch, the devices the presence rule mails unasked
   * (`ProfileDistribution.changeNoticeTargets`): read BEFORE the landing's
   * transaction, because a roster read may go to the network.
   */
  changeNoticeTargets: (userId: string) => Promise<Array<{ userId: string; deviceId: string }>>;
  /**
   * A NEW EPOCH landed: queue its grant to every device that held the old one and is still in
   * the audience, and drop the old records — in the landing's transaction
   * (`ProfileDistribution.regrantNewEpoch`).
   */
  regrantNewEpoch: (tx: Tx, e: { userId: string; epoch: number }) => Promise<void>;
  /**
   * A first publish queued for the person found a profile on the server and settled without a
   * request: the own profile is read again, so the row draws what the server holds.
   */
  onAlreadyPublished?: () => void;
  /** A publish landed: the distribution layer grants the new epoch, the sync reads the result. */
  onProfilePublished?: (e: {
    userId: string;
    epoch: number;
    version: number;
    rotated: boolean;
  }) => Promise<void> | void;
}

interface ServerState {
  version: number;
  epoch: number | null;
  content: ProfileContent | null;
}

export class ProfilePublisher {
  constructor(private readonly deps: ProfilePublisherDeps) {}

  /** Send one `profile.publish` row. Resolves with the ack; throws what the flusher settles. */
  async publish(row: OutboxRow): Promise<ProfilePublishAck> {
    const payload = readProfilePublishPayload(row.payload);
    let sealed = readSealed(row.payload);
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      if (!sealed) {
        try {
          sealed = await this.build(row, payload);
        } catch (err) {
          if (!(err instanceof ProfileAlreadyPublished)) throw err;
          logger.info("profile.first_publish_moot", {
            outbox_id: row.outbox_id,
            server_version: err.version,
          });
          this.deps.onAlreadyPublished?.();
          return { version: err.version, epoch: err.epoch, rotated: false };
        }
      }
      try {
        const ack = (await this.deps.rpc.invoke(
          PROFILE_PUBLISH_OP,
          wireOf(payload.user_id, sealed, await this.deps.deviceId()),
          { idempotencyKey: sealed.nonce },
        )) as { version?: unknown } | undefined;
        if (ack?.version !== sealed.version) {
          // The server wrote another version than the one this device signed: not a
          // state to paper over. The row stays unsettled and is sent again.
          throw new Error(
            `profile.publish answered version ${String(ack?.version)}, sealed ${sealed.version}`,
          );
        }
        return await this.landed(payload.user_id, sealed);
      } catch (err) {
        // A new epoch refused for want of an escrow this device has no key record for yet: the
        // record is on its way (it is put while R is open). A wait by name; the request is built
        // again when it is sent again, so it seals to the record once it has arrived.
        if (
          err instanceof RpcError &&
          err.details?.reason === ESCROW_REQUIRED_FOR_NEW_EPOCH &&
          sealed.escrow_state === "escrow-key-absent"
        ) {
          await this.deps.outbox.updatePayload(row.outbox_id, rawWithout(row.payload, "sealed"));
          this.deps.requestRecordsPull();
          logger.info("profile.escrow_key_waiting", {
            outbox_id: row.outbox_id,
            epoch: sealed.epoch,
          });
          throw new ProfileEscrowKeyWaitingError(sealed.epoch);
        }
        // The blobs named a roster this device's record is behind: read the roster again and
        // rebuild on the head. Counted as one of the flush's attempts.
        if (
          err instanceof RpcError &&
          err.code === "CONFLICT" &&
          err.details?.reason === PROFILE_ROSTER_NOT_HEAD
        ) {
          logger.info("profile.publish_roster_behind", {
            outbox_id: row.outbox_id,
            current_roster_version: err.details?.current_roster_version ?? null,
          });
          await this.deps.refreshOwnRoster();
          await this.deps.outbox.updatePayload(row.outbox_id, rawWithout(row.payload, "sealed"));
          sealed = null;
          continue;
        }
        if (classifyPublishFailure(err) !== "lost-race") throw err;
        logger.info("profile.publish_version_conflict", {
          outbox_id: row.outbox_id,
          attempt: attempt + 1,
        });
        await this.deps.outbox.updatePayload(row.outbox_id, rawWithout(row.payload, "sealed"));
        sealed = null;
      }
    }
    throw new RpcError({
      code: "CONFLICT",
      message: `lost the profile compare-and-set ${MAX_CAS_ATTEMPTS} times in one flush`,
      retryable: true,
      details: { reason: PROFILE_VERSION_CONFLICT },
    });
  }

  private async build(row: OutboxRow, payload: ProfilePublishPayload): Promise<SealedRequest> {
    const userId = payload.user_id;
    let own = await this.deps.keys.getOwnFresh(userId);
    if (!own) {
      const outcome = await this.deps.ownerKeyMissing(userId);
      if (outcome !== "present") throw new ProfileOwnerKeyLostError(userId, outcome);
      own = await this.deps.keys.getOwnFresh(userId);
      if (!own) throw new ProfileOwnerKeyLostError(userId, "waiting");
    }
    let server: ServerState;
    try {
      server = await this.readServer(userId, own.epoch, own.root, await this.recordedVersion(own));
    } catch (err) {
      // A sibling's rotation this device has no root for yet: if it is the one this row asked
      // for, the row is moot now — not a wait for a root that would then rotate again.
      if (err instanceof ProfileOwnerKeyStaleError) {
        // A profile is there, at an epoch past this device's: a first publish owes nothing.
        if (payload.if_unpublished) throw new ProfileAlreadyPublished(0, err.serverEpoch);
        supersededOrNot(payload, err.serverEpoch);
      }
      throw err;
    }
    // THE FIRST PUBLISH QUEUED FOR THE PERSON publishes only over nothing: a profile on the server
    // (a sibling's, or one that landed since it was queued) is never written over by a row the
    // person did not type. Asked again on a rebuild after a lost race, which is exactly a sibling
    // publishing first.
    // MUTATION: not asked — the local row's every field, stamped with no time, goes over a
    //   sibling's profile.
    if (payload.if_unpublished && server.version > 0) {
      throw new ProfileAlreadyPublished(server.version, server.epoch ?? own.epoch);
    }
    // A request built again after a lost race asks again: a rotation another device landed
    // meanwhile is never turned into a second one.
    const superseded = supersededOrNot(payload, server.epoch ?? 0);
    // OVER A LOST EPOCH ONLY THE PERSON'S OWN EDIT PUBLISHES: no content can be merged
    // (no device opens the server's blob), so the publish is built from the row alone — after a
    // recovery an EMPTY row. A rotation or any other request that names no field would sign a
    // blank profile over the person's last one. It ends as the lost root's publish does; the
    // person enters the profile again, and that edit is a new row that names its fields.
    if (
      server.content === null &&
      server.epoch !== null &&
      server.epoch < own.epoch &&
      payload.fields.length === 0
    ) {
      logger.warn("profile.publish_over_lost_epoch_without_edit", {
        serverEpoch: server.epoch,
        ownEpoch: own.epoch,
      });
      throw new ProfileOwnerKeyLostError(userId, "lost");
    }
    // What the publish does not take from the row is the server's: the row draws it too, before
    // anything is sealed (after a recovery the row is empty and the own apply was
    // deferred behind this very publish, so nothing else would ever write it).
    // A field another device of the account set later than this row is that device's: taken from the server's profile, drawn on the row, and not written over.
    const stillOwn = server.content
      ? fieldsStillOwn(payload.fields, payload.set_at, server.content.setAt)
      : payload.fields;
    if (stillOwn.length < payload.fields.length) {
      logger.info("profile.publish_fields_superseded", {
        superseded: payload.fields.filter(f => !stillOwn.includes(f)),
      });
    }
    if (server.content) await this.layServerContent(userId, stillOwn, server.content);
    const local = await this.readLocal(userId);

    const content = {
      ...(server.content
        ? applyFields(server.content, local, stillOwn)
        : contentFromColumns(local)),
      setAt: fieldTimesAfter(server.content?.setAt, stillOwn, payload.set_at),
    };

    // A new epoch only changes who can read what is already published. A rotation request
    // another device has answered asks for none; a dirty epoch still does.
    const rotate = server.content !== null && ((payload.rotate && !superseded) || own.dirty);
    const epoch = rotate ? Math.max(server.epoch ?? own.epoch, own.epoch) + 1 : own.epoch;
    const root = rotate ? generateProfileRootKey() : own.root;
    const version = server.version + 1;

    // A NEW EPOCH CARRIES THE KEYRING, sealed under the new root, in the same request: the server
    // writes both or neither, so a new device never meets a profile at e+1 beside a keyring
    // still sealed under e. The first publish (no epoch on the server) carries none; the
    // lost-epoch publish (own epoch above the server's) does.
    const serverEpoch = server.epoch ?? 0;
    const keyring =
      serverEpoch > 0 && epoch > serverEpoch
        ? await this.deps.keyring.sealForRotation({
            userId,
            oldRoot: own.root,
            oldEpoch: own.epoch,
            newRoot: root,
            newEpoch: epoch,
          })
        : null;

    // A NEW EPOCH CARRIES THE ESCROW: the first publish (no epoch on the server)
    // and every epoch above the server's — a rotation, the lost-epoch publish. Sealed per build:
    // a rebuild after a lost race seals again for the epoch it now creates. An ordinary publish
    // carries none (the server refuses one at an unchanged epoch).
    const createsEpoch = serverEpoch === 0 || epoch > serverEpoch;
    const escrowAnswer = createsEpoch
      ? await this.deps.escrow.sealFor({ userId, epoch, root })
      : null;
    if (escrowAnswer?.kind === "escrow-key-unverified") {
      logger.error("profile.escrow_key_unverified", undefined, { reason: escrowAnswer.reason });
      throw new ProfileEscrowKeyUnverifiedError(escrowAnswer.reason);
    }

    const signer = await this.deps.signer();
    const rosterVersion = await this.deps.rosterVersion(userId);
    const pair = sealProfilePair({
      userId,
      epoch,
      version,
      rosterVersion,
      fullKey: deriveProfileKey(root, PROFILE_TIER_FULL, userId, epoch),
      cardKey: deriveProfileKey(root, PROFILE_TIER_CARD, userId, epoch),
      content,
      signerDeviceId: signer.deviceId,
      signerSecretKey: signer.secretKey,
    });

    const newCid = ownAvatarCid(content.avatar);
    const prevCid = server.content ? ownAvatarCid(server.content.avatar) : null;
    const sealed: SealedRequest = {
      nonce: `${row.idempotency_key}:${generateUUID()}`,
      expected_version: server.version,
      epoch,
      version,
      full_blob: toBase64(pair.full),
      card_blob: toBase64(pair.card),
      digest_hex: blobDigestHex(pair.full),
      avatar_claim: newCid === prevCid ? null : { cid: newCid, prev_cid: prevCid },
      new_root_sealed: rotate ? await this.deps.keys.sealForPayload(root) : null,
      keyring,
      escrow:
        escrowAnswer?.kind === "sealed"
          ? { suite: escrowAnswer.suite, sealed: escrowAnswer.sealed }
          : null,
      escrow_state: escrowAnswer ? escrowAnswer.kind : "no-new-epoch",
    };
    await this.deps.outbox.updatePayload(row.outbox_id, { ...rawOf(row.payload), sealed });
    return sealed;
  }

  /**
   * The newest version of its own profile this device has recorded: what it published or applied
   * (`profile_own.version`), or what the own row says it drew (`users.profile_version`).
   */
  private async recordedVersion(own: { userId: string; version: number }): Promise<number> {
    const row = await this.deps.db.getFresh<{ profile_version: number | null }>(
      `SELECT profile_version FROM users WHERE user_id = ?`,
      [own.userId],
    );
    return Math.max(own.version, row?.profile_version ?? 0);
  }

  /** What the server holds, opened with this account's own keys; version 0 when nothing is published. */
  private async readServer(
    userId: string,
    ownEpoch: number,
    root: Uint8Array,
    recordedVersion: number,
  ): Promise<ServerState> {
    const answer = (await this.deps.rpc.invoke("profile.fetch", {
      user_ids: [userId],
      have: {},
    })) as { profiles?: Array<Record<string, unknown>> } | undefined;
    const entry = answer?.profiles?.find(p => p.user_id === userId);
    if (!entry) throw new Error("profile.fetch of this account answered without it");
    if (entry.status === "not_published") {
      if (recordedVersion > 0) throw serverRollback(0, recordedVersion);
      return { version: 0, epoch: null, content: null };
    }
    if (
      entry.status !== "ok" ||
      typeof entry.full_blob !== "string" ||
      typeof entry.card_blob !== "string"
    ) {
      throw new Error(`profile.fetch of this account answered ${String(entry.status)}`);
    }
    const bytes = fromBase64(entry.full_blob);
    const header = decodeProfileBlob(bytes);
    if (header.epoch > ownEpoch) throw new ProfileOwnerKeyStaleError(header.epoch, ownEpoch);
    // AN OLDER GENUINE BLOB IS A ROLLBACK: laid on the row and merged into the next
    // publish it would undo the owner's later fields (the screenshot block, Ghost Trail
    // included) and sign them again. Refused by name before anything is laid or merged.
    if (header.version < recordedVersion) {
      throw serverRollback(header.version, recordedVersion);
    }
    const at = {
      rosterVersion: header.rosterVersion,
      profileVersion: header.version,
      pairDigestHex: profilePairDigestHex(bytes, fromBase64(entry.card_blob)),
      remembered: false,
      evidence: entry.signer_evidence,
    };
    // THE ROOT WAS LOST AND A NEW EPOCH MINTED ABOVE THE SERVER'S: the
    // blob the server holds is of an epoch no key on any device opens, so there
    // is no content to merge a change into. The person enters a name and an
    // avatar again, and this publish — at the new epoch, on top of the server's
    // version — is the first the new root has made. Only that case has an own
    // epoch above the server's: a rotation lands its root after the server's
    // answer (`landed`), never before.
    if (header.epoch < ownEpoch) {
      logger.info("profile.publish_over_lost_epoch", { serverEpoch: header.epoch, ownEpoch });
      return { version: header.version, epoch: header.epoch, content: null };
    }
    // Judged at the roster the blob names: after a recovery the last publish is
    // signed by a device the recovery revoked, judged by the evidence served with it.
    const signer = await this.deps.signerKey(userId, header.signerDeviceId, at);
    let opened;
    try {
      opened = openProfileBlob({
        userId,
        blob: bytes,
        signerKeyOf: id => (id === header.signerDeviceId ? signer : null),
        applied: null,
        held: tier =>
          tier === PROFILE_TIER_FULL
            ? { epoch: ownEpoch, key: deriveProfileKey(root, tier, userId, ownEpoch) }
            : null,
      });
    } catch (err) {
      if (err instanceof ProfileRefusal) {
        logger.error("profile.own_blob_refused", err, { userId, reason: err.reason });
      }
      throw err;
    }
    if (opened.status !== "opened") {
      throw new Error(`this account's own profile did not open: ${opened.status}`);
    }
    const { suite: _suite, userId: _u, epoch: _e, version: _v, ...content } = opened.plaintext;
    return { version: opened.plaintext.version, epoch: opened.plaintext.epoch, content };
  }

  /**
   * Lay the server's content onto the own row for every field no publish of this account still
   * carries — this row's own fields, and those of any other publish pending, in flight or parked
   * (each holds a value the person typed) — in one transaction, so an edit committed meanwhile
   * is either seen as queued or committed after (and then named by its own publish).
   */
  private async layServerContent(
    userId: string,
    ownFields: readonly ProfileField[],
    server: ProfileContent,
  ): Promise<void> {
    const laid = await this.deps.db.runInTransaction(async tx => {
      const carried = new Set<ProfileField>(ownFields);
      for (const r of await this.deps.outbox.unsettledOrParkedPayloads(
        PROFILE_PUBLISH_OP,
        userId,
        tx,
      )) {
        const queued = readProfilePublishPayload(r.payload);
        // A first publish queued for the person holds nothing they typed back.
        if (!carriesTypedFields(queued)) continue;
        for (const f of queued.fields) carried.add(f);
      }
      const free = PROFILE_FIELDS.filter(f => !carried.has(f));
      return layOwnServerFields(tx, userId, free, server);
    });
    if (laid.length > 0) logger.info("profile.own_server_fields_laid", { fields: laid });
  }

  private async readLocal(userId: string): Promise<ProfileColumns> {
    const row = await this.deps.db.getFresh<ProfileColumns>(
      `SELECT username, display_name, bio, profile_picture_url, avatar_encryption_key,
              ghost_trail_enabled, screenshot_block_enabled
         FROM users WHERE user_id = ?`,
      [userId],
    );
    if (!row) throw new Error(`no local row for ${userId}: nothing to publish`);
    return row;
  }

  /**
   * The server took it: the root (if new) and the version become this device's, in one
   * transaction — with the change notices an ordinary publish owes its holders, so the version
   * is never this device's without them. A retry after a crash between
   * this commit and the row's SYNCED lands here again: the version is raised to itself and the
   * notices, keyed by the version, are owed once.
   */
  private async landed(userId: string, sealed: SealedRequest): Promise<ProfilePublishAck> {
    const rotated = sealed.new_root_sealed !== null;
    const unasked = rotated ? [] : await this.deps.changeNoticeTargets(userId);
    await this.deps.db.runInTransaction(async tx => {
      if (sealed.new_root_sealed) {
        await this.deps.keys.saveOwn(
          {
            userId,
            epoch: sealed.epoch,
            root: await this.deps.keys.openFromPayload(sealed.new_root_sealed),
            version: sealed.version,
            dirty: false,
          },
          tx,
        );
      } else {
        await this.deps.keys.raiseOwnVersion(userId, sealed.version, tx);
      }
      await markOwnPublished(tx, userId, {
        epoch: sealed.epoch,
        version: sealed.version,
        digestHex: sealed.digest_hex,
        // The pair this version is: what a removal this device signs offline commits to.
        pairDigestHex: profilePairDigestHex(
          fromBase64(sealed.full_blob),
          fromBase64(sealed.card_blob),
        ),
      });
      if (rotated) {
        await this.deps.regrantNewEpoch(tx, { userId, epoch: sealed.epoch });
      } else {
        await this.deps.queueChangeNotices(
          tx,
          { userId, epoch: sealed.epoch, version: sealed.version },
          unasked,
        );
      }
    });
    await this.deps.onProfilePublished?.({
      userId,
      epoch: sealed.epoch,
      version: sealed.version,
      rotated,
    });
    return { version: sealed.version, epoch: sealed.epoch, rotated };
  }
}

/**
 * Whether the server has left the epoch this row's rotation was for. A row that asks for
 * nothing else is moot by name (throws `ProfileRotationSupersededError`); a row that also names
 * fields publishes them, without the rotation. False for a row that asks for no rotation.
 */
function supersededOrNot(payload: ProfilePublishPayload, serverEpoch: number): boolean {
  if (payload.rotate_from === null || serverEpoch <= payload.rotate_from) return false;
  if (payload.fields.length === 0) {
    throw new ProfileRotationSupersededError(payload.rotate_from, serverEpoch);
  }
  return true;
}

function wireOf(userId: string, s: SealedRequest, signerDeviceId: string): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    user_id: userId,
    nonce: s.nonce,
    sender_device_id: signerDeviceId,
    expected_version: s.expected_version,
    epoch: s.epoch,
    full_blob: s.full_blob,
    card_blob: s.card_blob,
  };
  if (s.avatar_claim) wire.avatar_claim = s.avatar_claim;
  if (s.keyring) wire.keyring = s.keyring;
  if (s.escrow) wire.escrow = s.escrow;
  return wire;
}

function rawOf(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

function rawWithout(raw: string, key: string): Record<string, unknown> {
  const { [key]: _gone, ...rest } = rawOf(raw);
  return rest;
}

function readSealed(raw: string): SealedRequest | null {
  const s = rawOf(raw).sealed as SealedRequest | undefined;
  if (!s) return null;
  if (
    typeof s.nonce !== "string" ||
    typeof s.full_blob !== "string" ||
    typeof s.card_blob !== "string" ||
    !Number.isSafeInteger(s.version) ||
    !Number.isSafeInteger(s.expected_version) ||
    !Number.isSafeInteger(s.epoch)
  ) {
    throw new Error("profile.publish: the sealed request in the row is unreadable");
  }
  return s;
}
