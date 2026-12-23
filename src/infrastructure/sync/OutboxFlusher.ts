/**
 * OutboxFlusher — background worker that drains the outbox.
 *
 * Responsibilities:
 *   1. Periodically poll for due rows (PENDING + next_attempt_at <= now)
 *   2. Per-conversation FIFO ordering; parallelism across conversations. A
 *      write that SETS a state (a mute, a setting, a pin) is also never sent
 *      before an older, unsettled write of the same state, wherever it queued:
 *      the selector does not hand it back (`outboxOrder.ts`)
 *   3. Per-row INFLIGHT → SYNCED on success / scheduleRetry on retryable / FAILED on permanent
 *   4. Wake on `outbox_changed` events (debounced)
 *   5. Pause on AUTH_REQUIRED until auth refresh completes
 *
 * Delegates ALL real network I/O to the injected RpcClient — testable with a
 * fake client that returns scripted responses.
 */

import { REOPEN_JOBS, armReopenJob } from "@/infrastructure/db/historyReopenWork";
import {
  REPORT_CREATE_OP,
  reportFileIdOf,
  reportJobOf,
  reportWireOf,
  settledReportPayload,
} from "@/core/use-cases/reports/reportJob";
import type { StoredFileSession } from "@/data/attachments/storedFileUpload";
import { AccountEndedError, markAccountEnded } from "@/infrastructure/account/accountEnded";
import { AccountRecordError } from "@/data/crypto/v2/accountRecord";
import {
  MAIL_KIND_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_WANT,
} from "@/data/crypto/v2/profileGrant";
import {
  ADMISSION_ANSWER_OPS,
  ADMISSION_ANSWER_SETTLED,
} from "@/core/use-cases/deviceAdmission/answerProgress";
import type { ChangeEmitter, Tx, TxOptions } from "@/infrastructure/db";
import {
  CONVERSATION_CREATE_OPS,
  type IOutboxRepository,
  type WaitingRelease,
} from "@/data/repositories/OutboxRepository";
import {
  endExceptionsAfterConfirmedOp,
  endsMembership,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { logger, serializeError } from "@/infrastructure/logger";
import {
  DEPARTURE_SIGNING_KEY,
  SIGNED_DEPARTURE_OPS,
  afterLinkRefused,
  afterLinkUnacceptable,
  readDepartureSigning,
} from "@/core/use-cases/groupState/departureSigning";
import {
  ADMISSION_SIGNING_KEY,
  ADMISSION_RESIGN_REASONS,
  SIGNED_ADMISSION_OPS,
  admittedUserIds,
  afterAdmissionLinkRefused,
  readAdmissionSigning,
} from "@/core/use-cases/groupState/admissionSigning";
import {
  SIGNED_ROLE_OPS,
  roleChangeOf,
  roleChangeWantsSigning,
  type RoleChange,
} from "@/core/use-cases/groupState/roleChangeSigning";
import type {
  AdmissionSignature,
  DepartureSignature,
  RebaseOutcome,
} from "@/infrastructure/crypto/groupStateSigning";
import type { OwnAdmissionLinkRecord } from "@/core/use-cases/groupState/recordOwnAdmissionLink";
import { AdmissionHandOverTiming } from "@/infrastructure/sync/admissionHandOverTiming";
import { REBASE_GENERATION_KEY } from "@/core/use-cases/groupState/appendGroupStateLink";
import { NFT_RECONCILE_OP, stampNftReconcileAcked } from "@/core/use-cases/settings/nftReconcile";
import {
  ARCHIVE_HANDOVER_OP,
  ArchiveHandOverWaiting,
  HANDOVER_RELEASED_BY,
  HANDOVER_GROUP_PATH,
  type ArchiveHandOverPrepared,
  type ArchiveHandOverRequest,
  type ArchiveHandOverStore,
  readArchiveHandOver,
  ArchiveHandOverUnreadableError,
  HANDOVER_UNREADABLE,
  remainderOfArchiveHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import {
  ARCHIVE_KEY_AWAITED_REASON,
  ArchiveKeyAwaitedError,
} from "@/core/use-cases/archive/sendArchiveMessage";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  PROFILE_MAIL_OP,
  isMootRefusedChangeNotice,
} from "@/infrastructure/profile/profileMail";
import { isMootRefusedConfirm } from "@/core/use-cases/session/sessionConfirm";
import {
  HISTORY_LOCKED_REASON,
  HISTORY_LOCKED_RECHECK_MS,
  RETRY_AFTER_OVER_BOUND,
  SERVER_NAMED_WAIT_BOUND_S,
  serverWaitOverBound,
  waitOf,
  type WaitContext,
} from "./outboxWait";
import type { ConnectionState, OutboxRow } from "./types";
import {
  CircuitOpenError,
  OutboxWait,
  REQUEST_NOT_SENT_REASON,
  RpcError,
  SENT_ON_ANY_BUILD,
  growingWaitMs,
  isParkedRow,
  type RpcClient,
} from "./types";
import { INTERRUPTED, isInterruption } from "./suspension";

import { GENESIS_SENDS, type OutboxHold } from "@/infrastructure/crypto/deviceStanding";
import {
  GROUP_BLOCK_KEPT_MEMBERSHIP,
  groupBlockMembership,
  isBlockOp,
  settleBlockAck,
} from "@/core/use-cases/blocks";
import type { GroupRoomRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { BlockRepository } from "@/data/repositories/BlockRepository";
import { GROUP_BAN_OP, type GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import {
  readSessionConfirm,
  SESSION_CONFIRM_OP,
  type PreparedSessionConfirm,
  type SessionConfirmRequest,
} from "@/core/use-cases/session/sessionConfirm";
import {
  isProfileMailKind,
  profileMailOfClosedRow,
  readProfileMail,
  type ClosedProfileMail,
  type PreparedProfileMail,
  type ProfileMailMoot,
  type ProfileMailRequest,
} from "@/infrastructure/profile/profileMail";
import {
  QUEUED_EDIT_OP,
  QUEUED_SEND_OP,
  editFailureReasonOfRpc,
  failureReasonOfRpc,
  ownCopyOfSealedEdit,
  readQueuedEdit,
  readQueuedSend,
  refusalOf,
  wireOfQueued,
  type QueuedSend,
} from "@/core/use-cases/messages/queuedSend";
import { EDIT_REFUSED } from "@/shared/editState";
import { writesPairCode } from "@/infrastructure/sync/pairCodeAck";

import { PROFILE_PUBLISH_OP } from "@/core/use-cases/profile/publishProfile";
import type { PublishEnd } from "@/core/use-cases/profile/settleEndedPublish";
import { KEYRING_PUBLISH_OP } from "@/infrastructure/profile/ProfileKeyring";
import { GROUP_CARD_PUBLISH_OP, GroupCardWaitingError } from "@/infrastructure/profile/GroupCards";
import { ARCHIVE_KEY_LINK_OP } from "@/core/use-cases/archive/archiveKeyLinks";
import {
  ProfileEscrowKeyUnverifiedError,
  ProfileOwnerKeyLostError,
  ProfileRotationSupersededError,
} from "@/infrastructure/profile/ProfilePublisher";
import {
  QUEUED_UPLOAD_OP,
  UploadWaitingForConnection,
  UploadWaitingForSession,
  refusalOfUpload,
} from "@/core/use-cases/attachments/queuedUploadJob";
import type { QueuedUploadOutcome } from "@/core/use-cases/attachments/runQueuedUpload";
import {
  ATTACHMENT_RELEASE_OP,
  isMessageSendOp,
  releaseUnsentFilesOf,
} from "@/core/use-cases/attachments/attachmentClaim";
import { AVATAR_UPLOAD_OP } from "@/core/use-cases/profile/queuedAvatarUpload";
import type { AvatarUploadOutcome } from "@/core/use-cases/profile/runAvatarUpload";
import { QUIESCE_BUDGET_MS, settleWithin } from "@/infrastructure/infraLifetime";
import { isDeliveryOp } from "@/infrastructure/delivery/interfaces";
import { laneOf, orderedByKeysAndParentsAlone } from "@/infrastructure/sync/outboxLanes";
import { Turns } from "@/shared/turns";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { SEND_REFUSED, type SendFailureReason } from "@/shared/sendFailure";
import {
  STALE_WRITE,
  isStaleWriteDetails,
  refusalRestoreOf,
  staleWriteOf,
  type RefusalRestore,
  type StaleWriteRefusal,
} from "./outboxVersion";

/**
 * How long a SYNCED row is kept. A row is read after it lands by the
 * things that ask whether a write is still carried (a reconcile, a vanish
 * waiting for its row, a re-key for its revocation), and those can only be
 * answered by the event that echoes the write reaching this device, or by the
 * server's own snapshot. The server keeps its events log for seven days
 * (`prune-events-log`), so an effect that has not reached this device by then
 * comes from a snapshot, which no outbox row stands in for. An unsettled child
 * of a SYNCED row keeps it regardless, and so does the account's genesis while
 * its admission still reads "publishing" (`pruneSynced`).
 */

export const SYNCED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The account's own vanish (`vanishAccount`): its ack ends the account on this device. */
/** The flusher's settles, named on the write lane for `db.lane_waited`. */
const OUTBOX_TX: TxOptions = { origin: "outbox" };

const ACCOUNT_VANISH_OP = "account.vanish";

/** A public group's own delete of one message, and of several (`deleteMessage.ts`). */
export const PUBLIC_DELETE_OP = "message.delete";
export const PUBLIC_DELETE_BULK_OP = "message.delete-bulk";

/**
 * What a drain of the due rows came to (`drainDue`): nothing left due or in flight (`drained`),
 * what still is (`due`), every row not yet settled, backing off included (`waiting`), and whether
 * the flusher was stopped, when nothing was sent and nothing answered says it was.
 */
export interface DrainDueResult {
  drained: boolean;
  due: number;
  waiting: number;
  stopped?: true;
  /** Its caller let it go (`signal`): it ended at once, and `waiting` was not read. */
  aborted?: true;
}

/** What the answer to a public group's own delete settles on this device. */
export interface PublicDeleteSettle {
  /** Deleted on the server (by this call or before it): erased here now. */
  confirmed: string[];
  /** Hidden here and kept by the server: put back. */
  rejected: string[];
  /** An answer that could not be read: nothing is erased or restored; the sync settles it. */
  unreadable: boolean;
  requested: number;
  confirmedByThis: number;
  alreadyGone: number;
  hasDeleted: boolean;
  hasAlreadyDeleted: boolean;
}

/**
 * Read the server's answer to `message.delete` / `message.delete-bulk`.
 *
 * The delete was applied locally at enqueue time for every id in the payload. The bulk answer
 * names the ids it ACTUALLY deleted (`deleted`), which can be a subset — a role that changed
 * since the local check, or a message someone else already removed — and those that were gone
 * already (`already_deleted`). The two ways an id can be missing from `deleted` differ: REFUSED
 * (the right was lacking) must be restored; ALREADY GONE (another device removed it first) must
 * stay hidden — restoring it resurrects a message everybody else has lost, and the cursor has
 * passed its deletion event. Both named ids are deleted on the server: erased here.
 *
 * A field that is absent or not a list is NOT the empty set: an answer that cannot be read is
 * not acted on at all ("no ids came back" would read as "everything refused" and restore a batch
 * correctly deleted, or as "everything confirmed" and erase one that was not). The single
 * delete answers `{message_id, deleted_at}` or `{message_id, already_deleted: true}`, and a
 * refusal is an error, never an answer: an answer naming the message confirms it.
 */
export function settlePublicDeleteAck(
  op: string,
  payload: Record<string, unknown>,
  ack: unknown,
): PublicDeleteSettle {
  const answer = (ack ?? null) as Record<string, unknown> | null;
  if (op === PUBLIC_DELETE_OP) {
    const id = typeof payload.message_id === "string" ? payload.message_id : null;
    const named = id !== null && answer?.message_id === id;
    const gone = named && answer?.already_deleted === true;
    return {
      confirmed: named ? [id] : [],
      rejected: [],
      unreadable: !named,
      requested: id === null ? 0 : 1,
      confirmedByThis: named && !gone ? 1 : 0,
      alreadyGone: gone ? 1 : 0,
      hasDeleted: named,
      hasAlreadyDeleted: named,
    };
  }
  const requested = Array.isArray(payload.message_ids)
    ? (payload.message_ids as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const idList = (field: string): string[] | null => {
    const v = answer?.[field];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  };
  const deleted = idList("deleted");
  const gone = idList("already_deleted");
  const readable = deleted !== null && gone !== null;
  const named = new Set([...(deleted ?? []), ...(gone ?? [])]);
  return {
    confirmed: readable ? requested.filter(id => named.has(id)) : [],
    rejected: readable ? requested.filter(id => !named.has(id)) : [],
    unreadable: !readable,
    requested: requested.length,
    confirmedByThis: deleted?.length ?? 0,
    alreadyGone: gone?.length ?? 0,
    hasDeleted: deleted !== null,
    hasAlreadyDeleted: gone !== null,
  };
}

/**
 * The ops that upload a sealed file and run beside the pass: an
 * attachment's, and the own avatar's. What hangs off one — the message, the profile publish —
 * is passed over until it has landed.
 */
function isUploadOp(op: string): boolean {
  return op === QUEUED_UPLOAD_OP || op === AVATAR_UPLOAD_OP;
}

const DEFAULTS = {
  BATCH_SIZE: 50,
  // Awaited calls in the air at once (`sendTurns`), across every lane.
  PARALLELISM: 4,
  KICK_DEBOUNCE_MS: 50,
  // Per-attempt backoff in ms; capped at last entry. attempts: 1, 2, 3, 4, 5, 6+
  BACKOFF_MS: [2_000, 5_000, 15_000, 60_000, 300_000, 1_800_000],
  MAX_ATTEMPTS: 8,
  IDLE_INTERVAL_MS: 30_000,
};

/**
 * The outbox's attempt bound and backoff curve, shared with the delivery
 * plane's jobs: one rule for how hard a write is tried.
 */
export const OUTBOX_MAX_ATTEMPTS = DEFAULTS.MAX_ATTEMPTS;
export const OUTBOX_BACKOFF_MS: readonly number[] = DEFAULTS.BACKOFF_MS;

interface OutboxFlusherOptions {
  batchSize?: number;
  parallelism?: number;
  kickDebounceMs?: number;
  backoffMs?: number[];
  maxAttempts?: number;
  idleIntervalMs?: number;
  /**
   * How long `stop()` waits for the uploads it aborted. Defaults to
   * the one budget every teardown wait shares (`QUIESCE_BUDGET_MS`).
   */
  uploadStopBudgetMs?: number;
}

interface OutboxFlusherDeps {
  outbox: IOutboxRepository;
  /**
   * The delivery plane's rows: a `dm.*` row is never sent as an
   * RPC. The flusher claims it and hands it to the DepositScheduler, which runs
   * it beside the pass — its copies wait out their jitter and their doors —
   * and settles the row itself. `stop` waits for what it runs.
   */
  deliveries: {
    run(row: OutboxRow): Promise<void>;
    stop(): Promise<void>;
    /**
     * Whether the delivery plane's own copies, apart from their settled rows, are still going (a
     * pass or a copy in flight, or one due now): the drain counts them as work (`drainDue`).
     */
    ownCopiesGoing?(): Promise<boolean>;
  };
  /**
   * The group log's write loop: a `grp.log-append` row is never sent as an
   * RPC. The flusher claims it and runs `GroupLogWriter.run` beside the pass; the writer
   * settles the row itself (landed, superseded, refused, parked, or a retry), and the
   * never-park rule of rekey / remove / leave lives there (it never reaches
   * `parkExhausted`). Absent until the composition root wires the group log: such a row is then
   * left PENDING and named (`outbox.group_log_unwired`), never claimed.
   */
  groupLog?: { run(row: OutboxRow): Promise<unknown> };
  rpc: RpcClient;
  /**
   * Calls sent from this device so far (monotonic): read around a row's attempt
   * to tell a failure that spent nothing from one that was tried (`spentNothing`).
   */
  sentCallCount: () => number;
  emitter: ChangeEmitter;
  // Post-ack write-back for message.delete-bulk. A bulk delete is applied
  // locally BEFORE it ships, so any message the server declines to delete is
  // left tombstoned here while still alive everywhere else. `restoreLocal` puts
  // those rows back so the local DB stays an honest projection of the server.
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  };
  // Post-ack write-back for the block ops: the instance takes the server's seq
  // in the transaction that marks its op SYNCED (tickets 3173, 3179).
  blockRepo: Pick<BlockRepository, "stampOwn" | "applyEnded">;
  // Post-ack write-back for group.ban: the seq of the group's admins' topic the
  // ban was announced at lands on the device's own row, in the transaction that marks the op
  // SYNCED.
  groupBanRepo: Pick<GroupBanRepository, "stampOwn">;
  // Post-ack write-back for room.delete: the server deleted the room, so its
  // tombstone no longer keeps it to restore (`local_row`, 0136).
  roomRepo: Pick<GroupRoomRepository, "confirmDeleted">;
  messageRepo: {
    restoreLocal(messageIds: string[], tx: Tx): Promise<void>;
    /**
     * A public group's own delete the server confirmed in its answer:
     * the rows keep their tombstones and nothing of the messages, in the ack's transaction.
     */
    eraseConfirmedDeletes(messageIds: readonly string[], tx: Tx): Promise<void>;
    markSent(
      messageId: string,
      serverSeq: number,
      createdSeq: number | null,
      serverTimestamp: number,
      tx: Tx,
    ): Promise<void>;
    markEditSynced(
      messageId: string,
      versionId: string,
      serverSeq: number,
      ownCopy: string | null,
      editedAt: string,
      tx: Tx,
    ): Promise<void>;
    /**
     * A message whose send was answered for good — refused by the server, or by
     * the seal. Never for a failure that retrying can change.
     */
    markFailed(messageId: string, reason: string, tx: Tx): Promise<void>;
    /**
     * A message whose send ran out of attempts: drawn as parked, not as
     * sending and not as refused. Boot puts it back (`rehydrateInflightOnBoot`).
     */
    markParked(messageId: string, tx: Tx): Promise<void>;
    /** An edit of this device's that ran out of attempts: parked, nothing undone. */
    markEditParked(messageId: string, versionId: string, tx: Tx): Promise<void>;
    /**
     * An edit of this device's refused for good: the row back on
     * the version the server holds, named. False when a newer edit shows.
     */
    refuseEdit(messageId: string, versionId: string, reason: string, tx: Tx): Promise<boolean>;
  };
  /**
   * This device's roster id, or "" before it has provisioned one. Stamped on
   * every op that carries ciphertext this device sealed (`DEVICE_SCOPED_OPS`).
   */
  selfDeviceId: () => Promise<string>;
  /**
   * What this device's standing lets the outbox send (`outboxHoldOf`): nothing
   * while it waits to be admitted or before a new account's version 1
   * is queued — the server refuses it every write, and each would come back a
   * refusal — and only that version (`GENESIS_SENDS`) while it is on its way.
   * Kicked again when it moves.
   */
  outboxHold: () => OutboxHold;
  /**
   * True while the namespace refuses this build or device (AppRefusalBanner). Every write waits for it to clear — each
   * would be refused, or spend its attempts against a socket the gateway will
   * not open, and be undone — except the ways out the router takes on any
   * build (`SENT_ON_ANY_BUILD`), while the socket is open: then the refusal
   * is the router's, and those go through.
   */
  appRefused: () => boolean;
  /**
   * Sign this account's departure from a group on the head the server holds
   * now. Called as a departure is SENT — see departureSigning.
   */
  signDeparture: (conversationId: string) => Promise<DepartureSignature>;
  /**
   * Sign again, on the head that won, the membership change a refused
   * `group-state.publish` carried (rebaseLostLinkAsThisAccount).
   */
  rebaseGroupStateLink: (payload: Record<string, unknown>) => Promise<RebaseOutcome>;
  /**
   * Seal the archive key a hand-over row owes and store the
   * envelopes in the row, in the transaction that commits the sessions they
   * advanced — `store` is that write. Called only for a row not sealed yet.
   */
  /**
   * Seal the confirmation a `session.confirm` row owes and store the
   * envelope in the row, in the transaction that steps the session — or say
   * why it is moot. Called only for a row not sealed yet.
   */
  prepareSessionConfirm: (
    input: { mailId: string; request: SessionConfirmRequest },
    store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
  ) => Promise<PreparedSessionConfirm>;
  /**
   * Seal the grant, want or key bundle a profile-mail row owes and store the envelope in the row in the transaction that steps the
   * session — or say why it is moot. Called only for a row not sealed yet.
   */
  prepareProfileMail: (
    request: ProfileMailRequest,
    store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
  ) => Promise<PreparedProfileMail>;
  /**
   * A profile mail row is closed without being delivered — moot, or refused for good: the
   * grant record it stood for is forgotten in the transaction that settles it
   * (`ProfileDistribution.forgetGrant`). A no-op for every other kind. Today the
   * moot path's alone: a refusal goes through `profileMailRefused`.
   */
  forgetProfileGrant: (request: ProfileMailRequest, tx: Tx) => Promise<void>;
  /**
   * A profile mail row is closed for good, undelivered — the server refused it, or it was closed
   * with the row it followed: the record it stood for goes in the transaction that closes it
   * (`ProfileDistribution.mailRefused`). Never called for a row that is only parked.
   */
  profileMailRefused: (mail: ClosedProfileMail, tx: Tx) => Promise<void>;
  /**
   * Whether a profile mail ALREADY SEALED has become moot before it is sent: a grant for an
   * epoch a later rotation replaced, for a recipient the audience no longer gives that tier (a
   * join request that ended), or whose record a newer grant replaced. Null while it still stands.
   */
  mootOfSealedProfileMail: (request: ProfileMailRequest) => Promise<ProfileMailMoot | null>;
  /**
   * Whether profile mail to this account is still owed on the account plane
   * (`profileMailCarried`, planeOf.ts), read from everything committed. Asked when a row is
   * taken to be sent, before anything is sealed.
   */
  profileMailCarried: (recipientUserId: string) => Promise<boolean>;
  prepareArchiveHandOver: (
    input: { conversationId: string; request: ArchiveHandOverRequest },
    store: ArchiveHandOverStore,
  ) => Promise<ArchiveHandOverPrepared>;
  /**
   * Take back an archive key this device minted for a message (or edit) the
   * server refused, whose hand-over rows have just been closed with it: nothing was sent under it and no envelope of it left the
   * device, and a key left bound would be adopted by the next send with no
   * hand-over. Idempotent — a crash before the rows are closed repeats it.
   */
  discardUnsentArchiveKey: (input: { conversationId: string; keyId: string }) => Promise<void>;
  /**
   * Seal a `message.create` — or a `message.edit` — for the people
   * it is for and store the ciphertext in its row, in the transaction that
   * commits the ratchet state the seal stepped. Called only for a row
   * not sealed yet. Resolves with the payload stored (`wireOfQueued` is what is
   * sent of it), or null when there was nothing to send (the message is gone or
   * was deleted — settled by the seal itself). Throws the original error
   * otherwise; `refusalOf` says whether that is a final answer.
   */
  sealQueuedSend: (input: {
    outboxId: string;
    queued: QueuedSend;
  }) => Promise<Record<string, unknown> | null>;
  /**
   * Upload a message's sealed attachments and complete its job:
   * the content ids land on the rows and in the still-unsent `message.create`,
   * and the job is settled, in one transaction. Resolves "moot" when the message
   * is gone — settled by the upload itself. Throws the original error otherwise;
   * `refusalOfUpload` says whether that is a final answer. `connected` is asked
   * before every file: nothing is attempted with the connection down.
   */
  runQueuedUpload: (input: {
    row: OutboxRow;
    signal: AbortSignal;
    connected: () => boolean;
  }) => Promise<QueuedUploadOutcome>;
  /**
   * An upload answered for good: the message FAILED with the reason, its
   * unstored attachments FAILED, the sealed files removed. Called BEFORE the
   * outbox row is marked, so a crash between the two re-runs the job and gets
   * the same answer.
   */
  failQueuedUpload: (input: { row: OutboxRow; reason: SendFailureReason }) => Promise<void>;
  /**
   * Upload the own avatar's sealed picture and complete its job: the
   * content id lands on the users row and nothing is pending any more, in one
   * transaction. Resolves "moot" when the pick was taken back or replaced — settled
   * by the upload itself. Throws the original error otherwise; `refusalOfUpload`
   * says whether that is a final answer. Offline it attempts nothing.
   */
  runAvatarUpload: (input: {
    row: OutboxRow;
    signal: AbortSignal;
    connected: () => boolean;
  }) => Promise<AvatarUploadOutcome>;
  /**
   * An avatar upload answered for good: the avatar is no longer pending and its files
   * are removed. Called BEFORE the outbox row is marked, as `failQueuedUpload` is.
   */
  failAvatarUpload: (input: { row: OutboxRow; reason: SendFailureReason }) => Promise<void>;
  /**
   * Sign this account's admission of members to a group on the head the server
   * holds now. Called as an admission is SENT — see admissionSigning.
   */
  signAdmission: (conversationId: string, add: readonly string[]) => Promise<AdmissionSignature>;
  /**
   * Sign this account's role change — a promotion, a demotion, a hand-over — on
   * the head the server holds now. Called as the op is SENT — see
   * roleChangeSigning.
   */
  signRoleChange: (conversationId: string, change: RoleChange) => Promise<AdmissionSignature>;
  /**
   * An admission carrying a link was acknowledged: keep the link as the head of
   * the local chain (`recordOwnAdmissionLink`), so its key hand-over
   * finds the newcomer there without reading the chain again.
   */
  recordOwnAdmissionLink: (
    conversationId: string,
    link: unknown,
    /** The admission's answer: it names the link the server holds. */
    ack: unknown,
  ) => Promise<OwnAdmissionLinkRecord>;
  /**
   * A `prekeys.publish` was acknowledged: record the server's
   * moment of acceptance of the signed prekey it carried and retire the older
   * pairs from it. Runs in the transaction that marks the row SYNCED, and
   * throws on an ack that does not say when — the row is then sent again.
   */
  settlePrekeysPublished: (
    input: { row: OutboxRow; payload: Record<string, unknown>; ack: unknown },
    tx: Tx,
  ) => Promise<unknown>;
  /**
   * `join-request.create`: the answer names the group's admins, and this keeps them (so the
   * requester's card reaches them while the request is pending), in the transaction that marks the
   * row SYNCED (`joinRequestAdmins.ts`).
   */
  recordJoinRequestAdmins: (input: { row: OutboxRow; ack: unknown }, tx: Tx) => Promise<void>;
  /**
   * A write of the account's pair code was accepted (a rotation, or the settings update that
   * clears it): the code (or none) is the server's at the ack's `server_seq`, taken in the
   * transaction that marks the row SYNCED (`pairCodeAck.ts`). Throws on an ack that
   * names no seq: the row is then sent again, and the server answers it from its record.
   */
  settlePairCodeWrite: (
    input: { row: OutboxRow; payload: Record<string, unknown>; ack: unknown },
    tx: Tx,
  ) => Promise<void>;
  /**
   * Send one `profile.publish` row: the read-modify-write of the encrypted
   * profile, sealed and signed as it is sent (ProfilePublisher). It performs the call itself — a lost compare-and-set is
   * rebuilt and sent again inside it — and resolves with the server's answer.
   */
  publishProfile: (row: OutboxRow) => Promise<unknown>;
  /**
   * A `profile.publish` that ended for good, settled in the transaction that closes it
   * (`settleEndedPublish`): what it did not refuse is queued again and the rows waiting on it wait
   * on the new row, before any pass can close them PARENT_FAILED.
   */
  settleEndedPublish?: (row: OutboxRow, end: PublishEnd, tx: Tx) => Promise<void>;
  /**
   * Send one `keyring.publish` row: the read-modify-write of the own-device keyring (ProfileKeyring) — fetch, merge into `profile_keys_in`, seal, compare-and-set. It
   * performs the calls itself and resolves with what it settled on (a row that finds nothing to
   * write is settled, not failed).
   */
  publishKeyring: (row: OutboxRow) => Promise<unknown>;
  /**
   * Send one `group-card.publish` row: this account's card key for one public group
   * (GroupCards) — read what stands, decide, seal, compare-and-set. It performs the calls
   * itself and resolves with what it settled on, as `publishKeyring`.
   */
  publishGroupCard: (row: OutboxRow) => Promise<unknown>;
  /**
   * Send one `archivekey.link` row: the links this device owes for one conversation,
   * each older archive key it holds sealed under the next newer one. The row names the
   * conversation alone; what is owed, what already stands on the server and the sealing
   * are decided when it is sent. It performs the calls itself, as `publishGroupCard`.
   */
  linkArchiveKeys: (row: OutboxRow) => Promise<unknown>;
  /**
   * A report's sealed file (reportJob.ts): uploaded as a stored file of
   * the row's account, resuming `resume`, the session kept by `onSession` before the
   * first part; answers its file id. And deleted once the server answered.
   */
  uploadReport: (input: {
    accountId: string;
    fileKey: string;
    resume: StoredFileSession | null;
    onSession: (session: StoredFileSession) => Promise<void>;
  }) => Promise<string>;
  discardReportFile: (accountId: string, fileKey: string) => Promise<void>;
  /**
   * Send one `account-record.put` / `account-record.delete` row (C4's
   * AccountRecordSync): the compare-and-set of a sealed record, merged and put
   * again on a version conflict inside it (at most five rounds). It performs
   * the call itself and resolves with what it settled on, as `publishKeyring`.
   */
  accountRecords: { send(row: OutboxRow): Promise<unknown> };
  /**
   * A write the server refused as stale (outboxVersion.ts): bring
   * this device to the server's value — apply the value the refusal sent back,
   * when it sent one, and read the topic it names, whose newer decision this
   * device had not applied when the user decided. Never by sending again.
   */
  convergeStaleWrite: (refusal: StaleWriteRefusal) => Promise<void>;
  /**
   * An edit refused for a fact of its own whose refusal handed the value back as
   * the server holds it: laid back over the row the edit was
   * written to ahead of the server.
   */
  restoreRefused: (restore: RefusalRestore) => Promise<void>;
}

/**
 * Ops that store ciphertext this device sealed, or speak for this device (a
 * `delivery.ack` drops this device's owed rows). Each carries the
 * device that made it, and the server refuses a device removed from the
 * account — a phone removed while offline would otherwise send everything it
 * queued, and every contact would get rows nobody can open (device
 * test).
 *
 * Stamped HERE, at flush, rather than by every use case that enqueues one: the
 * device is a fact about this install, not about the message, and one place
 * cannot be forgotten by the next op that seals something.
 */
const DEVICE_SCOPED_OPS = new Set([
  "message.create",
  "message.edit",
  // The device that decided an exception: a grant is judged against the last
  // decision of ANOTHER device, and the server takes this id only
  // from the session the device proved (oh.RequireActiveDevice).
  "conversation.privacy-exception-set",
  ARCHIVE_HANDOVER_OP,
  SESSION_CONFIRM_OP,
]);

/** A write was refused because this account's signup never finished. */
export const ACCOUNT_UNFINISHED = "account_unfinished";

/**
 * The ops that make this account share a conversation with someone: a request
 * accepted, a direct conversation created. Once one is synced the server serves
 * that account's keys.
 */
const SHARED_CONVERSATION_OPS: ReadonlySet<string> = new Set([
  // A group invitation accepted. A DM is no shared conversation on the server:
  // a contact's keys are read on its door (`door.keys`).
  "message-request.accept",
  // A join request taken: while it is pending the server serves the group's owner and admins'
  // keys to the requester and carries its mail to them (KeyAccess), so a grant to them that
  // was sealed before the request landed (a re-request, a grant queued by another pass) and
  // waits for a shared conversation goes now, not at its floor.
  // MUTATION: left out — that grant waits its growing floor, up to minutes, or the next start.
  "join-request.create",
]);

/**
 * The account's own records: sent by their sync, which seals,
 * compares-and-sets and merges a conflict, never as a bare RPC.
 */
export const ACCOUNT_RECORD_OPS: ReadonlySet<string> = new Set([
  "account-record.put",
  "account-record.delete",
]);

/** Ops that append a link to this account's roster chain. */
export const ROSTER_WRITING_OPS = new Set(["roster.publish", "device.revoke", "device.approve"]);

/** What a lane does after a start path: go on to the next row, or stop at this one (a wall). */
type LaneStep = "next" | "wall";

/**
 * One lane's run: whether it settled anything — a row claimed to send, or a child failed with
 * its parent. A lane that did not, and saw no kick since the scan that fed it, asks for no scan
 * when it ends: the rows it passed over (a hand-over held behind this account's link, a child
 * behind its parent) are still PENDING and due, and a scan started for them would pass them over
 * again, at once, for as long as what they wait for is backing off. What makes them sendable
 * starts a scan of its own: the enqueue, the release, reconnect, foreground, the drain, the idle
 * timer.
 */
interface LaneRun {
  progressed: boolean;
}

/** A lane named in a log line: a conversation's lane by its kind alone, never its id. */
function laneLabel(key: string): string {
  return key.startsWith("GLOBAL") ? key : "conversation";
}

/** An `account-record.put` whose record seals past `MAX_RECORD_BLOB_BASE64`: no retry changes it. */
function isRecordTooLarge(row: OutboxRow, err: unknown): err is AccountRecordError {
  return (
    row.op === "account-record.put" &&
    err instanceof AccountRecordError &&
    err.reason === "record-too-large"
  );
}

export class OutboxFlusher {
  private running = false;
  private removed = false;
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private offEmitter: (() => void) | null = null;
  private offRpcState: (() => void) | null = null;
  private lastRpcState: ConnectionState = "disconnected";
  /**
   * THE SCHEDULER. A scan reads one batch of due rows, groups it by lane (`laneOf`) and starts
   * a lane for each key that is not running; it never waits for a lane. A lane runs its rows in
   * order (`processGroupSerially`) and leaves the running set when it ends. So a call that
   * hangs holds its own lane and nothing else: a row queued in another conversation after it
   * started is scanned and sent while it hangs. Before, a pass read its batch once and ended
   * only when its slowest lane did, and every row queued meanwhile, in any conversation, waited
   * for that call (up to the round trip, per hanging row of the account lane).
   *
   * One scan at a time: a scan asked for while one runs is run once after it (`scanAgain`).
   */
  private scanInFlight: Promise<void> | null = null;
  private scanAgain = false;
  /** The first kick after a quiet spell, armed on the next microtask. */
  private scanQueued = false;
  /** Kicks so far: a lane that ends asks a scan when one arrived after the scan that fed it. */
  private kicks = 0;
  /** The lanes running now, by key: the scan starts none of these and its selector leaves their rows out. */
  private readonly runningLanes = new Set<string>();
  /** Every lane's whole run, its end included: `stop()` and the drain wait for these. */
  private readonly laneWork = new Set<Promise<void>>();
  /**
   * The bound on awaited calls in the air: a turn is taken around claim, send and settle of a
   * row that is awaited (`processOne`), and nowhere else. A row that only starts work (the
   * delivery plane, the group log, an upload) takes none, so a DM is started the moment its lane
   * is scanned, whatever hangs elsewhere. The claim is inside the turn: a row waiting for one
   * stays PENDING.
   * MUTATION: the bound taken per lane — four hung lanes hold a fifth conversation's DM.
   */
  private readonly sendTurns: Turns;
  /**
   * The order of the facts an attempt in flight cannot see: a link landing, a
   * key collected. A counter, never a clock: an attempt that started in the same
   * millisecond as a release it was freed by read that release as landing while
   * it ran, and prepared every freed row twice (seen in CI, outbox-wait).
   */
  private factSeq = 0;
  /**
   * The fact number at which each group's membership link last landed. A key
   * hand-over whose attempt started before that found its member missing from a
   * chain that no longer is — and, being in flight, was out of reach of the
   * release the link triggered. Read when such an attempt settles.
   */
  private readonly linkLandedAt = new Map<string, number>();
  /** Where an admission's time goes, tap to hand-over acknowledged. */
  private readonly admissionTiming = new AdmissionHandOverTiming();
  /**
   * The fact number at which a key of each conversation last landed on this
   * device. A message waiting for the group's archive key whose attempt started
   * before that was out of reach of the release the key triggered, being in
   * flight; read when such an attempt settles.
   */
  private readonly archiveKeysCollectedAt = new Map<string, number>();
  /**
   * The fact number of the last release of profile mail waiting for a shared conversation. An
   * attempt in flight is out of that release's reach (it frees PENDING rows only); one that
   * started before it and comes back refused for want of a shared conversation is due again at
   * once, not at the wait's long floor.
   */
  private sharedConversationReleasedAt = 0;
  /** The fact number at which each row's attempt in flight started (`sendClaimed`). */
  private readonly attemptStartedAt = new Map<string, number>();
  /**
   * The interruptions each row was sent again for without spending an attempt
   * (`interruptionIsFree`). Kept until the row lands or parks: a row interrupted at
   * every wake goes on to the attempt schedule after `FREE_INTERRUPTIONS`.
   */
  private readonly freeInterruptions = new Map<string, number>();
  // The stuck FAILED row. A row marked terminally FAILED kept coming back from
  // peekDue — same outbox_id, same rejection, attempts stuck at 0, forever — and
  // the mechanism was never established. Every candidate considered was
  // eliminated by reading the code, so the next step is not another theory but
  // the one measurement that separates what is left. This set is that
  // measurement's memory: the ids this session has marked FAILED, so the flusher
  // can recognise one if the selector ever hands it back.
  //
  // Bounded, because it must not become a leak in the thing it is diagnosing.
  private readonly markedFailed = new Set<string>();
  private static readonly MARKED_FAILED_CAP = 200;

  /**
   * The parent hold each held row was last named under (`sayHeldByParent`), by outbox id.
   * Bounded like `markedFailed`: a row removed while held (a wipe) leaves its entry, and past
   * the cap the map starts over (each held row is said once more, never lost).
   */
  private readonly heldByParentSaid = new Map<string, string>();
  private static readonly HELD_SAID_CAP = 500;

  /**
   * Rows this flusher deferred because nothing of their attempt left the device
   * (`spentNothing`) and that wait for the connection. The reconnect releases
   * exactly these, whatever attempts they hold: a fact this process observed, not
   * a string the server could write into `failed_reason`. A restart forgets them;
   * the boot rehydrate and `NOT_SENT_RECHECK_MS` cover that.
   */
  private readonly deferredNotSent = new Set<string>();

  /**
   * How many times each row has waited FOR EACH REASON (`deferWait`): the floor
   * of a growing wait follows its own reason's count, so a wait for the
   * connection does not inflate a later wait for a key. Memory only — a restart
   * rechecks at the first step, which is one local read. Forgotten when the row
   * reaches any end (`forgetWaits`); the cap bounds what a take-back outside
   * the flusher leaves behind.
   */
  private readonly waitsOfRow = new Map<string, Map<string, number>>();
  private static readonly WAITING_ROWS_CAP = 500;

  /**
   * Releases asked for by facts (`releaseOnNextPass`), keyed by their filter so a
   * burst of the same event is ONE release. Taken at the start of the next pass.
   */
  private readonly pendingReleases = new Map<string, WaitingRelease>();
  // The write-connection read happens AT MOST ONCE per session, and this is the
  // latch. It takes the write mutex and issues a BEGIN, while Failure A is by
  // definition a loop — mark, probe, resurrect, mark again — so an unlatched
  // probe would keep paying that cost for an answer it already has. One sample
  // names the mechanism; further samples only add contention to the thing being
  // characterised.
  private wroteFailureADiagnostic = false;
  private paused = false;
  /**
   * Uploads running now, OUTSIDE the pass that started them. An
   * upload is minutes of one request, not milliseconds: inside the pass it would
   * hold every row enqueued after it — a text to someone else — until the last
   * byte went. The pass only claims the row and starts it; the upload settles
   * its own row and kicks when it ends. `stop()` aborts them and waits.
   */
  private readonly uploadsInFlight = new Map<
    string,
    { abort: AbortController; done: Promise<void> }
  >();
  /** How often a drain asks whether work is still going (`drainDue`). */
  private static readonly DRAIN_POLL_MS = 100;
  /** Two at once: enough that a second chat's file is not held behind the first's. */
  private static readonly MAX_UPLOADS_IN_FLIGHT = 2;
  /** Group-log rows running beside the pass; `stop()` waits for them. */
  private readonly groupLogInFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: OutboxFlusherDeps,
    private readonly opts: Required<OutboxFlusherOptions>,
  ) {
    this.sendTurns = new Turns(opts.parallelism);
  }

  static create(deps: OutboxFlusherDeps, opts: OutboxFlusherOptions = {}): OutboxFlusher {
    return new OutboxFlusher(deps, {
      batchSize: opts.batchSize ?? DEFAULTS.BATCH_SIZE,
      parallelism: opts.parallelism ?? DEFAULTS.PARALLELISM,
      kickDebounceMs: opts.kickDebounceMs ?? DEFAULTS.KICK_DEBOUNCE_MS,
      backoffMs: opts.backoffMs ?? DEFAULTS.BACKOFF_MS,
      maxAttempts: opts.maxAttempts ?? DEFAULTS.MAX_ATTEMPTS,
      idleIntervalMs: opts.idleIntervalMs ?? DEFAULTS.IDLE_INTERVAL_MS,
      uploadStopBudgetMs: opts.uploadStopBudgetMs ?? QUIESCE_BUDGET_MS,
    });
  }

  /**
   * This device was removed, displaced, lapsed or its account vanished
   * (`stoppedDeviceQuiesce`): it sends nothing it holds, and a later `start`
   * (the account going live after the stop was found) does not undo that. The
   * sync engine's `markDeviceRemoved` is the same rule.
   */
  markDeviceRemoved(): void {
    this.removed = true;
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (this.removed) {
      logger.info("outbox.start_after_device_stop_refused");
      return;
    }
    this.running = true;

    // On boot, any rows stuck INFLIGHT need to come back to PENDING for retry.
    // Exception-safe: if this write throws (e.g. transient "database is locked"
    // while a dev-reload's previous instance tears down), reset `running` so a
    // bootstrap retry of start() actually re-runs instead of short-circuiting
    // on the guard above and silently skipping the rehydrate.
    //
    // The conversations drawn parked are read first: the revive below is why they
    // no longer are, and the chat list that drew them (it can be up before this
    // runs) is told to draw them again.
    let revived: string[];
    try {
      revived = await this.deps.outbox.conversationsWithParkedCreation();
      await this.deps.outbox.rehydrateInflightOnBoot();
    } catch (err) {
      this.running = false;
      throw err;
    }
    for (const conversationId of revived) {
      this.deps.emitter.emit("conversations_changed", { conversationId });
    }
    await this.pruneSyncedRows();

    // Wake on outbox_changed events (debounced)
    this.offEmitter = this.deps.emitter.on("outbox_changed", () => this.kick());

    // Connection-aware backoff reset. When the WS transitions from any
    // non-connected state to `connected`, every PENDING row with a queued
    // `next_attempt_at` got that schedule for a *transient server error*
    // assumption that no longer holds — we just proved the gateway is
    // reachable. Clearing the schedule (without touching the attempts
    // counter) is the architecturally honest reaction to "offline period
    // ended", and aligns the retry protocol with how users actually
    // experience network failure (one event, not N exponential cycles).
    // This closes the "some messages stay stuck after Wi-Fi returns"
    // pattern seen on phones.
    this.lastRpcState = this.deps.rpc.getConnectionState();
    this.offRpcState = this.deps.rpc.onStateChange(next => {
      const prev = this.lastRpcState;
      this.lastRpcState = next;
      if (next !== "connected" || prev === "connected") return;
      // Fire-and-forget — UPDATE is cheap, errors log via logger inside.
      void this.handleConnectionRestored();
    });

    // Idle ticker as a safety net (catches scheduled retries when no events fire)
    this.idleTimer = setInterval(() => this.kick(), this.opts.idleIntervalMs);

    // Initial flush
    this.kick();
  }

  /**
   * Housekeeping at boot, once the unsettled rows are back where they belong: SYNCED rows older than the retention window go. Boot is the one
   * moment nothing is mid-flight, and a process that lives for weeks prunes at
   * the next one. A failure is said (it is not the send path's to fail) and
   * tried again at the next boot.
   */
  private async pruneSyncedRows(): Promise<void> {
    try {
      const { deleted } = await this.deps.outbox.pruneSynced(
        new Date(Date.now() - SYNCED_RETENTION_MS).toISOString(),
      );
      if (deleted > 0) logger.info("outbox.synced_pruned", { deleted });
    } catch (err) {
      logger.error("outbox.synced_prune_failed", err);
    }
  }

  private async handleConnectionRestored(): Promise<void> {
    if (!this.running) return;
    try {
      const waiting = [...this.deferredNotSent];
      this.deferredNotSent.clear();
      const { updated } = await this.deps.outbox.clearBackoffForCurrentUser();
      const { updated: released } = await this.deps.outbox.clearBackoffForRows(waiting);
      if (updated + released > 0) {
        logger.info("outbox.backoff_cleared_on_reconnect", { updated, released });
      }
    } catch (err) {
      // DB may be torn down between yield points — non-fatal, the idle
      // timer will pick stragglers up.
      if (this.running) {
        logger.warn("outbox.backoff_clear_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.kick();
  }

  /**
   * Stop accepting new work AND drain anything in flight. Awaitable so
   * callers (CompositionRoot.shutdown, useSettingsFlow.performLogout) get
   * a true post-condition: when the promise resolves, no RPC/DB write
   * from this flusher is still pending. Pre-fix this was a fire-and-forget
   * flag flip — the next `db.close()` raced a still-running flushNow and
   * crashed natively (see top of file + LocalDb cache comment).
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.offEmitter) this.offEmitter();
    if (this.offRpcState) this.offRpcState();
    this.kickTimer = null;
    this.idleTimer = null;
    this.offEmitter = null;
    this.offRpcState = null;
    // Drain the scan and every lane, so no RPC or database write of theirs is pending when we
    // return: the `db.close()` in `CompositionRoot.shutdown` raced an in-flight outbox UPDATE
    // and crashed natively on logout. `running = false` above makes each of them bail at its
    // next yield point (a lane waiting for a send turn asks again once it has one), so this
    // awaits a graceful unwind, not the full batch; a lane inside a hung call ends with that
    // call, which the client bounds. Settled, never thrown: a stop() never throws.
    // MUTATION: the scan alone awaited — a lane writes after the database closed.
    while (this.scanInFlight || this.laneWork.size > 0) {
      await Promise.allSettled([this.scanInFlight, ...this.laneWork]);
    }
    // The uploads run beside the pass: abort them at the socket, and wait for
    // each to unwind, so no write of theirs is pending when the db closes. An
    // aborted row stays INFLIGHT and is revived at the next boot.
    //
    // BOUNDED. The abort reaches the request, but not everything an upload does
    // before it: the session's JWT is minted or renewed first
    // (`ensureStorageJwt` / `requestRefresh`), and that call takes no signal. A
    // stop that waited for it could wait as long as it takes, in front of a
    // logout or an erase. So the wait is the budget every teardown shares: an upload still running at it is NAMED
    // (`infra.teardown_outlived`) and left behind. What is left behind cannot
    // do harm: `running` is already false, and the upload checks its signal
    // before the request it was about to make and before its completion
    // transaction (`runQueuedUpload`), so it neither sends nor writes.
    const uploads = [...this.uploadsInFlight.entries()];
    for (const [, upload] of uploads) upload.abort.abort();
    await settleWithin(this.opts.uploadStopBudgetMs, {
      ...Object.fromEntries(
        uploads.map(([id, upload]) => [`attachment upload ${id}`, upload.done]),
      ),
      // The delivery plane's rows, beside the pass too: they stop at their next
      // step and leave their rows as they stand (INFLIGHT is revived at boot).
      deliveries: this.deps.deliveries.stop(),
      ...Object.fromEntries(
        [...this.groupLogInFlight.entries()].map(([id, done]) => [`group log ${id}`, done]),
      ),
    });
  }

  /**
   * Schedule a flush soon. The FIRST kick after an idle period fires
   * immediately (microtask) so we don't add a 50ms head-start to every
   * user-triggered write. Subsequent rapid kicks coalesce via debounce
   * — useful when an apply handler enqueues a batch of rows in one tick.
   *
   * The 50ms head-start matters because on iOS the JS bridge can be
   * suspended within ~50-200ms of `applicationWillResignActive` (user
   * swipes home immediately after sending). A debounced first kick
   * misses that window and the row stays PENDING until next foreground.
   *
   * Safe to call from any context.
   */
  kick(): void {
    if (!this.running) return;
    this.kicks += 1;
    if (this.scanInFlight || this.laneWork.size > 0) {
      this.scanSoon();
      return;
    }
    // Fast path: nothing running, fire on the next microtask so the caller's tx finishes
    // committing first.
    this.scanNext();
  }

  /** A scan on the next microtask, unless one is already queued or running. */
  private scanNext(): void {
    if (!this.running || this.scanQueued) return;
    if (this.scanInFlight) {
      this.scanAgain = true;
      return;
    }
    // A debounced scan armed meanwhile is this one, sooner: one scan, not a second behind it.
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
      this.kickTimer = null;
    }
    this.scanQueued = true;
    queueMicrotask(() => {
      this.scanQueued = false;
      void this.scan();
    });
  }

  /**
   * A scan behind the debounce: what a kick while work runs asks for, coalesced. A lane that
   * ends after such a kick asks the same way, never on a microtask: a lane fed again by every
   * kick its own run makes would run on microtasks alone and starve every timer, the drain's
   * deadline among them.
   */
  private scanSoon(): void {
    if (!this.running || this.scanQueued || this.kickTimer) return;
    if (this.scanInFlight) {
      // Run once more when this scan ends: it may have read before what this is for.
      this.scanAgain = true;
      return;
    }
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.scan();
    }, this.opts.kickDebounceMs);
  }

  /**
   * Drain pending rows and wait for the result. Used by the AppState
   * lifecycle guard to give the outbox a chance to flush before iOS
   * suspends the app.
   *
   * Resolves when either:
   *   1. nothing is left unsettled — no PENDING row AND no INFLIGHT row, OR
   *   2. timeoutMs elapses (returns the leftover count for logging)
   *
   * INFLIGHT counts. It used to wait for PENDING alone, and a row goes INFLIGHT
   * the moment it is claimed, so "drained" came back ~130ms after a send whose
   * ack took 910ms — and the logout that trusted it stopped the flusher with the
   * request still in the air (measured on a Forget's `device.revoke`).
   * Every caller uses this to decide that it is safe to cut the connection.
   *
   * Polls every 100ms. Doesn't block the AppState listener for longer
   * than `timeoutMs` even if writes are slow.
   */
  async flushAndWait(timeoutMs: number): Promise<{ drained: boolean; leftover: number }> {
    if (!this.running) return { drained: true, leftover: 0 };
    this.kick();
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let leftover = await this.deps.outbox.countUnsettled();
    while (this.running && leftover > 0 && Date.now() < deadline) {
      await new Promise<void>(r => setTimeout(r, 100));
      leftover = await this.deps.outbox.countUnsettled();
    }
    return { drained: leftover === 0, leftover };
  }

  /**
   * Send what is due, and wait until nothing is due or being sent — for the
   * moment before iOS suspends the app (OutboxLifecycleGuard).
   *
   * Not `flushAndWait`, which waits for every row to settle: a row backing off
   * for minutes would hold the app's background time to the deadline every
   * time it leaves the screen, and land nothing. This stops once what can land
   * now has — including a row made due DURING the drain (a key hand-over
   * released when its member's link lands), which is why a flush in flight or
   * a kick about to fire counts as work still going.
   *
   * `signal`: the caller lets it go (the app came back to the front, the guard stopped). It ends
   * at once, its wait cut short, and polls and kicks nothing more: no loop outlives its caller.
   */
  async drainDue(timeoutMs: number, signal?: AbortSignal): Promise<DrainDueResult> {
    // Stopped (the stack goes): nothing is sent, and nothing it answers says a row was.
    if (!this.running) return { drained: true, due: 0, waiting: 0, stopped: true };
    if (signal?.aborted) return { drained: false, due: 0, waiting: 0, aborted: true };
    this.kick();
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const stillGoing = async () => {
      // A lane counts until its end: after a row's SYNCED come the message's `markSent`, a
      // hand-over's release and the emits, and iOS would suspend the app in that tail.
      // MUTATION: lanes not counted — drained while a lane is still settling what it sent.
      //
      // So does work running beside the pass (an upload, a group-log row): its row is INFLIGHT,
      // and its end kicks the next scan itself. Counted below as due with nobody sending it, it
      // was kicked again at every poll: a full scan ten times a second for the whole upload, the
      // message waiting on it held by its parent at each, and every statement of the account
      // queued behind them on the write lane (a voice memo's upload outlasted the lock's window).
      // MUTATION: work beside the pass not counted — a scan per poll while an upload runs.
      if (
        this.scanInFlight ||
        this.scanQueued ||
        this.kickTimer !== null ||
        this.laneWork.size > 0 ||
        this.uploadsInFlight.size > 0 ||
        this.groupLogInFlight.size > 0
      ) {
        return 1;
      }
      // This account's own copies of a message SYNCED at its recipient's copies: what the same
      // drain covered while they held their row. Waiting for a door, a backoff or the connection,
      // they are not counted (nothing would land in the window).
      // MUTATION: not counted — leaving the app right after a send suspends it before they go.
      if (await this.deps.deliveries.ownCopiesGoing?.()) return 1;
      // While this build is refused, what is due is held — but a way out the
      // pass is sending (above). Counted, the held rows kept the background
      // task to its deadline on every backgrounding, sending nothing.
      if (this.deps.appRefused()) return 0;
      // Held for the genesis: what is due waits for the roster, not for this drain.
      if (this.deps.outboxHold() === "genesis-only") return 0;
      const due = await this.deps.outbox.countDueOrInflight();
      // Due and nobody sending it: a row that came due DURING the drain — a
      // hand-over whose short backoff ran out — has no flush coming until the
      // idle timer, long after iOS has suspended the app. Started here, or the
      // drain watched it sit for its whole window.
      if (due > 0) this.kick();
      return due;
    };
    let due = await stillGoing();
    while (
      this.running &&
      !this.paused &&
      this.deps.outboxHold() !== "all" &&
      due > 0 &&
      Date.now() < deadline &&
      !signal?.aborted
    ) {
      await pollWait(OutboxFlusher.DRAIN_POLL_MS, signal);
      // MUTATION: the poll asked after the abort — the drain's loop outlives its caller.
      if (signal?.aborted) break;
      due = await stillGoing();
    }
    if (signal?.aborted) return { drained: due === 0, due, waiting: 0, aborted: true };
    return { drained: due === 0, due, waiting: await this.deps.outbox.countUnsettled() };
  }

  /**
   * Told each time a write is queued (`outbox_changed`), beside the kick it
   * gets: the lifecycle guard holds background time for a row queued after the
   * app left the screen (OutboxLifecycleGuard). Returns the unsubscribe.
   */
  onQueued(listener: () => void): () => void {
    return this.deps.emitter.on("outbox_changed", () => listener());
  }

  /**
   * Before a drain in background time for a row queued behind: the socket may
   * have died while the timers that watch it stood still, or be waiting out a
   * reconnect backoff. It is asked to prove itself, and one waiting reconnects
   * now, so the drain does not spend its time on a dead socket.
   */
  checkConnection(): void {
    this.deps.rpc.checkLiveness?.("background_send");
  }

  /** Pause sending (e.g. during JWT refresh). Resume with resume(). */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.kick();
  }

  /** Diagnostics. */
  async getStatus(): Promise<{ pending: number; failed: number; paused: boolean }> {
    return {
      pending: await this.deps.outbox.countByStatus("PENDING"),
      failed: await this.deps.outbox.countByStatus("FAILED"),
      paused: this.paused,
    };
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * One scan (see `scanInFlight`): one at a time; one asked for meanwhile runs once after it,
   * behind the debounce, so a burst of kicks is one more scan.
   */
  private async scan(): Promise<void> {
    if (!this.running || this.paused) return;
    if (this.scanInFlight) {
      this.scanAgain = true;
      return;
    }
    if (this.deps.outboxHold() === "all") return;
    const body = this.runScan();
    this.scanInFlight = body;
    try {
      await body;
    } catch (err) {
      // The DB can disappear under us during logout/vanish: every await is a yield point and
      // the next read after `stop()` meets a closed database. Said only while running.
      if (this.running) logger.error("outbox.scan_failed", err);
    } finally {
      this.scanInFlight = null;
    }
    if (!this.scanAgain || !this.running) return;
    this.scanAgain = false;
    this.scanSoon();
  }

  /**
   * The stuck FAILED row — record a terminal mark and check it took.
   *
   * `rowsAffected` is the first discriminator and was previously discarded: an
   * UPDATE that matched NO row and one that matched and committed are the same
   * `void` to a caller, so "never written" could not be told apart from
   * "written and undone".
   *
   * The second is the connection split, which the ticket's elimination list does
   * not cover and which fits every observation on its own. Marks run through
   * `execute` on the WRITE connection; peekDue runs through `getAll` on the READ
   * connection, a genuinely separate handle (LocalDb opens it with
   * `useNewConnection` + `query_only`). Asking BOTH the same question right after
   * the mark is what tells those apart — and it is the answer nobody has yet.
   */
  /**
   * A refusal for a fact of the edit's own that handed the value back as the
   * server holds it puts it over the row the edit was written
   * to ahead of the server. Awaited AFTER the row is marked refused: the apply
   * lays this device's still-pending edits back over the row
   * (`reapplyPendingUpdates`), and a refused one must not be among them. A
   * failure is said with the real error; the row then keeps the value until
   * the next event of its topic brings the server's.
   */
  private async restoreFromRefusal(row: OutboxRow, details: unknown): Promise<void> {
    let restore: RefusalRestore | null = null;
    try {
      restore = refusalRestoreOf(details);
      if (restore) await this.deps.restoreRefused(restore);
    } catch (e) {
      logger.error("outbox.refusal_restore_failed", e, {
        outbox_id: row.outbox_id,
        op: row.op,
        topic: restore?.topic ?? null,
      });
    }
  }

  private async recordTerminalMark(outboxId: string, op: string, rowsAffected: number) {
    this.forgetWaits(outboxId);
    if (this.markedFailed.size >= OutboxFlusher.MARKED_FAILED_CAP) {
      // Drop the oldest — a Set preserves insertion order.
      const oldest = this.markedFailed.values().next().value;
      if (oldest !== undefined) this.markedFailed.delete(oldest);
    }
    this.markedFailed.add(outboxId);

    if (rowsAffected !== 1) {
      logger.warn("outbox.mark_failed_matched_nothing", {
        outbox_id: outboxId,
        op,
        rows_affected: rowsAffected,
      });
    }

    if (this.wroteFailureADiagnostic) return;

    try {
      // Cheap first, on the connection peekDue selects on. If this says FAILED,
      // the mark is visible where it matters and there is nothing to escalate.
      const read = await this.deps.outbox.readStatusOnReadConnection(outboxId);
      if (read === "FAILED") return;

      // Only now is the expensive half justified.
      this.wroteFailureADiagnostic = true;
      const write = await this.deps.outbox.readStatusOnWriteConnection(outboxId);
      logger.warn("outbox.mark_failed_not_visible", {
        outbox_id: outboxId,
        op,
        rows_affected: rowsAffected,
        // Disagreement between these two IS the finding: same row, same moment,
        // two connections, two answers.
        status_on_write_connection: write,
        status_on_read_connection: read,
      });
    } catch {
      // A diagnostic must never be able to break the path it observes.
      logger.warn("outbox.mark_failed_probe_error", { outbox_id: outboxId, op });
    }
  }

  /**
   * The stuck FAILED row — the selector handed back a row this session already
   * marked FAILED. That is the loop, caught in the act. Ask both connections what
   * the row says NOW: still FAILED on one and PENDING on the other means the
   * reader is the problem; PENDING on both means something re-wrote it, and the
   * op name narrows who.
   */
  private async reportResurrectedRow(row: OutboxRow): Promise<void> {
    // ONCE per id. Failure A is a loop, so this fires on every flush cycle for
    // the same row otherwise, and the write-connection read below takes the
    // write mutex each time — the diagnostic would then be adding the very
    // contention it is here to characterise. Forgetting the id after the first
    // sighting also stops the report itself from repeating; one sighting carries
    // everything needed to name the mechanism.
    this.markedFailed.delete(row.outbox_id);

    // The sighting IS the pathological case, so the reads are warranted — but
    // the write-connection one still obeys the once-per-session latch, for the
    // same reason it exists above. Nulls if a read fails: the sighting is the
    // point, and the statuses are the detail.
    let read: string | null = null;
    let write: string | null = null;
    try {
      read = await this.deps.outbox.readStatusOnReadConnection(row.outbox_id);
      if (!this.wroteFailureADiagnostic) {
        this.wroteFailureADiagnostic = true;
        write = await this.deps.outbox.readStatusOnWriteConnection(row.outbox_id);
      }
    } catch {
      // fall through with whatever was obtained
    }
    logger.error("outbox.failed_row_reselected", undefined, {
      outbox_id: row.outbox_id,
      op: row.op,
      attempts: row.attempts,
      status_from_selector: row.status,
      status_on_write_connection: write,
      status_on_read_connection: read,
      next_attempt_at: row.next_attempt_at ?? null,
    });
  }

  private async runScan(): Promise<void> {
    // Kicks after this point may be for rows this read does not see: a lane it starts asks a
    // scan at its end when one came.
    const kicksAtScan = this.kicks;
    await this.drainReleases();
    // While the namespace refuses this build, only the ways out go, and
    // only on an open socket (the router's refusal): selected, never
    // skipped over — 50 held rows ahead of a removal would keep it out of
    // every batch.
    const refused = this.deps.appRefused();
    if (refused && this.lastRpcState !== "connected") return;
    // A genesis on its way sends its version 1 alone, selected the same way.
    const restricted = refused || this.deps.outboxHold() === "genesis-only";
    // A full batch that started lanes is read again in the same scan, those lanes now left out,
    // until a batch comes back short or starts nothing. The selector orders by conversation,
    // account rows first: 50 due rows of awaited lanes filled the batch, and a conversation's
    // row already due (an unsent message at start, a retry whose backoff ran out, what the iOS
    // drain waits for) was read only at the next kick, the idle timer, or the end of those
    // lanes, which then refilled the next batch. So did 50 rows passed over by every scan.
    for (;;) {
      const running = [...this.runningLanes];
      const batch = refused
        ? await this.deps.outbox.peekDueOfOps([...SENT_ON_ANY_BUILD], this.opts.batchSize, running)
        : restricted
          ? await this.deps.outbox.peekDueOfOps([...GENESIS_SENDS], this.opts.batchSize, running)
          : await this.deps.outbox.peekDue(this.opts.batchSize, running);
      if (batch.length === 0) return;
      if (!this.running) return; // stopped between awaits

      // The stuck FAILED row — did the selector just hand back a row this session
      // already marked FAILED? AFTER the running guard on purpose: the report
      // reads through the write connection, and stop() is followed by db.close()
      // in CompositionRoot.shutdown. A diagnostic must not be the thing racing a
      // teardown.
      if (this.markedFailed.size > 0) {
        for (const row of batch) {
          if (this.markedFailed.has(row.outbox_id)) {
            await this.reportResurrectedRow(row);
          }
        }
      }

      // One lane per conversation; the account's rows by `laneOf`: its deliveries (started,
      // never awaited), each stand-alone op, and the serial rest. A friend QR's hand-over and
      // accept sat 4.5 s behind two record puts, a door revoke and the presence flags when they
      // shared the account's lane.
      const groups = new Map<string, OutboxRow[]>();
      for (const row of batch) {
        const key = laneOf(row);
        const list = groups.get(key) ?? [];
        list.push(row);
        groups.set(key, list);
      }
      let started = 0;
      for (const [key, rows] of groups) {
        if (!this.running) return;
        // MUTATION: not asked — two rows of one conversation are in the air together.
        if (this.runningLanes.has(key)) continue;
        this.startLane(key, rows, kicksAtScan);
        started += 1;
      }
      // MUTATION: no re-read — a due conversation row waits behind a full batch of other lanes.
      if (batch.length < this.opts.batchSize || started === 0) return;
    }
  }

  /**
   * Start one lane: its rows in order, then — once it has left the running set — a scan if it
   * settled anything or a kick came since the scan that fed it (`LaneRun`). That scan is what
   * gives the lane its next due rows, read fresh by the selector with every hold it makes: a
   * creation's hand-overs, released by the creation this lane just sent.
   *
   * The order matters: a lane leaves the running set BEFORE it asks, so the scan it asks for
   * may feed it again; and a scan that was mid-read as it left (its exclusion taken while the
   * lane still ran) runs once more (`scanAgain`).
   * MUTATION: no rescan — the rows a lane released while a scan was reading wait for the idle
   * timer.
   */
  private startLane(key: string, rows: OutboxRow[], kicksAtScan: number): void {
    this.runningLanes.add(key);
    const lane: LaneRun = { progressed: false };
    const work = (async () => {
      try {
        await this.processGroupSerially(rows, lane);
      } catch (err) {
        if (this.running) logger.error("outbox.lane_failed", err, { lane: laneLabel(key) });
      } finally {
        this.runningLanes.delete(key);
      }
      if (!this.running) return;
      // A kick since the scan that fed this lane may be for one of its rows, which every scan
      // since has left out: honoured, as it would have been with the lane idle.
      const kicked = this.kicks !== kicksAtScan;
      if (lane.progressed) {
        try {
          // Settled something, and rows are left: the next scan at once, kicked or not, as a
          // lane's follow-ups (a creation's hand-overs) went in its own run before. Behind the
          // debounce, every hop of a chain of follow-ups paid it under steady kicks.
          // MUTATION: the kick's debounce taken first — each follow-up hop waits 50 ms.
          const more = await this.deps.outbox.countByStatus("PENDING");
          if (more > 0) {
            this.scanNext();
            return;
          }
        } catch {
          // DB torn down between checks — nothing to do.
          return;
        }
      }
      // Nothing settled: only a kick asks, behind the debounce, never on a microtask (a lane
      // fed again by every kick its own run makes would starve the timers).
      if (kicked) this.scanSoon();
    })();
    this.laneWork.add(work);
    void work.finally(() => this.laneWork.delete(work));
  }

  private async processGroupSerially(
    rows: OutboxRow[],
    lane: LaneRun,
  ): Promise<"ended" | "walled"> {
    for (const row of rows) {
      if (!this.running) return "walled";
      if (
        this.deps.appRefused() &&
        !(SENT_ON_ANY_BUILD.has(row.op) && this.lastRpcState === "connected")
      ) {
        // Held, not failed: a conversation's lane stops here, the GLOBAL lane
        // passes over it to a way out behind it.
        if (row.conversation_id) return "walled";
        continue;
      }
      // Resolve parent dependency. A `parent_outbox_id` declares "I am only
      // meaningful if my parent succeeded." The child follows its parent's fate:
      //   SYNCED            → proceed
      //   PENDING/INFLIGHT  → break the group; next tick will retry
      //   FAILED, parked    → the parent only ran out of attempts and boot sends
      //     (terminal = 0)    it again: the child WAITS with it, passed over. Cascading it would kill a write whose
      //                       parent may still land.
      //   FAILED, terminal  → the parent was answered no for good: cascade-fail
      //     (terminal = 1)    this child with its own named outcome and continue
      //                       draining the rest of the group. Without this, a
      //                       permanently-dead parent (e.g. server returned
      //                       VALIDATION_FAILED retryable=false) deadlocks
      //                       the entire conversation FIFO forever.
      //   null              → parent row missing (never existed, or removed by a
      //                       wipe: a SYNCED parent is pruned only when no child
      //                       waits on it, `pruneSynced`) → also cascade-fail;
      //                       retrying a child whose parent vanished cannot resolve.
      if (row.parent_outbox_id) {
        const parent = await this.deps.outbox.findById(row.parent_outbox_id);
        if (!this.running) return "walled";
        if (!parent || (parent.status === "FAILED" && !isParkedRow(parent))) {
          this.heldByParentSaid.delete(row.outbox_id);
        }
        if (!parent) {
          // Dead-parent cascade — a child whose parent vanished can never
          // succeed. Terminal so boot never revives it, and said like
          // every terminal failure: the child's optimistic local
          // state is compensated by the op's own handler — an ownership
          // transfer waiting on a promotion is one.
          await this.markMessageFailed(row, SEND_REFUSED.parentGone);
          await this.takeBackMintedKeyOfClosedHandOver(row);
          await this.releaseFilesOfClosedSend(row);
          const affected = await this.markRefused(row, `PARENT_MISSING: ${row.parent_outbox_id}`);
          this.emitOpFailed(row, "PARENT_MISSING", `parent ${row.parent_outbox_id} is gone`);
          await this.recordTerminalMark(row.outbox_id, row.op, affected);
          lane.progressed = true;
          continue;
        }
        if (parent.status === "FAILED" && !isParkedRow(parent)) {
          await this.markMessageFailed(row, SEND_REFUSED.parentFailed);
          await this.takeBackMintedKeyOfClosedHandOver(row);
          await this.releaseFilesOfClosedSend(row);
          const affected = await this.markRefused(row, `PARENT_FAILED: ${row.parent_outbox_id}`);
          this.emitOpFailed(row, "PARENT_FAILED", `parent ${row.parent_outbox_id} failed`);
          await this.recordTerminalMark(row.outbox_id, row.op, affected);
          lane.progressed = true;
          continue;
        }
        if (parent.status !== "SYNCED") {
          const lane = await this.laneAtUnsettledParent(row, parent);
          this.sayHeldByParent(row, parent, lane);
          if (lane === "pass-over") continue;
          return "walled";
        }
      }
      this.heldByParentSaid.delete(row.outbox_id);

      // Every start path claims, and a claim refused because the parent is not SYNCED now is
      // the wall the parent branch above makes of it: the rows behind
      // it are not sent ahead of it in this pass.
      let step: LaneStep;
      if (isDeliveryOp(row.op)) {
        // Started, not awaited: its copies wait out their jitter and their doors
        // beside the pass, and the scheduler settles the row.
        step = await this.startDelivery(row, lane);
      } else if (row.op === GROUP_LOG_APPEND_OP) {
        // Started, not awaited: a CAS round reads the log; the writer settles the row.
        step = await this.startGroupLog(row, lane);
      } else if (isUploadOp(row.op)) {
        // Started, not awaited: the lane goes on, past the message waiting for
        // it (a child, passed over until the upload has landed: waitsOnUpload).
        step = await this.startUpload(row, lane);
      } else {
        step = await this.processOne(row, lane);
      }
      if (step === "wall") return "walled";
    }
    return "ended";
  }

  /**
   * How the lane treats a row whose parent is not SYNCED (and not refused for good, nor
   * gone: those cascade). One judgement for the selector's branch and for a claim the
   * parent clause refused, so the two can never disagree.
   */
  private async laneAtUnsettledParent(
    row: OutboxRow,
    parent: OutboxRow,
  ): Promise<"pass-over" | "wall"> {
    // A parent that ran out of attempts is parked, not dead: boot revives
    // it (`rehydrateInflightOnBoot`, terminal = 0), and a child it
    // outlives must still be there — an attachment's registration died
    // with a message that only waited for the network. The
    // child waits for it. It is passed over rather than made a wall: the
    // parent itself is passed over by every pass until boot, and rows
    // behind the child do not depend on a parent nothing will send before
    // then.
    if (isParkedRow(parent)) return "pass-over";
    // The account's deliveries with no conversation, and each stand-alone account op
    // (`STANDALONE_ACCOUNT_OPS`): nothing in their lane depends on
    // a row ahead of it but through its order key (the selector) and its parent link (this
    // check and the claim, `claimForStart`), so a child whose parent is unsettled is passed
    // over, never a wall. As a wall, one profile grant behind an accept stuck on its hand-over
    // held every later hand-over, accept and grant of the account, to every peer, for the
    // month a door wait lasts — against this lane's own reason to exist.
    // MUTATION: a wall — a stuck parent holds every peer's deliveries behind its child.
    if (orderedByKeysAndParentsAlone(row)) return "pass-over";
    // A parent that is itself waiting on a PARKED ancestor — a reaction's
    // add behind its remove behind a message that ran out of attempts — is
    // parked with it: nothing sends it before boot, and as a wall it would
    // hold the conversation's later messages until then.
    if (await this.hasParkedAncestor(parent)) return "pass-over";
    // A message waiting for its files to upload is passed over,
    // and with it whatever is chained to it (its reactions, an edit, a pin,
    // its upload-meta): the conversation's later messages go now (owner,
    // Texts sat behind a 390 MB upload for minutes). They
    // land before it, and it takes its place when its files are stored.
    // Everything that names it carries its parent link, so nothing reaches
    // the server ahead of the message it is about.
    if (await this.waitsOnUpload(row)) return "pass-over";
    // A chain link waiting on its membership op is passed over, not a
    // wall: a member's add retrying for minutes must not hold every
    // message of the group behind it — those are bound to the head the
    // server holds now, not to the link still waiting. A key hand-over
    // likewise: it decides what to seal when it is sent, and
    // nothing in this lane depends on it — a member's add, or the message
    // that minted the key, retrying must not hold the conversation's later
    // ops behind it. (A later group message that nothing has sealed yet
    // IS held while a minted key's job is unsettled, but by the selector,
    // not by a wall here: `AWAITS_MINTED_KEY`.) Every other child
    // stops the lane, which keeps a group's ops behind its creation.
    // A file's release likewise: nothing in the account's lane depends
    // on it, and a release waiting for its delete must not hold every later write there.
    if (
      row.op === "group-state.publish" ||
      row.op === ARCHIVE_HANDOVER_OP ||
      row.op === ATTACHMENT_RELEASE_OP
    ) {
      return "pass-over";
    }
    return "wall";
  }

  /**
   * Name a row a parent holds: `outbox.row_held {outbox_id, op, by: "parent",
   * holder_op, holder_status, lane}`, once per row per state of the hold (the parent, its
   * status, the lane's judgement), never every pass. Forgotten when the row goes on.
   * MUTATION: not said — a lane walled by a child of a stuck parent leaves no line.
   */
  private sayHeldByParent(row: OutboxRow, parent: OutboxRow, lane: "pass-over" | "wall"): void {
    const holderStatus = isParkedRow(parent) ? "PARKED" : parent.status;
    const state = `${parent.outbox_id}:${holderStatus}:${lane}`;
    if (this.heldByParentSaid.get(row.outbox_id) === state) return;
    if (this.heldByParentSaid.size >= OutboxFlusher.HELD_SAID_CAP) this.heldByParentSaid.clear();
    this.heldByParentSaid.set(row.outbox_id, state);
    logger.info("outbox.row_held", {
      outbox_id: row.outbox_id,
      op: row.op,
      by: "parent",
      holder_op: parent.op,
      holder_status: holderStatus,
      lane,
    });
  }

  /**
   * Claim a `dm.*` row and hand it to the DepositScheduler. The
   * scheduler settles it — SYNCED, refused, parked — or hands it back PENDING
   * (waiting for a door, or for its next attempt), and kicks when it does.
   */
  private async startDelivery(selected: OutboxRow, lane: LaneRun): Promise<LaneStep> {
    const claim = await this.claimForStart(selected);
    if (!("row" in claim)) return claim.lane;
    const { row } = claim;
    lane.progressed = true;
    this.deferredNotSent.delete(row.outbox_id);
    // The row as claimed, never the batch's copy: a planner seals from its payload.
    void this.deps.deliveries.run(row);
    return "next";
  }

  /**
   * Claim a selected row and read it back: the row as it stands now, or
   * what the lane does with a row that is not ours to start. Settled since the
   * select, held by another start, or gone: said as `outbox.claim_lost`
   * with its reason, and the lane goes on. Its parent not SYNCED now: said as
   * `outbox.claim_parent_unsettled`, and judged as the selector judges a parent it
   * reads unsettled — a wall, unless the row is one the lane passes over. Every start path goes
   * through this and hands on what it returns.
   */
  private async claimForStart(
    selected: OutboxRow,
  ): Promise<{ row: OutboxRow } | { lane: LaneStep }> {
    const claim = await this.deps.outbox.claimForStart(selected.outbox_id);
    switch (claim.kind) {
      case "claimed":
        return { row: claim.row };
      case "parent-unsettled": {
        const lane = await this.laneAtRefusedClaim(selected);
        logger.info("outbox.claim_parent_unsettled", {
          outbox_id: selected.outbox_id,
          op: selected.op,
          parent_outbox_id: selected.parent_outbox_id,
          parent_status: claim.parent_status,
          lane,
        });
        return { lane };
      }
      case "settled":
      case "not-pending":
        logger.info("outbox.claim_lost", {
          outbox_id: selected.outbox_id,
          op: selected.op,
          reason: claim.kind,
          status: claim.status,
        });
        return { lane: "next" };
      case "gone":
        logger.info("outbox.claim_lost", {
          outbox_id: selected.outbox_id,
          op: selected.op,
          reason: claim.kind,
        });
        return { lane: "next" };
    }
  }

  /**
   * The lane at a claim its parent clause refused: the parent read again and judged by the
   * same rule as the selector's branch. A parent that is gone, refused for good, or SYNCED
   * again since the claim is a wall for this pass: the next pass judges the row from fresh
   * state (a cascade, or the claim), and nothing behind it goes first.
   */
  private async laneAtRefusedClaim(selected: OutboxRow): Promise<LaneStep> {
    // A lane ordered by keys and parents alone: a claim its parent
    // refused holds nothing behind it, whatever the parent turned into since.
    if (orderedByKeysAndParentsAlone(selected)) return "next";
    if (!selected.parent_outbox_id) return "wall";
    const parent = await this.deps.outbox.findById(selected.parent_outbox_id);
    if (!parent || parent.status === "SYNCED") return "wall";
    if (parent.status === "FAILED" && !isParkedRow(parent)) return "wall";
    return (await this.laneAtUnsettledParent(selected, parent)) === "pass-over" ? "next" : "wall";
  }

  /** Claim a `grp.log-append` row and run the group log's write loop on it. */
  private async startGroupLog(selected: OutboxRow, lane: LaneRun): Promise<LaneStep> {
    const runner = this.deps.groupLog;
    if (!runner) {
      logger.error("outbox.group_log_unwired", undefined, { outbox_id: selected.outbox_id });
      return "next";
    }
    if (this.groupLogInFlight.has(selected.outbox_id)) return "next";
    const claim = await this.claimForStart(selected);
    if (!("row" in claim)) return claim.lane;
    const { row } = claim;
    lane.progressed = true;
    this.deferredNotSent.delete(row.outbox_id);
    const done = runner
      .run(row)
      .then(
        () => undefined,
        err => {
          // A defect, not a refusal (the writer settles every refusal by name): said, and the
          // row stays INFLIGHT for the boot to revive.
          logger.error("outbox.group_log_failed", err, { outbox_id: row.outbox_id });
        },
      )
      .finally(() => {
        this.groupLogInFlight.delete(row.outbox_id);
        this.kick();
      });
    this.groupLogInFlight.set(row.outbox_id, done);
    return "next";
  }

  /**
   * Claim an `attachment.upload` row and run it beside the pass. A
   * row over the concurrency bound is left PENDING, and the end of a running
   * upload kicks the next pass.
   */
  private async startUpload(selected: OutboxRow, lane: LaneRun): Promise<LaneStep> {
    if (this.uploadsInFlight.size >= OutboxFlusher.MAX_UPLOADS_IN_FLIGHT) return "next";
    const claim = await this.claimForStart(selected);
    if (!("row" in claim)) return claim.lane;
    const { row } = claim;
    lane.progressed = true;
    this.deferredNotSent.delete(row.outbox_id);
    const abort = new AbortController();
    const done = this.runUpload(row, abort.signal).finally(() => {
      this.uploadsInFlight.delete(row.outbox_id);
      this.kick();
    });
    this.uploadsInFlight.set(row.outbox_id, { abort, done });
    return "next";
  }

  /** One upload, start to settle. Never rejects: every outcome is recorded on the row. */
  private async runUpload(row: OutboxRow, signal: AbortSignal): Promise<void> {
    try {
      const run =
        row.op === AVATAR_UPLOAD_OP ? this.deps.runAvatarUpload : this.deps.runQueuedUpload;
      const outcome = await run({
        row,
        signal,
        connected: () => this.lastRpcState === "connected",
      });
      logger.debug("outbox.synced", { outbox_id: row.outbox_id, op: row.op, outcome });
    } catch (err) {
      // Stopped while uploading (logout, vanish, a suspended app): the row stays
      // INFLIGHT and the next boot sends it again.
      if (!this.running) {
        logger.info("outbox.stopped_inflight", { op: row.op, outbox_id: row.outbox_id });
        return;
      }
      try {
        await this.settleUploadFailure(row, err);
      } catch (settleErr) {
        if (this.running) {
          logger.error("outbox.upload_settle_failed", settleErr, { outbox_id: row.outbox_id });
        }
      }
    }
  }

  /**
   * What an upload that did not land becomes. Offline it spends nothing (the
   * never-sent rule) and is released by the reconnect; a final answer
   * (`refusalOfUpload`) fails the message with its own reason and the row for
   * good; anything else is retried with backoff like any write.
   */
  private async settleUploadFailure(row: OutboxRow, err: unknown): Promise<void> {
    // The same rule as every other wait (`waitOf`): offline it spends nothing and the
    // reconnect releases it; another account's session is waited out.
    const wait = waitOf(err, { op: row.op, sentCalls: 0 });
    if (wait) {
      this.logWait(row, wait);
      await this.deferWait(row, wait);
      return;
    }
    const detail = err instanceof Error ? err.message : String(err);
    const refusal = refusalOfUpload(err);
    if (refusal) {
      await (row.op === AVATAR_UPLOAD_OP
        ? this.deps.failAvatarUpload({ row, reason: refusal })
        : this.deps.failQueuedUpload({ row, reason: refusal }));
      const affected = await this.deps.outbox.markFailed(
        row.outbox_id,
        `UPLOAD_REFUSED: ${refusal}`,
      );
      logger.warn("outbox.upload_refused", { outbox_id: row.outbox_id, reason: refusal, detail });
      this.emitOpFailed(row, "UPLOAD_REFUSED", detail, refusal);
      await this.recordTerminalMark(row.outbox_id, row.op, affected);
      return;
    }
    logger.warn("outbox.upload_failed", {
      outbox_id: row.outbox_id,
      attempts: row.attempts,
      detail,
    });
    await this.handleFailure(row, err, 0);
  }

  /**
   * Whether anything above `row` in its parent chain is parked: FAILED without
   * being terminal, so only the next boot sends it. The chain is read
   * upward and bounded; a row that is gone, settled, or refused for good ends
   * the walk — the first two are not parked, and the last fails its own
   * children when the flusher reaches it.
   */
  private async hasParkedAncestor(row: OutboxRow): Promise<boolean> {
    let next = row.parent_outbox_id;
    for (let depth = 0; next && depth < OutboxFlusher.MAX_PARENT_DEPTH; depth++) {
      const ancestor = await this.deps.outbox.findById(next);
      if (!ancestor || ancestor.status === "SYNCED") return false;
      if (ancestor.status === "FAILED") return isParkedRow(ancestor);
      next = ancestor.parent_outbox_id;
    }
    return false;
  }

  /** Whether an ancestor of this row is an upload that has not landed yet. */
  private async waitsOnUpload(row: OutboxRow): Promise<boolean> {
    let next = row.parent_outbox_id;
    for (let depth = 0; next && depth < OutboxFlusher.MAX_PARENT_DEPTH; depth++) {
      const ancestor = await this.deps.outbox.findById(next);
      if (!ancestor || ancestor.status === "SYNCED") return false;
      if (isUploadOp(ancestor.op)) return true;
      next = ancestor.parent_outbox_id;
    }
    return false;
  }

  /** No parent chain in this codebase is longer than three; the bound only ends a cycle. */
  private static readonly MAX_PARENT_DEPTH = 16;

  private async processOne(selected: OutboxRow, lane: LaneRun): Promise<LaneStep> {
    // One of the send turns (`sendTurns`) around claim, send and settle.
    return this.sendTurns.run(async () => {
      // Stopped while this lane waited for its turn: nothing is claimed after `stop()`, whose
      // database is about to close (the logout crash).
      // MUTATION: not asked again — a row is claimed and sent while the database closes.
      if (!this.running) return "wall";
      // The claim decides whether this row is ours to send. It matches only out
      // of PENDING with its parent SYNCED, so a row that was settled between the
      // select and here is skipped rather than sent again — the guarantee that
      // was missing, and the one that holds no matter what any reader believed —
      // and what is sent is the row as claimed, not as selected.
      const claim = await this.claimForStart(selected);
      if (!("row" in claim)) return claim.lane;
      lane.progressed = true;
      await this.sendClaimed(claim.row);
      return "next";
    });
  }

  /** Send a row this lane claimed, and settle what it answered. */
  private async sendClaimed(row: OutboxRow): Promise<void> {
    // Tried now: whatever it waits for next is decided by this attempt.
    this.deferredNotSent.delete(row.outbox_id);
    this.attemptStartedAt.set(row.outbox_id, this.factSeq);
    const sentBefore = this.deps.sentCallCount();

    // What was sent — the row as the flusher completed it (a departure signed
    // now), so a refusal is judged against the payload the server saw.
    let sending = row;
    try {
      const completed =
        row.op === QUEUED_SEND_OP || row.op === QUEUED_EDIT_OP
          ? await this.completeQueuedSend(row)
          : row.op === REPORT_CREATE_OP
            ? await this.completeReport(row)
            : row.op === ARCHIVE_HANDOVER_OP
              ? await this.completeHandOver(row)
              : row.op === SESSION_CONFIRM_OP
                ? isProfileMailKind((JSON.parse(row.payload) as { kind?: unknown }).kind)
                  ? await this.completeProfileMail(row)
                  : await this.completeSessionConfirm(row)
                : SIGNED_ADMISSION_OPS.has(row.op) || SIGNED_ROLE_OPS.has(row.op)
                  ? await this.completeAdmission(row)
                  : await this.completeDeparture(row);
      // A hand-over that turned out to owe nothing: removed, not sent.
      if (completed === null) return;
      const { wire: payload, stored } = completed;
      if (stored) sending = { ...row, payload: JSON.stringify(stored) };
      // Mirror the outbox row's stable idempotency key into the request
      // body as `nonce`. Many serverless functions (user-profile-update,
      // user-settings-update, join-request-*,
      // conversation-update, room-update, participant-*, message-request-
      // accept) consume their idempotency token from `req.Nonce` in the
      // body, not from the HTTP `Idempotency-Key` header. Without this
      // every replay of the same op for the same user shared an empty
      // nonce, so the server hit its idempotency cache on the second call
      // onward and returned `{ok:true, deduped:true}` without applying the
      // UPDATE. The two idempotency layers (HTTP header for transport
      // dedup, body nonce for application dedup) coexist by design —
      // we just have to populate both.
      if (!("nonce" in payload)) {
        payload.nonce = row.idempotency_key;
      }
      if (DEVICE_SCOPED_OPS.has(row.op)) {
        payload.sender_device_id = await this.deps.selfDeviceId();
      }
      logger.debug("outbox.invoke", {
        outbox_id: row.outbox_id,
        op: row.op,
        attempts: row.attempts,
      });
      const ack =
        row.op === PROFILE_PUBLISH_OP
          ? await this.deps.publishProfile(row)
          : row.op === KEYRING_PUBLISH_OP
            ? await this.deps.publishKeyring(row)
            : row.op === GROUP_CARD_PUBLISH_OP
              ? await this.deps.publishGroupCard(row)
              : row.op === ARCHIVE_KEY_LINK_OP
                ? await this.deps.linkArchiveKeys(row)
                : ACCOUNT_RECORD_OPS.has(row.op)
                  ? await this.deps.accountRecords.send(row)
                  : await this.deps.rpc.invoke(row.op, payload, {
                      idempotencyKey: row.idempotency_key,
                    });
      // RPC succeeded — the canonical write landed on the server (server-
      // side idempotency keyed on `nonce` makes this safe regardless of
      // local state). markSynced is mandatory even if the flusher has been
      // stopped during the round-trip: skipping it leaves the row PENDING
      // or INFLIGHT locally while the server thinks it's done, and the
      // very next `clearAllCaches` / wipe deletes the row outright — the
      // user's action is silently lost (e.g. message-request.accept landed
      // on the server but the local UI never updated, the row got purged
      // on logout, and the request looks like it vanished).
      //
      // Why the previous "bail if !running" was wrong: stop() now awaits
      // every lane, so this processRow runs to completion BEFORE
      // clearAllCaches fires. The DB is alive, markSynced is a safe
      // `UPDATE … WHERE outbox_id=?` (no-op if the row was already
      // wiped — never crashes). Wrapped in try/catch for the pathological
      // case where the LocalDb instance is torn down underneath us (race
      // with wipeAllUserData); the local-only bookkeeping miss is less
      // bad than a thrown promise that escapes the flush body.
      try {
        if (isBlockOp(row.op)) {
          // A block op is never SYNCED while its pair still reads as this
          // device's pending intent: both land in one transaction. A group
          // block's leave ends the member's exceptions only when the
          // server says THIS change left — a stale leave left them in.
          const op = row.op;
          const membership = groupBlockMembership(ack);
          const settled = await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            const outcome = await settleBlockAck(op, payload, ack, this.deps.blockRepo, tx);
            if (op === "block.group" && membership === "left") {
              await endExceptionsAfterConfirmedOp(tx, op, payload, row.user_id ?? null);
            }
            return outcome;
          }, OUTBOX_TX);
          if (settled === "unreadable") {
            logger.error("outbox.block_ack_unreadable", new Error(`unreadable ${op} ack`), {
              outbox_id: row.outbox_id,
            });
          }
          // "The server did not say" is not "not a member": said, so it is never
          // read as one. The participants reconcile settles the membership.
          if (op === "block.group" && settled === "settled" && membership === null) {
            logger.warn("outbox.group_block_membership_unsaid", { outbox_id: row.outbox_id });
          }
          // The group is blocked but the member is still in it: the row had moved
          // since this device saw it, so the leave was stale. This device left
          // locally when it blocked; it must not keep showing that.
          if (
            op === "block.group" &&
            membership === "still_in" &&
            (ack as { state?: unknown } | null)?.state === "active" &&
            row.conversation_id
          ) {
            this.deps.emitter.emit(GROUP_BLOCK_KEPT_MEMBERSHIP, {
              conversationId: row.conversation_id,
            });
          }
        } else if (row.op === GROUP_BAN_OP) {
          // The answer says where the ban stands on the admins' topic (`admin_seq`, not the
          // answer's `server_seq`, which is the conversation's axis): it lands on the row this
          // device wrote ahead of the server, with SYNCED. An answer with no seq stamps nothing
          // (the event does).
          const seq = (ack as { admin_seq?: unknown } | null | undefined)?.admin_seq;
          const banned = payload.user_id;
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            if (typeof seq === "number" && typeof banned === "string" && row.conversation_id) {
              await this.deps.groupBanRepo.stampOwn(
                { conversationId: row.conversation_id, userId: banned, seq },
                tx,
              );
            }
          }, OUTBOX_TX);
        } else if (row.op === "prekeys.publish") {
          // The server's own moment of acceptance starts the grace of the pair
          // this one replaced: recorded with SYNCED, or not at all.
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await this.deps.settlePrekeysPublished({ row, payload, ack }, tx);
          }, OUTBOX_TX);
        } else if (row.op === "join-request.create") {
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await this.deps.recordJoinRequestAdmins({ row, ack }, tx);
          }, OUTBOX_TX);
        } else if (row.op === "user-settings.rotate-stealth-code") {
          // The device drew the code and the server accepted its tag: the code is the server's at the ack's seq, and only
          // now do the owner's other devices hear it (`profile.keys`, with that seq),
          // never a code the server refused. The reply carries no code.
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await this.deps.settlePairCodeWrite({ row, payload, ack }, tx);
            tx.emit("profile_pair_code_changed");
          }, OUTBOX_TX);
        } else if (row.op === "user-settings.update" && writesPairCode(payload)) {
          // The update that clears the pair code (Invite Only off): none is the server's
          // at the ack's seq. The siblings hear it on the settings topic.
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await this.deps.settlePairCodeWrite({ row, payload, ack }, tx);
          }, OUTBOX_TX);
        } else if (row.op === REPORT_CREATE_OP) {
          // The report is the server's now: the row keeps its id and
          // nothing else, and the sealed file goes.
          const job = reportJobOf(sending.payload);
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await this.deps.outbox.updatePayload(row.outbox_id, settledReportPayload(job), tx);
          }, OUTBOX_TX);
          if (row.user_id) {
            await this.deps.discardReportFile(row.user_id, reportFileIdOf(job.report_id));
          }
        } else if (row.op === "room.delete") {
          // The server deleted the room: nothing on this device may put it
          // back now — not a refusal, not an erase that cancels outbox rows. In the transaction that marks SYNCED.
          const roomId = (payload as { room_id?: unknown } | null)?.room_id;
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            if (typeof roomId === "string" && roomId)
              await this.deps.roomRepo.confirmDeleted(roomId, tx);
          }, OUTBOX_TX);
        } else if (row.op === PUBLIC_DELETE_OP || row.op === PUBLIC_DELETE_BULK_OP) {
          // A public group's own delete: the server's answer names what it deleted. Those
          // messages are erased NOW, in the transaction that marks the row SYNCED —
          // their bodies used to stay until the server's `message.deleted` came back by sync —
          // and what it kept is put back (`restoreLocal`). The later event finds the rows
          // erased and only moves their version.
          const settled = settlePublicDeleteAck(row.op, payload, ack);
          if (settled.unreadable) {
            logger.warn("outbox.delete_bulk_ack_unreadable", {
              op: row.op,
              requested: settled.requested,
              hasDeleted: settled.hasDeleted,
              hasAlreadyDeleted: settled.hasAlreadyDeleted,
            });
          }
          if (settled.rejected.length > 0) {
            logger.warn("outbox.delete_bulk_partial", {
              op: row.op,
              requested: settled.requested,
              confirmed: settled.confirmedByThis,
              alreadyGone: settled.alreadyGone,
              restored: settled.rejected.length,
            });
          }
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            if (settled.rejected.length > 0) {
              await this.deps.messageRepo.restoreLocal(settled.rejected, tx);
            }
            if (settled.confirmed.length > 0) {
              await this.deps.messageRepo.eraseConfirmedDeletes(settled.confirmed, tx);
            }
          }, OUTBOX_TX);
        } else if (row.op === NFT_RECONCILE_OP) {
          // The server answered this device's reconcile: the boot's 12
          // hours run from this answer, stamped with SYNCED, never from the ask.
          const userId = row.user_id;
          if (!userId) throw new Error(`nft.reconcile ack: row ${row.outbox_id} names no account`);
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await stampNftReconcileAcked(tx, userId, Date.now());
          }, OUTBOX_TX);
        } else if (endsMembership(row.op)) {
          // A confirmed leave ends the exceptions that waited on it, in
          // the same transaction as SYNCED: if the cleanup fails, the row is not
          // marked either and the op is sent again, so nothing is left behind.
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.outbox.markSynced(row.outbox_id, tx);
            await endExceptionsAfterConfirmedOp(tx, row.op, payload, row.user_id ?? null);
          }, OUTBOX_TX);
        } else {
          await this.deps.outbox.markSynced(row.outbox_id, undefined, OUTBOX_TX);
        }
        logger.debug("outbox.synced", { outbox_id: row.outbox_id, op: row.op });
        // The server took this account's vanish: the account has ENDED here,
        // in the moment its row is SYNCED — the row went only after its notices settled or their
        // deadline gave them up. Every request of the account fails from now on as
        // `AccountEndedError`, and the stack stops (the composition root's listener) before the
        // vanish flow's confirm wait, which reads the row from the database, starts the erase.
        // MUTATION: not latched — sync, keyring and prekey calls run on for a second or two and
        // each logs "no account exists for this wallet" as an ERROR.
        if (row.op === ACCOUNT_VANISH_OP && row.user_id) {
          markAccountEnded(row.user_id, "vanished");
        }
        this.forgetWaits(row.outbox_id);
        this.freeInterruptions.delete(row.outbox_id);
        // The server now holds the shared conversation this account's profile mail
        // was waiting for: its keys are served to us from here.
        if (SHARED_CONVERSATION_OPS.has(row.op)) await this.releaseNoSharedConversationWaits();
        // A deny or a recovery cancel is said done only once it lands: the screens that wait for it read the row again on this.
        if (ADMISSION_ANSWER_OPS.has(row.op)) {
          this.deps.emitter.emit(ADMISSION_ANSWER_SETTLED, { op: row.op });
        }
        if (ROSTER_WRITING_OPS.has(row.op)) {
          // A ROSTER CHANGE THAT REACHED NOBODY IS A FAILURE THAT REPORTS
          // SUCCESS.
          //
          // The server announces to this account's own topic as well as to
          // every conversation it shares with a contact. The first always
          // works, so the publisher's own devices update and the write acks ok
          // — while every contact keeps a verification badge describing a
          // device set that has moved. The badge's whole purpose is that such a
          // change is visible, and there is no error anywhere to notice.
          //
          // The publisher is the only party that can see the gap, so the ack
          // carries the count and it is checked here. Zero contacts is normal
          // for a new account and says so at info; zero contacts reported for
          // an account that HAS conversations is the shape of a broken
          // fan-out, and it took a long hunt to find precisely because nothing
          // was watching this number.
          const reached = (ack as { announced_topics?: number } | null)?.announced_topics;
          if (typeof reached === "number") {
            logger.info("roster.announced", { op: row.op, contacts: reached });
          }
        }
        if (ROSTER_WRITING_OPS.has(row.op)) {
          // Our own chain moved because of this device. Re-read it: that is
          // what records the new head (and, for a genesis, what makes this
          // device a member of its own account).
          this.deps.emitter.emit("own_roster_written", { op: row.op });
        }
        if (
          (row.op === "group-state.publish" ||
            (SIGNED_ADMISSION_OPS.has(row.op) && payload.group_state_link)) &&
          row.conversation_id
        ) {
          // A membership link just landed — on its own, or inside the admission
          // it records: a key hand-over that found its member not in the chain
          // yet is due now, in this flush, rather than at its backoff — which on
          // a phone put down after an admission is the next time it is opened.
          if (row.op !== "group-state.publish") {
            await this.recordOwnAdmissionLink(
              row,
              row.conversation_id,
              payload.group_state_link,
              ack,
            );
          }
          this.linkLandedAt.set(row.conversation_id, ++this.factSeq);
          const { updated } = await this.deps.outbox.releaseWaiting({
            reason: HANDOVER_RELEASED_BY.linkLanded,
            op: ARCHIVE_HANDOVER_OP,
            payloadPath: HANDOVER_GROUP_PATH,
            value: row.conversation_id,
          });
          if (updated > 0) this.kick();
        }
        if (row.op === ARCHIVE_HANDOVER_OP) {
          // An admission's hand-over landed: the line from the tap.
          this.admissionTiming.handOverAcked({
            outboxId: row.outbox_id,
            conversationId: row.conversation_id,
          });
        }
        if (row.op === "storage.clear-attachments") {
          // The server has now MARKED the caller's attachments and owes the
          // job that releases them (it runs in the background, a few files a
          // minute). The network-storage card reads SERVER-authoritative usage
          // (storage.usage), so it must refresh here: `releasing_bytes` is what
          // turns "queued on this phone" into "being released on the server",
          // and the card stays on "freeing up space" across the two. Each file
          // released after this arrives as `attachment.freed`, which announces
          // `storage_changed` itself (applyAttachmentFreed).
          this.deps.emitter.emit("storage_changed");
        }
        if (row.op === "message.create") {
          // Settle the bubble from the ACK, not from the echo.
          //
          // Nothing here used to consume this ack, so the only thing that ever
          // turned a message from PENDING to SENT was `upsertFromSync` — the
          // server's own message.new event coming back around. The clock
          // therefore stayed on the bubble for the ack (~250ms) PLUS a wake-up,
          // PLUS a whole sync.deltas round trip, to learn something this device
          // was already holding. Measured on devnet with sync.deltas at p50
          // 116ms but p95 3163ms and two calls at 7298ms, that is a bubble
          // sitting under a clock for seconds after the message had landed.
          //
          // The ack carries server_seq, created_seq and server_timestamp, which
          // is exactly and only what markSent needs; it emits with { messageId } so the
          // chat patches that one row rather than re-reading the window.
          //
          // The echo REMAINS the safety net — if the ack never arrives, sync
          // settles the row exactly as before. When it arrives after this, it is
          // a no-op: upsertFromSync only promotes a row whose status is still
          // PENDING or FAILED, and its seq guard already handles ordering.
          const seq = (ack as { server_seq?: unknown } | null | undefined)?.server_seq;
          const created = (ack as { created_seq?: unknown } | null | undefined)?.created_seq;
          const ts = (ack as { server_timestamp?: unknown } | null | undefined)?.server_timestamp;
          const messageId = typeof payload.message_id === "string" ? payload.message_id : "";
          if (messageId && typeof seq === "number" && typeof ts === "number") {
            // Where the message now stands in its conversation (migration
            // 0067): what the other side's read cursor will be compared with,
            // and what "Seen by" compares their cursor against.
            const createdSeq = typeof created === "number" ? created : null;
            await this.deps.db.runInTransaction(tx =>
              this.deps.messageRepo.markSent(messageId, seq, createdSeq, ts, tx),
            );
          }
        }
        if (row.op === QUEUED_EDIT_OP) {
          // The edit's place in the server's order lands on the row:
          // without it the row keeps the create's seq, and an echo of an EARLIER
          // edit looks newer than the copy this device already holds.
          const seq = (ack as { server_seq?: unknown } | null | undefined)?.server_seq;
          const messageId = typeof payload.message_id === "string" ? payload.message_id : "";
          // The edit's version: its `edit_nonce` is the id it was
          // sealed and stored under.
          const versionId = typeof payload.edit_nonce === "string" ? payload.edit_nonce : "";
          const editedAt = typeof payload.edited_at === "string" ? payload.edited_at : "";
          if (messageId && versionId && editedAt && typeof seq === "number") {
            // The copy of the version this device sealed for itself, kept in the
            // stored row and never sent: what the row holds as the
            // server's if a newer edit is already showing.
            const ownCopy = ownCopyOfSealedEdit(
              JSON.parse(sending.payload) as Record<string, unknown>,
            );
            await this.deps.db.runInTransaction(tx =>
              this.deps.messageRepo.markEditSynced(
                messageId,
                versionId,
                seq,
                ownCopy,
                editedAt,
                tx,
              ),
            );
          } else {
            logger.warn("outbox.edit_ack_unreadable", { outbox_id: row.outbox_id });
          }
        }
        // conversation.update writes nothing back on its ack: the
        // row's server_seq is the version this device APPLIED, and only the
        // edit's own echo moves it. Raised to the ack's seq it hid every other
        // admin's change committed below it and not yet applied here — that
        // event, and the echo carrying it in its full row, both lost the
        // row's compare, for good. A newer own edit still pending survives an
        // older echo by its own means (ConversationRepository.upsertFromSync).
      } catch (markErr) {
        // Torn down under us (stop() ran: logout, vanish) is expected and said
        // at info. While running, the post-ack write itself failed — a real
        // error, said as one: the settle and SYNCED share a transaction where
        // they must (a block op), so that row stays INFLIGHT and is sent again
        // on the next boot (rehydrateInflightOnBoot).
        if (!this.running) {
          logger.info("outbox.synced_post_close", {
            outbox_id: row.outbox_id,
            op: row.op,
            err: markErr instanceof Error ? markErr.message : String(markErr),
          });
        } else {
          logger.error("outbox.post_ack_write_failed", markErr, {
            outbox_id: row.outbox_id,
            op: row.op,
          });
        }
      }
    } catch (err) {
      const sentCalls = this.deps.sentCallCount() - sentBefore;
      // If the flusher was stopped while the RPC was in flight (logout /
      // vanish racing the network round-trip, or app suspended by iOS), don't
      // try to update the outbox row — the DB it lives in has already been
      // torn down. This is an EXPECTED outcome during graceful shutdown, not
      // an error: log via `logger.info` so it goes to the structured ring
      // buffer + console.info (not the RN LogBox red/yellow on-screen warning
      // that scared the user on background→foreground app re-launch).
      if (!this.running) {
        logger.info("outbox.stopped_inflight", { op: row.op, outbox_id: row.outbox_id });
        return;
      }
      // TIER_GATE is an EXPECTED, non-retryable business rejection (e.g. the
      // storage quota) — the user already sees it surfaced at the call site.
      // Log it at info so it doesn't spam a red WARN; everything else stays warn
      // so real issues remain visible.
      const wait = waitOf(err, this.waitContextOf(row, sentCalls));
      if (err instanceof RpcError && err.code === "TIER_GATE") {
        logger.info("outbox.rejected", {
          op: row.op,
          outbox_id: row.outbox_id,
          code: err.code,
        });
      } else if (wait) {
        // Expected, and not a failure: the fact it waits for is coming
        // (settleFailure holds the row, no attempt spent). Said by name, so
        // "the write failed" and "it is waiting for X" are two different lines.
        this.logWait(row, wait);
      } else if (this.interruptionIsFree(sending, err, sentCalls)) {
        // The app's suspension cut the call off: the device's time, not a failure of
        // the write. Said at info; the row is due again at once (settleFailure).
        logger.info("outbox.interrupted", {
          op: row.op,
          outbox_id: row.outbox_id,
          attempts: row.attempts,
        });
      } else if (serverWaitOverBound(err)) {
        // Said once, as an error, where the row is parked (`outbox.wait_over_bound`).
      } else if (isMootRefusedConfirm(row, err)) {
        // The server's word is the local moot rule's: said once, where the row is
        // discarded (`outbox.session_confirm_moot`), never as a failure.
      } else if (isMootRefusedChangeNotice(row, err)) {
        // The same for a change notice refused while incognito: said once, where the row is
        // discarded (`outbox.profile_mail_moot`).
      } else if (
        err instanceof RpcError &&
        err.code === "CONFLICT" &&
        isStaleWriteDetails(err.details)
      ) {
        // Classified BEFORE anything is said: a stale write is the
        // server's answer to a decision made without a newer one, an expected
        // outcome with its own line (`outbox.stale_write`, written where the row
        // is closed). A failure line ahead of it made the two facts one.
      } else if (isRecordTooLarge(row, err)) {
        // Closed by a name of its own in settleFailure (`outbox.record_too_large`).
      } else if (err instanceof GroupCardWaitingError) {
        // The card waits for a fact on its way (a membership the server has not caught up
        // with, a profile publish not landed): the row backs off and is tried again, which
        // is how it ends. A wait, said with its reason, never `outbox.failed`.
        logger.info("outbox.group_card_waiting", {
          op: row.op,
          outbox_id: row.outbox_id,
          attempts: row.attempts,
          why: err.why,
        });
      } else if (
        err instanceof ProfileRotationSupersededError ||
        (err instanceof ProfileOwnerKeyLostError && err.outcome === "lost")
      ) {
        // Closed by a name of their own in settleFailure (`outbox.profile_rotation_superseded`,
        // info: another device rotated first and the row owes nothing;
        // `outbox.profile_owner_key_lost`): a failure line ahead of either said
        // the same row twice, and the first as a fault it is not.
      } else {
        logger.warn("outbox.failed", {
          op: row.op,
          outbox_id: row.outbox_id,
          attempts: row.attempts,
          error: serializeError(err),
        });
      }
      await this.handleFailure(sending, err, sentCalls);
    }
  }

  /**
   * The payload to send for a row, and — when the flusher completed it — the
   * payload to keep. A departure asking to be signed (departureSigning) is
   * signed here, as it is sent, on the head the server holds now; the signed
   * payload is stored, so a retry sends the same link again (the server finds
   * it its own). The signing request itself never leaves this device — removed
   * from every departure, whether or not it could be read.
   *
   * A head that could not be read THIS time (`unreachable`) fails the attempt
   * like a failed send, and it is retried with the op's own backoff — only the
   * last two attempts give the signature up, so a leave is never lost waiting
   * for one. A device that cannot sign at all sends the departure unsigned. So
   * does a link that is not past the position the server last refused: the
   * head did not move, and that link would lose the same way.
   */
  /**
   * A report: its sealed file uploaded first (once: the file id is kept
   * in the row), then `report.create` names it. The session and the file id are the
   * row's bookkeeping, never sent.
   */
  private async completeReport(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null }> {
    const job = reportJobOf(row.payload);
    if (!row.user_id) throw new Error("report.create: a row with no account");
    if (!job.file_id) {
      const fileId = await this.deps.uploadReport({
        accountId: row.user_id,
        fileKey: reportFileIdOf(job.report_id),
        resume: job.upload ?? null,
        onSession: async session => {
          job.upload = session;
          await this.deps.outbox.updatePayload(row.outbox_id, { ...job });
        },
      });
      job.file_id = fileId;
      await this.deps.outbox.updatePayload(row.outbox_id, { ...job });
    }
    return { wire: reportWireOf(job, job.file_id), stored: { ...job } };
  }

  private async completeDeparture(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null }> {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.op === "group-state.publish") {
      // A link's rebase generation is this device's bookkeeping, never sent.
      const { [REBASE_GENERATION_KEY]: _generation, ...link } = payload;
      return { wire: link, stored: null };
    }
    if (row.op === "user-settings.rotate-stealth-code") {
      // The draw's attempt count is replaceTakenPairCode's bookkeeping (it reads
      // the row to decide the next draw), never sent: no function reads it.
      const { pair_code_attempt: _attempt, ...wire } = payload;
      return { wire, stored: null };
    }
    if (!SIGNED_DEPARTURE_OPS.has(row.op)) return { wire: payload, stored: null };
    const request = readDepartureSigning(payload);
    const { [DEPARTURE_SIGNING_KEY]: _request, ...wire } = payload;
    if (!request?.sign) return { wire, stored: null };
    const conversationId = typeof wire.conversation_id === "string" ? wire.conversation_id : "";
    const signature: DepartureSignature = conversationId
      ? await this.deps.signDeparture(conversationId)
      : { kind: "unsigned", reason: "no-conversation-id" };
    const unsigned = (reason: string) => {
      logger.info("outbox.departure_unsigned", { outbox_id: row.outbox_id, op: row.op, reason });
      return { wire, stored: null };
    };
    if (signature.kind === "unreachable") {
      if (row.attempts + 2 < this.opts.maxAttempts) throw signature.error;
      return unsigned(`unreachable: ${signature.error.code}`);
    }
    if (signature.kind === "unsigned") return unsigned(signature.reason);
    if (request.refusedSeq !== null && signature.link.seq <= request.refusedSeq) {
      return unsigned("head-did-not-move");
    }
    const signed = { ...wire, group_state_link: signature.link };
    const stored = { ...signed, [DEPARTURE_SIGNING_KEY]: { ...request, sign: false } };
    await this.deps.outbox.updatePayload(row.outbox_id, stored);
    return { wire: signed, stored };
  }

  /**
   * An admission asking to be signed (admissionSigning) is signed here, as it is
   * sent, on the head the server holds now; the signed payload is stored, so a
   * retry sends the same link again (the server finds it its own). The signing
   * request itself never leaves this device.
   *
   * Never sent unsigned into a group that has a chain: a signature not possible
   * YET fails the attempt like a failed send and is retried with the op's
   * backoff; one that never will be fails the admission for good
   * (`CHAIN_UNSIGNABLE`), which the failure handler reconciles and tells the
   * admin. A link not past the position the server last refused means this
   * device read a head that had not moved yet — retried, not sent to lose again.
   *
   * An admission whose members are all current already (`already-recorded`)
   * is done: the row and what waits on it are removed, named in the log, with
   * nothing sent and no failure raised. Returns null.
   */
  private async completeAdmission(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null } | null> {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const isRole = SIGNED_ROLE_OPS.has(row.op);
    const request = readAdmissionSigning(payload) ?? {
      sign: isRole && roleChangeWantsSigning(payload),
      resigns: 0,
      refusedSeq: null,
    };
    const { [ADMISSION_SIGNING_KEY]: _request, ...wire } = payload;
    if (!request.sign) {
      // Signed by an earlier attempt and sent again: the round trip is timed from
      // this attempt, never across the failure and its backoff.
      this.admissionTiming.resent(row.outbox_id);
      return { wire, stored: null };
    }
    const conversationId = typeof wire.conversation_id === "string" ? wire.conversation_id : "";
    const signStartedAt = Date.now();
    // MUTATION: a role op sent when signing returned nothing — the rows move and
    // the chain does not, and every member refuses the new admin's acts.
    const signature: AdmissionSignature = isRole
      ? await this.signRoleChangeOf(row.op, conversationId, wire)
      : await this.signAdmissionOf(row.op, conversationId, wire);
    if (signature.kind === "retry") {
      logger.info("outbox.admission_sign_deferred", {
        outbox_id: row.outbox_id,
        op: row.op,
        reason: signature.reason,
      });
      throw signature.error ?? new Error(`admission not signable yet: ${signature.reason}`);
    }
    if (signature.kind === "already-recorded" && isRole) {
      // The chain holds this role already AND the server's row holds it too —
      // the signer judged both on one read (a chain and a row that disagree are
      // `cannot`, and fail the op, whose reconcile puts the row back). Settled as
      // done: what waits on it (a transfer behind its promotion) goes on.
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.markSynced(row.outbox_id);
      logger.info("outbox.role_change_already_recorded", { outbox_id: row.outbox_id, op: row.op });
      return null;
    }
    if (signature.kind === "already-recorded") {
      // Its hand-over goes with it: the members are in, and a child left
      // without its parent would be closed as a failure.
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.discardTree(row.outbox_id);
      logger.info("outbox.admission_already_recorded", {
        outbox_id: row.outbox_id,
        op: row.op,
      });
      return null;
    }
    if (signature.kind === "cannot") {
      logger.error("outbox.admission_unsignable", undefined, {
        outbox_id: row.outbox_id,
        op: row.op,
        reason: signature.reason,
      });
      throw new RpcError({
        code: "CHAIN_UNSIGNABLE",
        message: `the group's chain cannot record this change: ${signature.reason}`,
        retryable: false,
      });
    }
    if (signature.kind === "unlinked") return { wire, stored: null };
    if (request.refusedSeq !== null && signature.link.seq <= request.refusedSeq) {
      throw new Error("admission head did not move past the refused position");
    }
    const signed = { ...wire, group_state_link: signature.link };
    const stored = { ...signed, [ADMISSION_SIGNING_KEY]: { ...request, sign: false } };
    await this.deps.outbox.updatePayload(row.outbox_id, stored);
    if (!isRole) {
      this.admissionTiming.signed(row.outbox_id, {
        startedAt: signStartedAt,
        timing: signature.timing,
      });
    }
    return { wire: signed, stored };
  }

  /** An admission's signature, on the members its payload admits. */
  private signAdmissionOf(
    op: string,
    conversationId: string,
    wire: Record<string, unknown>,
  ): Promise<AdmissionSignature> {
    const add = admittedUserIds(op, wire);
    return conversationId && add.length > 0
      ? this.deps.signAdmission(conversationId, add)
      : Promise.resolve({ kind: "cannot", reason: "malformed" });
  }

  /** A role change's signature, on the move its payload names. */
  private signRoleChangeOf(
    op: string,
    conversationId: string,
    wire: Record<string, unknown>,
  ): Promise<AdmissionSignature> {
    const change = roleChangeOf(op, wire);
    return conversationId && change
      ? this.deps.signRoleChange(conversationId, change)
      : Promise.resolve({ kind: "cannot", reason: "malformed" });
  }

  /**
   * An archive key hand-over, sealed as it is sent.
   *
   * A row sealed by an earlier attempt sends exactly those envelopes again —
   * sealing twice would step the recipient's session past the first envelope,
   * which it may already hold. A row not sealed yet is sealed now, against the
   * chain and the keys this device holds NOW, and the envelopes are stored
   * with the sessions they advanced before anything is sent.
   *
   * `wait` fails the attempt like a failed send — retried with the op's
   * backoff, and sooner when a key for the conversation lands. `moot` removes
   * the row and says why; returns null so nothing is sent.
   */
  /**
   * A confirm is sealed once, at send: the stored envelope is sent
   * again on a retry, and a confirm that became moot meanwhile is removed
   * without a send — named in the log, never silently.
   */
  private async completeSessionConfirm(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null } | null> {
    const confirm = readSessionConfirm(JSON.parse(row.payload) as Record<string, unknown>);
    if (confirm.sealed) return { wire: { ...confirm.sealed }, stored: null };
    let stored: Record<string, unknown> | null = null;
    const prepared = await this.deps.prepareSessionConfirm(
      { mailId: confirm.mailId, request: confirm.request },
      async (tx, sealed) => {
        await this.deps.outbox.updatePayload(row.outbox_id, sealed, tx);
        stored = sealed;
      },
    );
    if (prepared.kind === "moot") {
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.discard(row.outbox_id);
      logger.info("outbox.session_confirm_moot", {
        outbox_id: row.outbox_id,
        peerDeviceId: confirm.request.peerDeviceId,
        reason: prepared.reason,
      });
      return null;
    }
    return { wire: { ...prepared.wire }, stored };
  }

  /**
   * A profile grant, want or key bundle is sealed once, at send, like a confirm: the stored envelope is sent again on a retry, and a row that
   * became moot meanwhile (the account was blocked, the epoch moved on) is
   * removed without a send — named in the log, never silently.
   */
  private async completeProfileMail(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null } | null> {
    const mail = readProfileMail(JSON.parse(row.payload) as Record<string, unknown>);
    // The relation it was queued for has ended since (a request answered, a member gone, this
    // account out of the group): owed no more, so closed as moot with no call, before any seal,
    // with the record rules every moot mail keeps. The server's refusal stays the backstop.
    // MUTATION: not asked — the row is sealed, sent and refused, and waits at its floor for days.
    if (!(await this.deps.profileMailCarried(mail.request.recipientUserId))) {
      await this.closeMootProfileMail(
        row,
        mail.request,
        PROFILE_MAIL_NO_SHARED_CONVERSATION,
        mail.sealed !== null,
      );
      return null;
    }
    if (mail.sealed) {
      // Sealed by an earlier attempt, or queued sealed: its bytes go again, unless it is owed no
      // more — a rotation replaced the epoch it grants, the audience gives the recipient nothing
      // now, or a newer grant replaced its record (`mootOfSealedProfileMail`).
      const moot = await this.deps.mootOfSealedProfileMail(mail.request);
      if (moot === null) return { wire: { ...mail.sealed }, stored: null };
      await this.closeMootProfileMail(row, mail.request, moot, true);
      return null;
    }
    // Not sealed yet, by a try that failed before it sealed, say: a grant whose record a newer
    // grant replaced meanwhile goes before it is sealed, the same rule as a sealed one.
    // MUTATION: judged only when sealed — an unsealed row in flight when a newer grant replaced
    //   it is sealed and sent a second time.
    if (mail.request.intent.kind === MAIL_KIND_PROFILE_GRANT) {
      const moot = await this.deps.mootOfSealedProfileMail(mail.request);
      if (moot !== null) {
        await this.closeMootProfileMail(row, mail.request, moot, false);
        return null;
      }
    }
    let stored: Record<string, unknown> | null = null;
    const prepared = await this.deps.prepareProfileMail(mail.request, async (tx, sealed) => {
      await this.deps.outbox.updatePayload(row.outbox_id, sealed, tx);
      stored = sealed;
    });
    if (prepared.kind === "moot") {
      await this.closeMootProfileMail(row, mail.request, prepared.reason, false);
      return null;
    }
    return { wire: { ...prepared.wire }, stored };
  }

  /**
   * A grant row about to park that is owed no more (its record replaced by a newer grant, the
   * epoch moved, the audience gives the recipient nothing now) is closed as moot instead: parked,
   * it held every later grant to the same device behind it until the next start of the app
   * (grants to one device go in order). True when it was closed.
   * MUTATION: parked whatever it owes — the newer grant waits for the next start.
   */
  private async closeIfMootGrant(row: OutboxRow): Promise<boolean> {
    if (row.op !== PROFILE_MAIL_OP) return false;
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (payload.kind !== MAIL_KIND_PROFILE_GRANT) return false;
    const mail = readProfileMail(payload);
    const moot = await this.deps.mootOfSealedProfileMail(mail.request);
    if (moot === null) return false;
    await this.closeMootProfileMail(row, mail.request, moot, mail.sealed !== null);
    return true;
  }

  /**
   * A profile mail that will never be sent was never given: its record goes with the row, in
   * one transaction — a record left behind said the device held the key. A named
   * outcome, not a failure.
   *
   * But for a SEALED grant closed because the audience no longer gives the recipient its tier: a
   * sealed row may have been delivered already (the server took it, its answer was lost). Its
   * record stays — the recipient may hold the key, and the record is what makes its departure
   * owe a new epoch (`settleHolders`); forgotten, an admin who got the card and rejected the
   * request kept reading the profile with no rotation. Only the row goes.
   * MUTATION: the record forgotten for every moot — a delivered grant's holder is never rotated out.
   */
  private async closeMootProfileMail(
    row: OutboxRow,
    request: ProfileMailRequest,
    reason: ProfileMailMoot,
    sealed: boolean,
  ): Promise<void> {
    this.forgetWaits(row.outbox_id);
    // The record goes with the row, a grant's and a want's alike: a want's
    // record left behind held the next ask back for an hour with nothing on its
    // way. A want is the refusal's rule (another copy of the same
    // ask standing keeps it), so it goes through `profileMailRefused`.
    const closed = profileMailOfClosedRow(row);
    // So may a sealed mail that ended unanswered after a try that spent an attempt (sent, its
    // answer lost): the server may have taken it before it refused the copies after.
    // MUTATION: forgotten after such a try — a holder that got the key is never rotated out.
    const mayHaveLeft =
      sealed &&
      (reason === "not-in-audience" ||
        reason === "audience-changed" ||
        (reason === "no-shared-conversation" && row.attempts > 0));
    await this.deps.db.runInTransaction(async tx => {
      await this.deps.outbox.discard(row.outbox_id, tx);
      if (!mayHaveLeft) await this.deps.forgetProfileGrant(request, tx);
      if (closed && closed.kind === MAIL_KIND_PROFILE_WANT) {
        await this.deps.profileMailRefused(closed, tx);
      }
    });
    logger.info("outbox.profile_mail_moot", {
      outbox_id: row.outbox_id,
      kind: request.intent.kind,
      recipientDeviceId: request.recipientDeviceId,
      reason,
      recordKept: mayHaveLeft,
    });
  }

  /**
   * A message, or an edit of one, sealed as it is sent.
   *
   * A row sealed by an earlier attempt — or enqueued sealed — sends exactly its
   * bytes again: sealing twice would step the ratchets past the first
   * envelopes, which a recipient may already hold. A row not sealed yet is
   * sealed now, with the network, and its ciphertext stored with the sessions
   * it advanced before anything is sent (`sealQueuedSend`).
   *
   * A message that is no longer on this device, or was deleted before it was
   * sent, comes back as null: already settled by the seal, nothing to send.
   * A failure to seal propagates: the transient ones are retried like a failed
   * send, and the final ones (`refusalOf`) are what `settleFailure` records.
   */
  private async completeQueuedSend(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null } | null> {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const queued = row.op === QUEUED_EDIT_OP ? readQueuedEdit(payload) : readQueuedSend(payload);
    // Sealed by an earlier attempt: the same bytes again, less what only this
    // device keeps (an edit's own copy).
    if (queued === null) return { wire: wireOfQueued(payload), stored: null };
    const startedAt = this.factSeq;
    let sealed: Record<string, unknown> | null;
    try {
      sealed = await this.deps.sealQueuedSend({ outboxId: row.outbox_id, queued });
    } catch (err) {
      // Waiting for the group's archive key, and the key landed while this
      // attempt ran: due again at once, not at the floor of the wait.
      const landed =
        err instanceof ArchiveKeyAwaitedError
          ? this.archiveKeysCollectedAt.get(err.conversationId)
          : undefined;
      if (err instanceof ArchiveKeyAwaitedError && landed !== undefined && landed > startedAt) {
        throw err.arrivedMeanwhile();
      }
      throw err;
    }
    if (sealed === null) return null;
    return { wire: wireOfQueued(sealed), stored: sealed };
  }

  /**
   * A key of this conversation just landed on this device (the account's hand-
   * over, an answer to a want): the messages waiting for it are due now, and an
   * attempt in flight is told when it settles.
   */
  async noteArchiveKeysCollected(conversationId: string): Promise<void> {
    this.archiveKeysCollectedAt.set(conversationId, ++this.factSeq);
    let released = 0;
    // A message and an edit wait for the key alike: both are sealed when sent.
    for (const op of [QUEUED_SEND_OP, QUEUED_EDIT_OP]) {
      const { updated } = await this.deps.outbox.releaseWaiting({
        reason: ARCHIVE_KEY_AWAITED_REASON,
        op,
        conversationId,
      });
      released += updated;
    }
    if (released > 0) this.kick();
  }

  /**
   * The message of a `message.create` that was answered for good, marked FAILED
   * with the answer's own reason — BEFORE the outbox row is, so a
   * crash between the two leaves a row that is sent again and answered the same
   * way, never a failed outbox row beside a message still showing a clock.
   *
   * For a `message.edit` it is the EDIT that failed: the row goes
   * back to the version the server holds and names why (`refuseEdit`), in the
   * same order and for the same reason. Nothing for any other op.
   */
  private async markMessageFailed(row: OutboxRow, reason: string): Promise<void> {
    const edit = this.queuedEditOf(row);
    if (edit !== null) {
      const restored = await this.deps.db.runInTransaction(tx =>
        this.deps.messageRepo.refuseEdit(edit.messageId, edit.versionId, reason, tx),
      );
      logger.info("outbox.edit_refused", {
        outbox_id: row.outbox_id,
        messageId: edit.messageId,
        reason,
        // False: a newer edit of this device already shows and goes on.
        restored,
      });
      return;
    }
    const messageId = this.queuedSendMessageId(row);
    if (messageId === null) return;
    await this.deps.db.runInTransaction(tx =>
      this.deps.messageRepo.markFailed(messageId, reason, tx),
    );
  }

  /** The message and version a `message.edit` names, or null for any other op. Throws on one that names neither. */
  private queuedEditOf(row: OutboxRow): { messageId: string; versionId: string } | null {
    if (row.op !== QUEUED_EDIT_OP) return null;
    const p = JSON.parse(row.payload) as { message_id?: unknown; edit_nonce?: unknown };
    if (typeof p.message_id !== "string" || typeof p.edit_nonce !== "string") {
      throw new Error(`OutboxFlusher: edit row ${row.outbox_id} names no message or version`);
    }
    return { messageId: p.message_id, versionId: p.edit_nonce };
  }

  /**
   * A key hand-over closed because the job that minted its key was refused (or
   * is gone): the key goes with it. Done BEFORE the row is marked, as
   * `markMessageFailed` is, so a crash between the two leaves a row that is
   * closed again, never a closed row beside a key still bound. An admission's
   * hand-over names no minted key — the key it owes exists independently of the
   * action — and takes nothing back.
   */
  private async takeBackMintedKeyOfClosedHandOver(row: OutboxRow): Promise<void> {
    if (row.op !== ARCHIVE_HANDOVER_OP) return;
    let read: ReturnType<typeof readArchiveHandOver>;
    try {
      read = readArchiveHandOver(JSON.parse(row.payload) as Record<string, unknown>);
    } catch (err) {
      // A row of a retired shape names no minted key: nothing to take back.
      if (err instanceof ArchiveHandOverUnreadableError) return;
      throw err;
    }
    const { conversationId, request } = read;
    if (!request.minted_key_id) return;
    await this.deps.discardUnsentArchiveKey({ conversationId, keyId: request.minted_key_id });
    logger.info("outbox.minted_key_taken_back", {
      outbox_id: row.outbox_id,
      conversationId,
      parent: row.parent_outbox_id,
    });
  }

  /**
   * A message's send closed with the job it followed: what that job may have
   * claimed is released, by the one rule for a file message that ends unsent
   * (`releaseUnsentFilesOf`). A refused upload released its claims when it was refused, and a
   * job that is gone holds none, so this queues nothing today; it is here so that no path that
   * ends a send unsent can leave a claim behind. Done BEFORE the row is marked, as
   * `markMessageFailed` is: a crash between the two closes the row again and finds nothing left.
   */
  private async releaseFilesOfClosedSend(row: OutboxRow): Promise<void> {
    if (!isMessageSendOp(row.op)) return;
    await this.deps.db.runInTransaction(tx =>
      releaseUnsentFilesOf({ send: row }, tx, this.deps.outbox),
    );
  }

  /** The message a queued send carries, or null for any other op (or a payload that names none, said). */
  private queuedSendMessageId(row: OutboxRow): string | null {
    if (row.op !== QUEUED_SEND_OP) return null;
    const messageId = (JSON.parse(row.payload) as { message_id?: unknown }).message_id;
    if (typeof messageId !== "string") {
      logger.error("outbox.failed_message_unnamed", undefined, { outbox_id: row.outbox_id });
      return null;
    }
    return messageId;
  }

  /**
   * A row that was TRIED `maxAttempts` times without an answer: PARKED,
   * said so in all three places it is read. The row (`markParked`: FAILED,
   * terminal = 0, so boot sends it again), its message (PARKED, drawn apart from
   * both a clock and the red mark of a refusal), and the log (`outbox.parked`,
   * with the attempts it spent and the last code — the line that tells a send
   * that was TRIED from one that waits). A park is the end of attempts that were each
   * TRIED: a request that never left the device spends none (`spentNothing`), so
   * an outage alone cannot get here.
   *
   * Still said like every write that dies, as `exhausted`: the
   * server never refused it, so a handler must not undo what it may hold
   * (`useOutboxFailureHandler` compensates only a refusal).
   */
  private async parkExhausted(
    row: OutboxRow,
    code: string,
    message: string,
    reason: string,
  ): Promise<void> {
    this.freeInterruptions.delete(row.outbox_id);
    if (await this.closeIfMootGrant(row)) return;
    const messageId = this.queuedSendMessageId(row);
    // An edit that parks is drawn PARKED, and nothing is undone.
    const edit = this.queuedEditOf(row);
    if (edit !== null) {
      await this.deps.db.runInTransaction(tx =>
        this.deps.messageRepo.markEditParked(edit.messageId, edit.versionId, tx),
      );
    }
    // The messages that cannot be sent before this row has been — those of the
    // jobs hanging off it, and, for a conversation's creation, of everything
    // written into the conversation — wait for the same boot.
    // They are read BEFORE the park: the row's own state does not change who
    // waits on it, and a kill between the two writes heals at boot.
    const waiting = await this.deps.outbox.messageIdsWaitingOn(row);
    const parked = messageId === null ? waiting : [messageId, ...waiting];
    if (parked.length > 0) {
      await this.deps.db.runInTransaction(async tx => {
        for (const id of parked) await this.deps.messageRepo.markParked(id, tx);
      });
    }
    const affected = await this.deps.outbox.markParked(row.outbox_id, reason);
    // A conversation's creation that parks is read by the chat list from the
    // row (`conversationsWithParkedCreation`): a group with no message has none
    // of its own to carry the mark. Told after the row is written.
    if (CONVERSATION_CREATE_OPS.includes(row.op) && row.conversation_id) {
      this.deps.emitter.emit("conversations_changed", { conversationId: row.conversation_id });
    }
    logger.warn("outbox.parked", {
      outbox_id: row.outbox_id,
      op: row.op,
      attempts: row.attempts + 1,
      code,
    });
    this.emitOpFailed(row, code, message, undefined, true);
    await this.recordTerminalMark(row.outbox_id, row.op, affected);
  }

  private async completeHandOver(
    row: OutboxRow,
  ): Promise<{ wire: Record<string, unknown>; stored: Record<string, unknown> | null } | null> {
    let handOver: ReturnType<typeof readArchiveHandOver>;
    try {
      handOver = readArchiveHandOver(JSON.parse(row.payload) as Record<string, unknown>);
    } catch (err) {
      if (!(err instanceof ArchiveHandOverUnreadableError)) throw err;
      // Closed for good by name, as the reconcile's read closes it (a row of a retired shape,
      // or one a bug wrote): never sent, never retried.
      // MUTATION: thrown as a plain failure — the row is retried until it runs out of attempts.
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.markFailed(row.outbox_id, `${HANDOVER_UNREADABLE}: ${err.message}`);
      logger.error("outbox.handover_unreadable", err, { outbox_id: row.outbox_id });
      return null;
    }
    if (handOver.sealed) return { wire: { ...handOver.sealed }, stored: null };
    // When this flush reached it, against two clocks — its creation, and the
    // retry it was scheduled for. What tells "the hand-over was slow" from "the
    // flusher was busy elsewhere" (a 25 s delay that
    // could be either). Two fields, not one: a row released early has no
    // schedule, and "since enqueued" would read as time spent due.
    const now = Date.now();
    const scheduled = row.next_attempt_at ? Date.parse(row.next_attempt_at) : null;
    logger.info("outbox.handover_attempt", {
      outbox_id: row.outbox_id,
      attempts: row.attempts,
      since_enqueued_ms: now - Date.parse(row.enqueued_at),
      since_scheduled_ms: scheduled === null ? null : now - scheduled,
    });
    let stored: Record<string, unknown> | null = null;
    const startedAt = this.factSeq;
    this.admissionTiming.handOverStarted(
      row.outbox_id,
      row.parent_outbox_id,
      handOver.request.admission?.started_ms ?? null,
    );
    const prepared = await this.deps.prepareArchiveHandOver(
      { conversationId: handOver.conversationId, request: handOver.request },
      async (tx, sealed, remainder) => {
        await this.deps.outbox.updatePayload(row.outbox_id, sealed, tx);
        // The members this sealing did not reach go on as a row of their own, in
        // the transaction that commits the sealing: a kill between the two
        // would leave them owed by no row.
        if (remainder) {
          await this.deps.outbox.enqueue(
            tx,
            remainderOfArchiveHandOver(row, handOver.conversationId, remainder),
          );
          logger.info("outbox.handover_remainder_queued", {
            outbox_id: row.outbox_id,
            conversationId: handOver.conversationId,
            users: remainder.user_ids.length,
          });
        }
        stored = sealed;
      },
    );
    if (prepared.kind === "wait") {
      const groupId = handOver.request.group_id;
      const landed = groupId ? this.linkLandedAt.get(groupId) : undefined;
      // A network failure is a failure, not a wait: it spends an attempt.
      if (prepared.reason === "unreachable") {
        throw new Error("archive hand-over unreachable");
      }
      const linkReasons: readonly string[] = HANDOVER_RELEASED_BY.linkLanded;
      throw new ArchiveHandOverWaiting(
        prepared.reason,
        linkReasons.includes(prepared.reason) && landed !== undefined && landed > startedAt,
      );
    }
    if (prepared.kind === "moot") {
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.discard(row.outbox_id);
      logger.info("outbox.handover_moot", {
        outbox_id: row.outbox_id,
        conversationId: handOver.conversationId,
        reason: prepared.reason,
      });
      return null;
    }
    this.admissionTiming.handOverSealed(row.outbox_id);
    return { wire: { ...prepared.wire }, stored };
  }

  /**
   * The acknowledged admission's link, kept as the local chain's head. Not keeping it changes nothing the admission did: the
   * hand-over then reads the chain from the server, as it did before — so a
   * failure here is said by name and the acknowledgement goes on.
   */
  private async recordOwnAdmissionLink(
    row: OutboxRow,
    conversationId: string,
    link: unknown,
    ack: unknown,
  ): Promise<void> {
    let outcome: string;
    try {
      const recorded = await this.deps.recordOwnAdmissionLink(conversationId, link, ack);
      outcome = recorded.kind === "skipped" ? recorded.reason : recorded.kind;
      if (recorded.kind === "skipped") {
        logger.info("admission.own_link_not_kept", {
          outbox_id: row.outbox_id,
          op: row.op,
          reason: recorded.reason,
        });
      }
    } catch (err) {
      outcome = "failed";
      logger.warn("admission.own_link_not_kept", {
        outbox_id: row.outbox_id,
        op: row.op,
        reason: "failed",
        error: serializeError(err),
      });
    }
    this.admissionTiming.acked(row.outbox_id, outcome);
  }

  /**
   * Emit the generic terminal-failure event for a row that will NEVER sync
   * (permanent business rejection OR retry exhaustion). A compensation handler
   * (useOutboxFailureHandler) decides, per op, how to reconcile the optimistic
   * local state this op wrote. Fired from EVERY markFailed path — a write that
   * dies must never do so silently.
   */
  private emitOpFailed(
    row: OutboxRow,
    code: string,
    message: string,
    reason?: string,
    /** Ran out of attempts without an answer — not the server refusing it. */
    exhausted = false,
  ): void {
    // Immediate, never batched: a sync catch-up's coalescing batch keeps the
    // topic and DROPS the payload, and every handler of this event decides by
    // the payload (which op, which row) — a batched one would be ignored.
    this.deps.emitter.emitImmediate("outbox_op_failed", {
      op: row.op,
      code,
      message,
      // The server's machine-readable refusal (`details.reason`), when it sent
      // one: what tells a lost roster race from a refused request.
      reason: reason ?? null,
      exhausted,
      conversationId: row.conversation_id ?? null,
      outboxId: row.outbox_id,
    });
  }

  /**
   * Close a row refused for good — by the server, or with the parent it followed. A profile
   * mail's record (a grant's, a want's) goes in the same transaction, on whichever plane the
   * mail was queued: the device was never given it, and a record left behind kept
   * anything from sending it again.
   */
  /**
   * Close a `profile.publish` for good WITH what goes on after it: the rest queued again and the
   * rows waiting on it moved to the new row, in one transaction (`settleEndedPublish`).
   * MUTATION: settled after the commit — the next pass closes the waiting requests PARENT_FAILED.
   */
  private async closeEndedPublish(row: OutboxRow, text: string, end: PublishEnd): Promise<number> {
    const settle = this.deps.settleEndedPublish;
    if (!settle) return this.deps.outbox.markFailed(row.outbox_id, text);
    return this.deps.db.runInTransaction(async tx => {
      const affected = await this.deps.outbox.markFailed(row.outbox_id, text, tx);
      await settle(row, end, tx);
      return affected;
    });
  }

  private async markRefused(row: OutboxRow, reason: string): Promise<number> {
    const mail = profileMailOfClosedRow(row);
    if (!mail) return this.deps.outbox.markFailed(row.outbox_id, reason);
    return this.deps.db.runInTransaction(async tx => {
      const affected = await this.deps.outbox.markFailed(row.outbox_id, reason, tx);
      await this.deps.profileMailRefused(mail, tx);
      return affected;
    });
  }

  /** The row's op and sent calls, and the kind of mail a `device-mail.send` carries. */
  private waitContextOf(row: OutboxRow, sentCalls: number): WaitContext {
    const mailKind =
      row.op === SESSION_CONFIRM_OP
        ? (JSON.parse(row.payload) as { kind?: unknown }).kind
        : undefined;
    return { op: row.op, sentCalls, mailKind };
  }

  /** The number of times this row has already waited for this reason. */
  private waitsFor(rowId: string, reason: string): number {
    return this.waitsOfRow.get(rowId)?.get(reason) ?? 0;
  }

  /** A row reached an end (synced, discarded, refused, parked, moot): its waits are forgotten. */
  /**
   * Whether `err` is a call the app's suspension cut off that is sent again without
   * spending an attempt: the attempt's only call (`sentCalls`; one whose earlier calls
   * reached the server was tried), and the row has not had `FREE_INTERRUPTIONS` already.
   */
  private interruptionIsFree(row: OutboxRow, err: unknown, sentCalls: number): boolean {
    return (
      isInterruption(err) &&
      sentCalls <= 1 &&
      (this.freeInterruptions.get(row.outbox_id) ?? 0) < OutboxFlusher.FREE_INTERRUPTIONS
    );
  }

  /** How many interruptions a row is sent again for before they spend attempts. */
  private static readonly FREE_INTERRUPTIONS = 3;

  private forgetWaits(rowId: string): void {
    this.waitsOfRow.delete(rowId);
    this.attemptStartedAt.delete(rowId);
  }

  /** A wait is said once by name; a growing wait's later rechecks go to debug (`waitOf`). */
  private logWait(row: OutboxRow, wait: OutboxWait): void {
    const fields = {
      outbox_id: row.outbox_id,
      op: row.op,
      reason: wait.reason,
      attempts: row.attempts,
      detail: wait.message,
    };
    if (wait.growing && this.waitsFor(row.outbox_id, wait.reason) > 0) {
      logger.debug("outbox.waiting", fields);
    } else {
      logger.info("outbox.waiting", fields);
    }
  }

  /**
   * Hold the row for its fact: no attempt spent, rechecked at the wait's floor.
   * A growing wait older than the events horizon is PARKED instead (never
   * refused): no row polls for ever, and a boot revives it like any parked row.
   */
  private async deferWait(row: OutboxRow, wait: OutboxWait): Promise<void> {
    if (wait.growing && Date.now() - Date.parse(row.enqueued_at) > SYNCED_RETENTION_MS) {
      logger.warn("outbox.wait_expired", {
        outbox_id: row.outbox_id,
        op: row.op,
        reason: wait.reason,
      });
      this.forgetWaits(row.outbox_id);
      // A profile mail no shared conversation came for in all that time is owed no more: it
      // ends. Parked, a boot revived it and the server refused it again, at every start.
      // MUTATION: parked — the row is asked about again at each start, for ever.
      if (row.op === PROFILE_MAIL_OP && wait.reason === PROFILE_MAIL_NO_SHARED_CONVERSATION) {
        const mail = readProfileMail(JSON.parse(row.payload) as Record<string, unknown>);
        await this.closeMootProfileMail(
          row,
          mail.request,
          "no-shared-conversation",
          mail.sealed !== null,
        );
        return;
      }
      await this.parkExhausted(row, wait.reason, wait.message, `WAIT_EXPIRED: ${wait.reason}`);
      return;
    }
    // Met the closed vault: the vault's next opening releases it.
    // MUTATION: not armed — the row waits for its long floor after the unlock.
    if (wait.reason === HISTORY_LOCKED_REASON) armReopenJob(REOPEN_JOBS.historyWaits);
    const waits = this.waitsFor(row.outbox_id, wait.reason);
    const byReason = this.waitsOfRow.get(row.outbox_id) ?? new Map<string, number>();
    byReason.set(wait.reason, waits + 1);
    this.waitsOfRow.delete(row.outbox_id);
    this.waitsOfRow.set(row.outbox_id, byReason);
    if (this.waitsOfRow.size > OutboxFlusher.WAITING_ROWS_CAP) {
      const oldest = this.waitsOfRow.keys().next().value;
      if (oldest !== undefined) this.waitsOfRow.delete(oldest);
    }
    // A shared conversation may have come while this attempt was in flight: its release could
    // not reach the row, so the row is due at once rather than at its long floor.
    // MUTATION: not read — a grant in flight while its join request lands waits five minutes.
    const startedAt = this.attemptStartedAt.get(row.outbox_id);
    this.attemptStartedAt.delete(row.outbox_id);
    const releasedMeanwhile =
      wait.reason === PROFILE_MAIL_NO_SHARED_CONVERSATION &&
      startedAt !== undefined &&
      this.sharedConversationReleasedAt > startedAt;
    // A recheck of 0 is a fact that arrived during the attempt: due at once, whatever the steps.
    const floorMs = releasedMeanwhile
      ? 0
      : wait.growing && wait.recheckMs > 0
        ? Math.max(wait.recheckMs, growingWaitMs(waits))
        : wait.recheckMs;
    if (wait.reason === REQUEST_NOT_SENT_REASON) this.deferredNotSent.add(row.outbox_id);
    const nextAttemptAt = new Date(Date.now() + floorMs).toISOString();
    await this.deps.outbox.deferRetry(row.outbox_id, nextAttemptAt, wait.reason);
    // Said per op, after the row holds it: a screen that shows when a waiting write goes
    // (Settings' pair code) re-reads the row. Not `outbox_changed`, which
    // wakes this flusher for a row that is not due.
    this.deps.emitter.emit(`outbox_waiting:${row.op}`, {
      reason: wait.reason,
      next_attempt_at: nextAttemptAt,
    });
    // A fact that arrived during the attempt: due at once.
    if (floorMs === 0) this.kick();
  }

  /**
   * A fact arrived that frees rows waiting for it. Asked here, taken at the start
   * of the next pass: a burst of the same event is one release, coalesced by the
   * same debounce as every kick (`kick`) and by the filter's identity.
   */
  releaseOnNextPass(filter: WaitingRelease): void {
    this.noteRelease(filter);
    this.pendingReleases.set(JSON.stringify(filter), filter);
    this.kick();
  }

  /** A release of mail waiting for a shared conversation is a fact an attempt in flight misses. */
  private noteRelease(filter: WaitingRelease): void {
    const reasons = typeof filter.reason === "string" ? [filter.reason] : filter.reason;
    if (reasons.includes(PROFILE_MAIL_NO_SHARED_CONVERSATION)) {
      this.sharedConversationReleasedAt = ++this.factSeq;
    }
  }

  private async drainReleases(): Promise<void> {
    if (this.pendingReleases.size === 0) return;
    const filters = [...this.pendingReleases.values()];
    this.pendingReleases.clear();
    for (const filter of filters) {
      try {
        await this.deps.outbox.releaseWaiting(filter);
      } catch (err) {
        // Said, and not retried: the wait's own floor frees the row.
        logger.error("outbox.release_failed", err, { reason: String(filter.reason) });
      }
    }
  }

  private async releaseNoSharedConversationWaits(): Promise<void> {
    const filter = { reason: PROFILE_MAIL_NO_SHARED_CONVERSATION, op: PROFILE_MAIL_OP };
    this.noteRelease(filter);
    const { updated } = await this.deps.outbox.releaseWaiting(filter);
    if (updated > 0) this.kick();
  }

  /**
   * The server refused a session confirm for presence (`presence_not_shared`):
   * the same fact as the local moot rule (`presenceSharedWith`), so the same
   * outcome — the row goes, said at info, no `outbox_op_failed`. The server's
   * code covers both "no shared DM" and "the caller is incognito"; the local
   * check covers both too, so both read as moot.
   */
  private async discardMootConfirm(row: OutboxRow, err: unknown): Promise<void> {
    this.forgetWaits(row.outbox_id);
    await this.deps.outbox.discard(row.outbox_id);
    logger.info("outbox.session_confirm_moot", {
      outbox_id: row.outbox_id,
      peerDeviceId: (JSON.parse(row.payload) as { recipient_device_id?: unknown })
        .recipient_device_id,
      reason: "presence-not-shared",
      answeredBy: "server",
      serverReason: err instanceof RpcError ? err.details?.reason : undefined,
    });
  }

  /**
   * The server refused a change notice because this account is incognito
   * (`presence_not_shared`): moot, as a confirm refused for presence is. The row goes, said at
   * info, no `outbox_op_failed`. A notice has no record to forget.
   */
  private async discardMootChangeNotice(row: OutboxRow, err: unknown): Promise<void> {
    this.forgetWaits(row.outbox_id);
    await this.deps.outbox.discard(row.outbox_id);
    logger.info("outbox.profile_mail_moot", {
      outbox_id: row.outbox_id,
      kind: MAIL_KIND_PROFILE_CHANGED,
      recipientDeviceId: (JSON.parse(row.payload) as { recipient_device_id?: unknown })
        .recipient_device_id,
      reason: "incognito",
      answeredBy: "server",
      serverReason: err instanceof RpcError ? err.details?.reason : undefined,
    });
  }

  private async handleFailure(row: OutboxRow, err: unknown, sentCalls: number): Promise<void> {
    await this.settleFailure(row, err, sentCalls);
    // The FIRST attempt of an op to come back without landing — refused,
    // deferred or rescheduled. The row's own record of it (`failed_reason`)
    // is a column nobody watches; a screen that says how far an op got
    // ("Removing…" vs "not removed yet") needs to be told
    // that it stopped being on its way. Once per row: later attempts change
    // nothing it shows, and a terminal failure has `outbox_op_failed`.
    // Immediate for the reason `emitOpFailed` gives: its handlers read the op.
    if (row.failed_reason === null) {
      this.deps.emitter.emitImmediate("outbox_op_held_back", {
        op: row.op,
        outboxId: row.outbox_id,
      });
    }
  }

  private async settleFailure(row: OutboxRow, err: unknown, sentCalls: number): Promise<void> {
    // THE ACCOUNT HAS ENDED: a row in flight when its vanish
    // landed is refused at the RPC client by name. Not a failure, not an attempt spent: put back
    // as it was (the erase that follows takes it with the database), and said at INFO.
    // MUTATION: left to "Unknown error — retryable" — an attempt spent on a dead account.
    if (err instanceof AccountEndedError) {
      await this.deps.outbox.deferRetry(row.outbox_id, new Date().toISOString(), "ACCOUNT_ENDED");
      logger.info("outbox.account_ended", { outbox_id: row.outbox_id, op: row.op });
      return;
    }
    // A message answered for good: the recipient is unreachable by an
    // answer a retry cannot change, or its seal can never succeed. `refusalOf`
    // is the one place that says so. FAILED with its own reason, the outbox row
    // terminal, and said like every terminal failure.
    const refusal = row.op === QUEUED_SEND_OP || row.op === QUEUED_EDIT_OP ? refusalOf(err) : null;
    if (refusal) {
      await this.markMessageFailed(row, refusal);
      const affected = await this.deps.outbox.markFailed(row.outbox_id, `SEND_REFUSED: ${refusal}`);
      const detail = err instanceof Error ? err.message : String(err);
      logger.warn("outbox.send_refused", { outbox_id: row.outbox_id, reason: refusal, detail });
      this.emitOpFailed(row, "SEND_REFUSED", detail, refusal);
      await this.recordTerminalMark(row.outbox_id, row.op, affected);
      return;
    }
    // THE GROUP'S ARCHIVE KEY HAS NOT REACHED THIS DEVICE: the message
    // waits for it, named, without spending an attempt — a wait for a key that is
    // coming is not a failing send, and eight of them must not fail the message.
    // The key landing releases it (`noteArchiveKeysCollected`); a key that landed
    // during this very attempt makes it due now.
    // THE ACCOUNT'S PROFILE ROOT EXISTS ON NO DEVICE: the publisher
    // left the account in the named state `profile-owner-key-lost`, and this publish ENDS —
    // closed for good, named, never retried: the person enters their profile again and that is a
    // new row. (`waiting` — the other devices were asked — backs off like any retryable failure.)
    // ANOTHER DEVICE ALREADY ROTATED AWAY FROM THE EPOCH THIS ROW MEANT TO LEAVE:
    // the row owes nothing — moot by name, removed, never sent, never a failure.
    if (err instanceof ProfileRotationSupersededError) {
      this.forgetWaits(row.outbox_id);
      await this.deps.outbox.discard(row.outbox_id);
      logger.info("outbox.profile_rotation_superseded", {
        outbox_id: row.outbox_id,
        rotate_from: err.rotateFrom,
        server_epoch: err.serverEpoch,
      });
      return;
    }
    // A RECORD THAT SEALS PAST ITS BOUND: the same body seals to the same size every time, so a
    // retry can only repeat it (eight attempts of one oversize door pool).
    // Closed for good, said once by name; the writer's next put of the record is a new row that
    // seals what the cache holds by then.
    if (isRecordTooLarge(row, err)) {
      const affected = await this.deps.outbox.markFailed(
        row.outbox_id,
        `RECORD_TOO_LARGE: ${err.message}`,
      );
      logger.error("outbox.record_too_large", err, { outbox_id: row.outbox_id, op: row.op });
      this.emitOpFailed(row, "RECORD_TOO_LARGE", err.message, err.reason);
      await this.recordTerminalMark(row.outbox_id, row.op, affected);
      return;
    }
    // THE ESCROW KEY RECORD FAILED ITS CHECK (`escrow-key-unverified`): forged or
    // damaged. Nothing was sent, and nothing is published WITHOUT the escrow either: the row is
    // parked by name (boot sends it again, and asks the record again), never refused — the
    // server never said no — and never retried in a loop against the same record.
    if (err instanceof ProfileEscrowKeyUnverifiedError) {
      this.forgetWaits(row.outbox_id);
      await this.parkExhausted(row, "PROFILE_ESCROW_KEY_UNVERIFIED", err.message, err.reason);
      return;
    }
    if (err instanceof ProfileOwnerKeyLostError && err.outcome === "lost") {
      const affected = await this.closeEndedPublish(row, "PROFILE_OWNER_KEY_LOST: " + err.message, {
        kind: "root-lost",
      });
      logger.warn("outbox.profile_owner_key_lost", { outbox_id: row.outbox_id, op: row.op });
      this.emitOpFailed(row, "PROFILE_OWNER_KEY_LOST", err.message, "profile-owner-key-lost");
      await this.recordTerminalMark(row.outbox_id, row.op, affected);
      return;
    }
    // A WAIT THE SERVER NAMED PAST ANY BUDGET'S WINDOW: kept, it would hold the
    // row and its order key's later writes for as long as a wrong number says. Parked by name,
    // said as an error; the next boot sends it again.
    const overBound = serverWaitOverBound(err);
    if (overBound) {
      this.forgetWaits(row.outbox_id);
      logger.error("outbox.wait_over_bound", undefined, {
        outbox_id: row.outbox_id,
        op: row.op,
        reason: overBound.reason,
        retry_after_s: overBound.seconds,
        bound_s: SERVER_NAMED_WAIT_BOUND_S,
      });
      await this.parkExhausted(
        row,
        RETRY_AFTER_OVER_BOUND,
        overBound.message,
        `${RETRY_AFTER_OVER_BOUND}: ${overBound.reason} ${overBound.seconds}s`,
      );
      return;
    }
    // A CALL THE APP'S SUSPENSION CUT OFF (`INTERRUPTED`): its deadline passed while no JS
    // ran, so nothing is known of the server (it may hold the write; the same request goes
    // again, as for a timeout). Not an attempt the server spent: due again at once, so the
    // pass after the return sends it once, with a full budget — up to
    // `FREE_INTERRUPTIONS` times per row (`interruptionIsFree`); past them, or when other
    // calls of the attempt reached the server, it is a failed attempt like any timeout
    // below, so a row interrupted at every wake still parks.
    // MUTATION: left to the retry schedule — every suspension spends an attempt and backs off.
    if (this.interruptionIsFree(row, err, sentCalls)) {
      this.forgetWaits(row.outbox_id);
      this.freeInterruptions.set(
        row.outbox_id,
        (this.freeInterruptions.get(row.outbox_id) ?? 0) + 1,
      );
      await this.deps.outbox.deferRetry(row.outbox_id, new Date().toISOString(), INTERRUPTED);
      return;
    }
    // A WAIT (`waitOf`), the same classification the log used: this device has no
    // identity yet, the group's archive key or a recipient's keys are coming, the
    // connection is down, the device is not admitted... Nothing about the row is
    // wrong — it waits, named, without spending an attempt, and the fact it waits
    // for releases it (`releaseWaiting`).
    const wait = waitOf(err, this.waitContextOf(row, sentCalls));
    if (wait) {
      await this.deferWait(row, wait);
      return;
    }
    this.forgetWaits(row.outbox_id);
    // A confirm the server refuses presence for is the local moot rule's word:
    // nothing is owed to that peer, and the row goes.
    if (isMootRefusedConfirm(row, err)) {
      await this.discardMootConfirm(row, err);
      return;
    }
    // A change notice the server refuses while this account is incognito: the local rule's
    // word too (none goes out as device mail under Ghost Trail), so the row goes.
    // MUTATION: not discarded — a notice sealed before Ghost Trail was turned on fails
    //   loudly and raises `outbox_op_failed` for mail nothing depends on.
    if (isMootRefusedChangeNotice(row, err)) {
      await this.discardMootChangeNotice(row, err);
      return;
    }
    if (err instanceof RpcError) {
      // Auth not ready yet (boot race: connection/JWT setup may complete after
      // the first kick fires). Don't pause — nothing else calls resume(), so
      // a single transient AUTH_REQUIRED would freeze the outbox forever.
      // Treat it as retryable: restore PENDING and schedule a retry with
      // backoff. Subsequent flushes succeed once the JWT lands.
      if (err.code === "AUTH_REQUIRED") {
        const delay = this.computeBackoff(row.attempts, err.code, row.op);
        await this.deps.outbox.scheduleRetry(
          row.outbox_id,
          new Date(Date.now() + delay).toISOString(),
          err.code,
        );
        return;
      }

      // A link the gateway refused as one no member would accept. An honest client never builds one, so each is a bug on one side
      // or the other — said loudly. A departure goes again without its link:
      // leaving never waits on the chain. Anything else fails below, visibly.
      if (err.code === "CHAIN_LINK_REFUSED") {
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        logger.error("outbox.chain_link_refused", undefined, {
          outbox_id: row.outbox_id,
          op: row.op,
          reason: typeof reason === "string" ? reason : null,
        });
        if (SIGNED_DEPARTURE_OPS.has(row.op)) {
          const next = afterLinkUnacceptable(JSON.parse(row.payload) as Record<string, unknown>);
          if (next) {
            await this.deps.outbox.requeueWithPayload(row.outbox_id, next, err.code);
            this.kick();
            return;
          }
        }
      }

      // A signed departure whose link lost its position: the server applied
      // nothing. Not a failure of the departure — it is signed again on the head
      // that won and sent again (departureSigning), from the outbox, so an app
      // killed in between still sends it. No attempt spent: the call was
      // refused for the link, which is replaced. Bounded by the re-sign limit,
      // past which it goes unsigned and cannot lose a position again.
      if (err.code === "CONFLICT" && SIGNED_DEPARTURE_OPS.has(row.op)) {
        const next = afterLinkRefused(JSON.parse(row.payload) as Record<string, unknown>);
        if (next) {
          await this.deps.outbox.requeueWithPayload(row.outbox_id, next, err.code);
          logger.info("outbox.departure_resign", {
            outbox_id: row.outbox_id,
            op: row.op,
            signing: next[DEPARTURE_SIGNING_KEY],
          });
          this.kick();
          return;
        }
      }

      // An admission whose link lost its position, or added a current member: the server applied nothing. Signed again — on the head that
      // won, or leaving out the members the signing's own read finds current —
      // and sent again (admissionSigning), from the outbox, so an app killed in
      // between still sends it. No attempt spent: the call was refused for the
      // link, which is replaced. Only THESE conflicts — an approval also answers
      // CONFLICT when there is nothing left to approve, and that one stands.
      const resignReason = err.details?.reason;
      if (
        err.code === "CONFLICT" &&
        (SIGNED_ADMISSION_OPS.has(row.op) || SIGNED_ROLE_OPS.has(row.op)) &&
        typeof resignReason === "string" &&
        ADMISSION_RESIGN_REASONS.has(resignReason)
      ) {
        const next = afterAdmissionLinkRefused(
          JSON.parse(row.payload) as Record<string, unknown>,
          resignReason,
        );
        if (next) {
          await this.deps.outbox.requeueWithPayload(row.outbox_id, next, err.code);
          logger.info("outbox.admission_resign", {
            outbox_id: row.outbox_id,
            op: row.op,
            signing: next[ADMISSION_SIGNING_KEY],
          });
          this.kick();
          return;
        }
      }

      // A chain link of ours that lost its position: the change it carried
      // (a member added or removed) is signed again on the head that won,
      // BEFORE this row is closed — so the intent is never in neither place.
      // The new link is its own row; this one is then refused as usual. A head
      // that could not be read keeps this row, to try again.
      if (err.code === "CONFLICT" && row.op === "group-state.publish") {
        const rebased = await this.deps.rebaseGroupStateLink(
          JSON.parse(row.payload) as Record<string, unknown>,
        );
        logger.info("outbox.group_state_rebase", {
          outbox_id: row.outbox_id,
          outcome: rebased.kind,
          ...(rebased.kind === "nothing" || rebased.kind === "cannot"
            ? { reason: rebased.reason }
            : {}),
        });
        // The device is locked: the account identity that signs the new link opens
        // only unlocked. Not a refusal — the change is signable at
        // the unlock — so the row waits as every HISTORY_LOCKED row does: no attempt
        // spent, released by the vault's unlock, and sent again then (the server
        // refuses the lost link again, and the rebase runs unlocked). Closing it here
        // would run the compensation for a change that was never given up.
        if (rebased.kind === "locked") {
          await this.deferWait(
            row,
            new OutboxWait(
              "group-state rebase waits for the unlock",
              HISTORY_LOCKED_REASON,
              HISTORY_LOCKED_RECHECK_MS,
            ),
          );
          return;
        }
        // An open circuit never reached the server: deferred without spending an
        // attempt, as every op is — a long cold spell must not lose the change.
        if (rebased.kind === "unreachable" && rebased.error instanceof CircuitOpenError) {
          await this.deps.outbox.deferRetry(
            row.outbox_id,
            new Date(Date.now() + 10_000).toISOString(),
            `CONFLICT, rebase deferred: ${rebased.error.code}`,
          );
          return;
        }
        if (rebased.kind === "unreachable" && row.attempts + 1 < this.opts.maxAttempts) {
          const delay = this.computeBackoff(row.attempts, rebased.error.code, row.op);
          await this.deps.outbox.scheduleRetry(
            row.outbox_id,
            new Date(Date.now() + delay).toISOString(),
            `CONFLICT, rebase deferred: ${rebased.error.code}`,
          );
          return;
        }
      }

      // A decision made without knowing another device's later one on the same
      // value: refused for good, and nothing to send again — the
      // server's value stands, and this device is brought to it. Closed as a
      // refusal, said in the log with what it knew, and never told to the user
      // as a failure (useOutboxFailureHandler): what they see becomes what the
      // server holds, decided on their own account's other device or by
      // another admin, which every other device shows too.
      const stale = err.code === "CONFLICT" ? staleWriteOf(err.details) : null;
      if (stale) {
        // An edit refused so goes back to the version the server holds, named — before the row is marked, and before the topic is
        // read: the server's version then lands on a row with no edit over it.
        await this.markMessageFailed(row, EDIT_REFUSED.staleWrite);
        const affected = await this.deps.outbox.markFailed(
          row.outbox_id,
          `${err.code}: ${err.message}`,
        );
        logger.info("outbox.stale_write", {
          outbox_id: row.outbox_id,
          op: row.op,
          topic: stale.topic,
          base_seq: stale.baseSeq,
          server_seq: stale.serverSeq,
          restored: stale.restore !== null,
        });
        this.emitOpFailed(row, err.code, err.message, STALE_WRITE);
        await this.recordTerminalMark(row.outbox_id, row.op, affected);
        // Not awaited: a read of the topic is the network's time, and this pass
        // holds other rows. A failure is said; the topic is read again on its
        // next wake or reconnect, which converges the same way.
        void this.deps.convergeStaleWrite(stale).catch(e =>
          logger.error("outbox.stale_write_converge_failed", e, {
            outbox_id: row.outbox_id,
            op: row.op,
            topic: stale.topic,
          }),
        );
        return;
      }

      // A directory record the server already holds as new: another
      // device published the same form as new, or this device's view lagged. Expected, not a
      // failure: closed as refused, named in the log, and nothing to compensate (the record the
      // server holds is the account's newest).
      if (row.op === "directory.publish" && err.code === "DIRECTORY_RECORD_STALE") {
        const affected = await this.markRefused(row, `${err.code}: ${err.message}`);
        logger.info("directory.publish_stale", { outbox_id: row.outbox_id });
        await this.recordTerminalMark(row.outbox_id, row.op, affected);
        return;
      }

      // An upload job's final answers are `refusalOfUpload`'s alone, asked before this
      // (`settleUploadFailure`): a refusal it does not name final — a claim refused for the
      // session or the device that is no wait, the node's own no — is retried on the schedule
      // below and parked after its attempts, never refused here with the message's files
      // stored and nothing released.
      if (!err.retryable && !isUploadOp(row.op)) {
        // The message is answered for good too: it shows FAILED, with the
        // server's reason, rather than a clock for ever.
        await this.markMessageFailed(
          row,
          row.op === QUEUED_EDIT_OP ? editFailureReasonOfRpc(err) : failureReasonOfRpc(err),
        );
        // Permanent business rejection (CONFLICT, TIER_GATE, VALIDATION_FAILED,
        // NOT_FOUND, AUTH_FORBIDDEN, …) — mark TERMINAL so boot never revives it. This is the once-per-boot doomed-row source.
        // A profile publish settles what goes on in the same transaction (`settleEndedPublish`).
        const refusalReason = (err.details as { reason?: unknown } | undefined)?.reason;
        const affected =
          row.op === PROFILE_PUBLISH_OP
            ? await this.closeEndedPublish(row, `${err.code}: ${err.message}`, {
                kind: "refused",
                reason: typeof refusalReason === "string" ? refusalReason : null,
              })
            : await this.markRefused(row, `${err.code}: ${err.message}`);
        // A permanent business rejection means any optimistic local state this
        // op created will now NEVER sync. Surface it so a compensation handler
        // can roll it back (e.g. a conversation.create-direct rejected by
        // TIER_GATE leaves a dead local DM). Generic event; the
        // per-op decision lives in the handler, not here.
        //
        // BEFORE the diagnostic: compensation is the work, the probe is the
        // observation, and the work must never queue behind being watched.
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        this.emitOpFailed(
          row,
          err.code,
          err.message,
          typeof reason === "string" ? reason : undefined,
        );
        await this.recordTerminalMark(row.outbox_id, row.op, affected);
        await this.restoreFromRefusal(row, err.details);
        return;
      }

      // Retryable but out of attempts. This is JUST as terminal for the local
      // optimistic state as a business rejection — the write will never sync — so
      // it MUST emit outbox_op_failed too. Omitting it here meant a
      // write that died by exhausting its retries (a persistent server/circuit
      // outage) vanished silently: no compensation, no user-facing error.
      if (row.attempts + 1 >= this.opts.maxAttempts) {
        await this.parkExhausted(
          row,
          err.code,
          `max attempts exceeded: ${err.message}`,
          `MAX_ATTEMPTS_EXCEEDED: ${err.code}`,
        );
        return;
      }
      const delay = this.computeBackoff(row.attempts, err.code, row.op);
      await this.deps.outbox.scheduleRetry(
        row.outbox_id,
        new Date(Date.now() + delay).toISOString(),
        err.code,
      );
      return;
    }

    // Unknown error — treat as retryable
    const delay = this.computeBackoff(row.attempts, undefined, row.op);
    const reason = err instanceof Error ? err.message : "UNKNOWN";
    if (row.attempts + 1 >= this.opts.maxAttempts) {
      await this.parkExhausted(row, "MAX_ATTEMPTS", reason, `MAX_ATTEMPTS: ${reason}`);
      return;
    }
    await this.deps.outbox.scheduleRetry(
      row.outbox_id,
      new Date(Date.now() + delay).toISOString(),
      reason,
    );
  }

  /**
   * Ops a user is watching happen.
   *
   * These share the outbox with presence updates, read cursors and key
   * distribution, and until now they shared the retry schedule too — so a send
   * that failed three times inherited a THIRTY MINUTE retry interval, and
   * `clearBackoffForCurrentUser` deliberately refuses to shorten it on
   * reconnect. Observed on testnet: a message sat undelivered for 73 minutes
   * while restart and logout/login could not touch it, showing a clock the whole
   * time. The rule is right for background work and wrong for a bubble on screen.
   */
  private static readonly INTERACTIVE_OPS = new Set<string>([
    "message.create",
    "message.edit",
    "message.delete",
    "message.delete-bulk",
    "message.pin",
    "message.unpin",
    "reaction.add",
    "reaction.remove",
    "attachment.upload-meta",
    // The upload of an attachment a user is watching, and of the avatar
    // they just chose.
    QUEUED_UPLOAD_OP,
    AVATAR_UPLOAD_OP,
  ]);

  /**
   * Interactive retries are capped at 30s. The escalation still exists — it just
   * stops climbing where a person has stopped believing the app is working.
   * Background ops keep the full schedule, including the 30-minute tier, because
   * the anti-hammering reasoning behind it is sound for them.
   */
  private static readonly INTERACTIVE_BACKOFF_CAP_MS = 30_000;

  private computeBackoff(attempts: number, code?: string, op?: string): number {
    const arr = this.opts.backoffMs;
    const idx = Math.min(attempts, arr.length - 1);
    let base = arr[idx];
    if (op && OutboxFlusher.INTERACTIVE_OPS.has(op)) {
      base = Math.min(base, OutboxFlusher.INTERACTIVE_BACKOFF_CAP_MS);
    }
    // ±20% jitter so a fleet of clients doesn't retry in lockstep.
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    // Cost-aware floor: an INVOKE_FAILED means the gateway hung ~15s fetching a
    // cold WASM. Retrying it in 2s wastes another 15s of the
    // single-threaded pipe, starving interactive reads. Never retry such an op
    // faster than 10s — the circuit breaker handles the rest after a few fails.
    const floor = code === "INVOKE_FAILED" ? 10_000 : 0;
    return Math.max(floor, Math.round(base + jitter));
  }
}

/** A drain's wait between two polls, cut short when its caller lets it go. */
function pollWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}
