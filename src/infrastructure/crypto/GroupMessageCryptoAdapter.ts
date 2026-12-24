/**
 * The production `GroupMessageCrypto`: chains, the group state chain, and the
 * fan-out over pairwise sessions.
 *
 * It owns no crypto of its own. Every decision lives in a use case that can be
 * tested without a database — this resolves the group's verified state, the
 * members' pinned trust, and the pairwise sealing, and hands them over.
 *
 * THE GROUP STATE IS RESOLVED ONCE PER OPERATION, NOT CACHED
 *
 * A send binds its key to the chain head, and a distribution is refused by
 * every recipient unless it names the same head. Caching that value would mean
 * sending under a membership that changed while the cache was warm — which is
 * the window a synchronous stop closes. It is cheap: the
 * chain is local rows and a signature check.
 */

import type { ChainVanishProofHolds } from "@/core/use-cases/groupState/chainVanishProof";
import { keyNotOwedTo } from "@/data/repositories/groupMemberVanished";
import type {
  GroupMessageKeyRepository,
  MessageAddressedDeviceRepository,
} from "@/data/repositories/RetryRecordRepositories";
import {
  boundMismatch,
  decodeBoundBody,
  encodeBoundBody,
  messageExpectation,
  unreadableByThisBuild,
  type BoundBody,
  type SessionPlaintext,
  type UnreadableByThisBuild,
} from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { liveDevices } from "@/data/crypto/v2/roster";
import type { ServerClock, ServerTime } from "@/infrastructure/time/ServerClock";
import type { LapsedCopyRechecks } from "./LapsedCopyRechecks";
import { behindAfterRefresh, refreshPeerRoster } from "./directTargets";
import type { ClockObserver } from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import { refuseIfThisDeviceStopped } from "./deviceRemoved";
import { retryOnConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import type { Tx } from "@/infrastructure/db";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import {
  versionOf,
  type MessageRepository,
  type UnopenedMessageRow,
} from "@/data/repositories/MessageRepository";
import type { GroupRoomRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { parseGroupStateChain } from "@/data/crypto/v2/groupStateWire";
import { verifyGroupStateChain, type ChainVerdict } from "@/data/crypto/v2/groupState";
import {
  noteUnreadable,
  noteWrongGroup,
  refreshGroupState,
  type RefreshGroupStateResult,
} from "@/core/use-cases/groupState/refreshGroupState";
import {
  refreshPeerTrust,
  type RefreshPeerTrustResult,
} from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  GROUP_V2_ENCRYPTION_VERSION,
  groupPayloadSender,
  parseGroupPayload,
} from "@/data/crypto/v2/groupEnvelope";
import { openWithMessageKey } from "@/data/crypto/v2/senderKey";
import { decodeGroupMessageKeyAnswer } from "@/data/crypto/v2/retryAnswer";
import {
  ARCHIVE_ENCRYPTION_VERSION,
  archiveKeyIdOf,
  encodeArchivePayload,
  isArchivePayload,
} from "@/data/crypto/v2/archiveEnvelope";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import {
  mintArchiveKeyForState,
  newestWritable,
  sendArchiveMessage,
} from "@/core/use-cases/archive/sendArchiveMessage";
import {
  ARCHIVE_KEY_ID_BYTES,
  openHandedArchiveKey,
  type ArchiveKey,
} from "@/data/crypto/v2/archiveKey";
import { openGroupCard, sealGroupCard } from "@/data/crypto/v2/groupCard";
import {
  ARCHIVE_KEY_LINK_SEALED_BYTES,
  openArchiveKeyLink,
  sealArchiveKeyLink,
} from "@/data/crypto/v2/archiveKeyLink";
import {
  ARCHIVE_KEY_LINK_OP,
  ARCHIVE_KEY_LINK_WRITE_BATCH,
  ARCHIVE_KEY_WALK_MAX_KEYS,
  ARCHIVE_KEY_WALK_QUIET_MS,
  ArchiveKeyLinkWaitingError,
  archiveKeyLinkPairs,
  readArchiveKeyLinks,
  type ArchiveKeyLinkPair,
} from "@/core/use-cases/archive/archiveKeyLinks";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { pullArchiveKeys, type ArchiveShareRow } from "@/core/use-cases/archive/pullArchiveKeys";
import {
  answerArchiveWants,
  type AnswerArchiveWantsDeps,
  type ArchiveDistribution,
} from "@/core/use-cases/archive/answerArchiveWants";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import {
  ARCHIVE_DISTRIBUTE_MAX_ENTRIES,
  type ArchiveHandOverPrepared,
  type ArchiveHandOverRequest,
  type ArchiveHandOverStore,
  type ArchiveHandOverWire,
  type QueuedHandOver,
  handOverStanding,
  listedStanding,
  handOverCovering,
  sealedArchiveHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { newestHeldArchiveKey } from "@/core/use-cases/archive/newestHeldArchiveKey";
import { archiveHoldersOf } from "@/core/use-cases/archive/archiveWantHolders";
import { eraVouchedFor, writableArchiveEras } from "@/core/use-cases/archive/writableArchiveEras";
import {
  openDirectEnvelope,
  type DecryptDirectMessageDeps,
} from "@/core/use-cases/messages/decryptDirectMessage";
import { requireOwnTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import {
  sealReopenedBody,
  writeReopenedRow,
  type SealedReopenedBody,
} from "@/infrastructure/sync/writeReopenedRow";
import { SessionBatch } from "@/data/crypto/v2/sessionBatch";
import type {
  MessageOpenState,
  MessageOpenStateRepository,
} from "@/data/repositories/MessageOpenStateRepository";
import { groupOpenState } from "@/core/use-cases/messages/openVerdict";
import type { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { DEPOSIT_HANDOVER } from "@/core/use-cases/groups/owedSenderKeyDevices";
import type { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import type { MessageBody } from "@/data/crypto/v2/messageBody";
import { SEALED_MESSAGE_PREFIX } from "@/data/crypto/v2/secretStore";
import { generateUUID } from "@/shared/uuid";
import { logger } from "@/infrastructure/logger";
import type { Relation } from "@/infrastructure/delivery/planeOf";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import type { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { SendGroupMessageResult } from "@/core/use-cases/groups/sendGroupMessage";
import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import {
  type DistributeSenderKeyResult,
  type MemberTrust,
  type ProfileGrantOffer,
  type SealedToDevices,
} from "@/core/use-cases/groups/distributeSenderKey";
import type { GrantOut } from "@/data/repositories/ProfileKeyRepository";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import type { DirectMessageCrypto } from "./DirectMessageCrypto";
import { CRYPTO_MODEL_NOT_STORED } from "./cryptoModelOf";
import { fetchKeyMailbox } from "@/core/use-cases/groups/fetchKeyMailbox";
import {
  ARCHIVE_KEYS_COLLECTED,
  type CardSealingKey,
  type MemberCardOpened,
  type DistributionOutbox,
  GroupStateUnsendableError,
  SealNeedsNetworkError,
  type GroupEncryptResult,
  type GroupMessageCrypto,
  type GroupOpenResult,
} from "./GroupMessageCrypto";
import { heldSendLanes, inSessionSendLanes } from "@/data/crypto/v2/sessionSendLane";

/** This device's standing as the server keys a device-scoped request on it (`ownDeviceRegistration`). */
export type OwnDeviceRegistration =
  "registered" | "pending" | "refused" | "removed" | "displaced" | "lapsed" | "vanished";

interface GroupMessageCryptoConfig {
  selfUserId: string;
  /**
   * The profile grant to hand one device with a sender key,
   * or null; and where a received one is stored. Both are the profile
   * distribution's; absent where there is none.
   */
  profileGrantFor?: (target: {
    userId: string;
    deviceId: string;
  }) => Promise<ProfileGrantOffer | null>;
  /** The G2 grants a send sealed, recorded in the transaction that commits it. */
  recordProfileGrants?: (grants: readonly GrantOut[], tx: Tx) => Promise<void>;
  onProfileGrant?: (
    bytes: Uint8Array,
    session: { userId: string; deviceId: string },
    tx: Tx,
    selfDeviceId: string,
  ) => Promise<{ after: () => void }>;
  /**
   * This account's own card hand-over for a newcomer it admits, or null when this
   * device holds no profile key. Rides the archive-key share an admission seals;
   * absent where there is no profile distribution.
   */
  cardForAdmission?: () => Promise<{ bytes: Uint8Array; epoch: number } | null>;
  /**
   * A card hand-over that rode an accepted archive-key share: stored in the
   * transaction that stores the key, judged by the session that carried it. A
   * refused card costs no key.
   */
  onCardHandover?: (
    bytes: Uint8Array,
    session: { userId: string; deviceId: string },
    tx: Tx,
  ) => Promise<{ after: () => void }>;
  /**
   * This account's card key now, for a message or an edit this device seals into a
   * public group's archive (`ProfileDistribution.ownCardKey`); null while it holds
   * no profile root. Absent where there is no profile distribution.
   */
  ownCardKey?: () => Promise<{ epoch: number; key: Uint8Array } | null>;
  /**
   * The card key a message carried, handed over in the transaction that writes the
   * reopened row, as the key of the account that message was proved to come from.
   * It never throws: a key that could not be stored costs no message.
   */
  onMessageCardKey?: (
    senderUserId: string,
    key: { epoch: number; key: Uint8Array },
    tx: Tx,
  ) => Promise<void>;
  /** Server time: a device lapsed by it is handed no key. */
  /** Judging time, and where a roster fetch's server clock is measured. */
  serverTime: Pick<ServerTime, "nowMs"> & ClockObserver & Pick<ServerClock, "measured">;
  /** Once per listed lapse, a stored copy is read again before it is believed. */
  lapsedRechecks: LapsedCopyRechecks;
  selfDeviceId: string;
  /**
   * Is this device a device of its account yet? Its registration
   * arrives with its admission — genesis, an approval, a recovery — and every
   * key request (sender-key shares, archive wants and shares) is made in the
   * device's name and refused until then, so a reconcile before it is a round
   * trip that cannot succeed and is not retried. Admission re-runs them
   * (`own_device_registered`).
   *
   * Four answers, not two: "pending" heals on its own; "refused" (its join
   * request was denied) never does; "removed" is a device its account took off
   * since (own-roster review) — and the log about the stuck groups must say
   * which.
   */
  ownDeviceRegistration: () => Promise<OwnDeviceRegistration>;
  selfAccountPublicKey: Uint8Array;
  wrapKey: Uint8Array;
  /**
   * This install's salt. Carried here because the PULL opens bootstrap
   * envelopes, and a session born from one needs the same salt every other
   * session on this device has — an empty one would make the group path mint
   * chains that differ from the message path's for no reason anyone could
   * later explain.
   */
  installSalt: Uint8Array;
  rpc: Pick<RpcClient, "invoke">;
  /**
   * For the chain fetch, which writes what it verified in its own transaction.
   * `writeActivity` is the write lane's gauge (`LocalDb.writeActivity`): the
   * archive reopen reports the turns that ran ahead of its own from it, and
   * `null` when a handle has none (never 0: an absent measurement).
   */
  db: {
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
    writeActivity?: () => { completed: number; active: boolean };
  };
  groupState: GroupStateRepository;
  /** How a succession in a public group's chain is judged (`chainVanishProofHolds`). */
  vanishProofHolds?: ChainVanishProofHolds;
  peerTrust: PeerTrustRepository;
  /** The cumulative revoked-id set of every verified roster chain. */
  rosterRevokedIds: RosterRevokedIdRepository;
  /** Our own roster: this account is a member like any other. */
  ownRoster: OwnRosterRepository;
  /** Re-read this account's own roster and record it. Rejects if it did not happen. */
  refreshOwnRoster: () => Promise<void>;
  /** Judges the device that started a handshake with us. */
  authenticateInitiator: DecryptDirectMessageDeps["authenticateInitiator"];
  /** Judges the device an established session belongs to. */
  judgeSendingDevice: DecryptDirectMessageDeps["judgeSendingDevice"];
  /**
   * Where a share from a sender this device cannot judge yet waits: the pull
   * is re-run once that sender's roster has been refreshed.
   */
  senderTrust: Pick<SenderTrustRefresher, "after" | "request">;
  /** Resolves a room to the group whose chain authorises it. */
  /**
   * `listForGroup` as well as `getParentGroupId`: a member admitted to a group
   * is admitted to its rooms, so the key they are owed at that moment is one
   * per room, not one for the group alone.
   */
  rooms: Pick<GroupRoomRepository, "getParentGroupId" | "listForGroup">;
  /** Where the messages waiting on a key live, so a late key can rescue them. */
  messages: Pick<MessageRepository, "listAwaitingGroupKey" | "replaceContent" | "findVersionById">;
  /** Where a reopened message's attachment keys are written (`writeReopenedRow`). */
  attachments: AttachmentRepository;
  /** "Opened", said for each row a reopen opens (`writeReopenedRow`). */
  /** The chain key of each group message this device authored. */
  groupMessageKeys: Pick<GroupMessageKeyRepository, "save">;
  /** Who a version was meant for, written when a reopen opens it. */
  addressedDevices: Pick<MessageAddressedDeviceRepository, "record">;
  /** Why a waiting row is still shut, for the screen (migration 0060). */
  openState: Pick<MessageOpenStateRepository, "clear" | "record" | "statesFor">;
  /**
   * A reconcile — the key pull and the reopen after it — finished for a
   * conversation; `startedAtIso` is when it began. What waited in it from
   * before then is now as open as a pull will make it.
   */
  noteKeysPulled: (conversationId: string, startedAtIso: string) => Promise<void>;
  /**
   * The same fact for a public (archive) group, written IN the transaction that
   * settles the last share its pull was served (or alone, for an empty
   * mailbox): every share opened and stored, or refused for good. `startedAtIso`
   * is when that pull began, before its fetch, as for a private group.
   */
  noteKeysPulledIn: (conversationId: string, startedAtIso: string, tx: Tx) => Promise<void>;
  /** Which devices hold which of our sender keys, and through which session. */
  senderKeyRecipients: SenderKeyRecipientRepository;
  prekeySecrets: DevicePrekeySecretRepository;
  sessions: RatchetSessionStore;
  senderKeys: SenderKeyStore;
  /** The pairwise layer, for sealing distributions and for our own row's seal. */
  direct: DirectMessageCrypto;
  /** Fresh chain key and signing seed, behind the RNG health check. */
  freshChainMaterial: () => { chainKey: Uint8Array; signingSeed: Uint8Array };
  /** Seals bytes into each target device's pairwise session. */
  sealTo: (
    targets: RatchetTarget[],
    /**
     * Labelled (`boundPlaintext`) by the use case that made it, under the suite
     * of each session it is sealed in (`SessionPlaintext`).
     */
    plaintext: SessionPlaintext,
    nowIso: string,
    nowMs: number,
  ) => Promise<SealedToDevices>;
  /**
   * What this device holds with another account (`relationOf`): the one
   * decider. A hand-over sets aside a member it holds no relation with before any of
   * its keys is read or sealed to: nothing of that account may be asked.
   */
  relationOf: (userId: string) => Promise<Relation>;

  // --- The archive path (public groups). ------------------------------------
  //
  // Held HERE rather than in a second adapter, because a second one would need
  // the same chain, the same trust and the same sealing — three copies of the
  // membership question, which is the one question this codebase cannot afford
  // to answer twice.

  /** Where this device's archive keys live. */
  archiveKeys: ArchiveKeyRepository;
  /**
   * Which bargain a conversation was created under (migration 0050).
   *
   * Read per send rather than cached: it is fixed at creation, but this device
   * may learn it a moment after its own optimistic row exists, and a cache
   * warmed before the server answered would send the wrong format for the life
   * of the process.
   */
  cryptoModelFor: (conversationId: string) => Promise<string>;
  /**
   * Ed25519 secret of this ACCOUNT — every archive message is signed with it.
   *
   * See `archiveKey.ts` for why the account and not the device: a shared key
   * can carry no per-sender signing key, so the signer has to be one the reader
   * already holds, and the account anchor is pinned locally and bound into the
   * membership chain.
   *
   * Unsealed at each send (the account identity's secret is
   * sealed under the history key, `accountIdentityStore.ts`), never held by the
   * config: a fresh copy the caller zeroes after the signature. Throws
   * `AccountIdentityLockedError` (a `HistoryLockedError`) while the device is
   * locked, which the outbox holds as a wait.
   */
  accountSigningSecretKey: () => Promise<Uint8Array>;
  /** Random bytes behind the RNG health check. */
  freshBytes: (length: number) => Uint8Array;
  /** Seal / open key material for storage; the wrap key lives behind these. */
  sealKeyBytes: (key: Uint8Array) => string;
  openKeyBytes: (sealed: string) => Uint8Array;
  /**
   * Ed25519 public key of a member's ACCOUNT, pinned locally.
   *
   * Local by contract: `open` runs inside the transaction that advances the
   * cursor, and a key fetched there would be both a deadlock and a key the
   * server chose.
   */
  signerPublicKey: (userId: string) => Promise<Uint8Array | null>;
  /**
   * Announces keys this device just collected, at once, so a
   * hand-over waiting for one goes now. Not a transaction event: during a
   * catch-up the emitter holds those back and drops their payload, and this
   * one means nothing without its conversation.
   */
  emitter: Pick<ChangeEmitter, "emitImmediate">;
  /**
   * Whether this device has stored any archive message of the conversation —
   * what tells "no key here yet" (wait for it) from "nothing was ever written
   * there" (nothing is owed) for a hand-over.
   */
  archiveMessagesExist: (conversationId: string) => Promise<boolean>;
  /**
   * The key hand-over rows of a conversation still to go: what the
   * reconcile reads so it does not seal a key a queued row is about to send.
   */
  queuedHandOvers: (conversationId: string) => Promise<QueuedHandOver[]>;
  /**
   * Make these queued hand-over rows due now and wake the outbox:
   * the reconcile leaves a want to a row, so that row must not sit out a
   * backoff or a park while its asker waits. Resolves with the rows it moved.
   */
  wakeHandOvers: (outboxIds: readonly string[]) => Promise<number>;
  /**
   * Whether this account's hand-over to its own device `deviceId` is still to carry its keys:
   * the device is owed its hand-over, or an `archive.keys` row to it is unsent. A want of that
   * device is left to the package then, never sealed one key at a time.
   */
  ownHandOverPending: (deviceId: string) => Promise<boolean>;
}

export class GroupMessageCryptoAdapter implements GroupMessageCrypto {
  constructor(private readonly load: () => Promise<GroupMessageCryptoConfig>) {}

  private resolved: Promise<GroupMessageCryptoConfig> | null = null;

  private config(): Promise<GroupMessageCryptoConfig> {
    if (!this.resolved) {
      this.resolved = this.load().catch(err => {
        this.resolved = null;
        throw err;
      });
    }
    return this.resolved;
  }

  /**
   * Chains this device knows it is behind on — by conversation OWNER id.
   *
   * The author of a link is the one device guaranteed not to hold it:
   * `appendGroupStateLink` enqueues without storing, and `chainFor` fetches
   * only when the local chain fails to verify, which a valid prefix never does.
   * So an admin who re-added a member kept sending under the key bound to the
   * head BEFORE the re-add — never minting for the new membership, never
   * distributing to the member they had just let back in. The member joined at
   * a head the admin's device had written and did not have.
   */
  private readonly staleChains = new Set<string>();

  /**
   * Chains the gateway served two histories for (`forked`), by owner, with the
   * position. Held for the session and never cleared by a later answer: a
   * gateway that equivocated once has said what it is. While held, `chainFor`
   * answers `forked`, so nothing is signed or sealed on either history.
   */
  private readonly forkedChains = new Map<string, number>();

  /**
   * ORDER, NOT TIME. One counter, stepped by every stale
   * mark and every chain fetch's start, so "this fetch began after that mark"
   * is a strict comparison with no tie: a millisecond clock let a fetch that
   * began the same instant before a mark pass for one that began after it.
   */
  private chainClock = 0;

  /** The step at which each chain was last marked stale. */
  private readonly staleMarkedAt = new Map<string, number>();

  /** The chain fetch in flight per owner, while it is in flight and no longer. */
  private readonly chainFetches = new Map<
    string,
    { step: number; startedAt: number; promise: ReturnType<typeof refreshGroupState> }
  >();

  markChainStale(conversationId: string): void {
    this.staleChains.add(conversationId);
    this.staleMarkedAt.set(conversationId, ++this.chainClock);
  }

  /**
   * The conversation was erased from this device: what was held in memory about
   * its chain goes with it. A fork recorded for it would otherwise outlive the
   * rows it was found against, and a group rejoined in the same session would
   * stay refused until a restart, though its chain is fetched afresh.
   */
  forgetChain(conversationId: string): void {
    this.forkedChains.delete(conversationId);
    this.staleChains.delete(conversationId);
    // A fetch still in flight from before the erase read the old membership:
    // it finishes unjoined, and nothing after this may join it.
    this.chainFetches.delete(conversationId);
    this.staleMarkedAt.set(conversationId, ++this.chainClock);
  }

  /**
   * Devices that told us our sealed envelopes do not open for them, per
   * conversation, waiting for that conversation's next reconcile to drop the
   * session and re-handshake.
   *
   * Held here rather than plumbed through the reconcile queue because deciding
   * whether a report is OURS needs `selfUserId`, which lives behind the same
   * async config this class already owns. The queue coalesces conversation ids
   * and should keep doing exactly that.
   */
  private readonly unopenableReports = new Map<string, Map<string, string>>();

  /**
   * The group's members as the server served them with the chain this device
   * last fetched, per chain owner — null when the server did not say. What a
   * hand-over reads to tell a member who left from one whose admitting link has
   * not landed yet. Only ever as fresh as the last fetch, and the
   * hand-over reads it straight after one.
   *
   * Kept from the fetch that STARTED last, not the one that finished last: a
   * fetch begun before an admission landed can finish after the one the
   * hand-over just made, and its older list would read the newcomer as gone.
   */
  private readonly servedMembersByChain = new Map<
    string,
    {
      startedAt: number;
      members: RefreshGroupStateResult["servedMembers"];
      /** The verified head served with them; null when the answer verified none. */
      head: Uint8Array | null;
    }
  >();

  private noteServedMembers(
    chainOwner: string,
    startedAt: number,
    served: Pick<RefreshGroupStateResult, "servedMembers" | "verdict">,
  ): void {
    const held = this.servedMembersByChain.get(chainOwner);
    if (held && held.startedAt > startedAt) return;
    this.servedMembersByChain.set(chainOwner, {
      startedAt,
      members: served.servedMembers,
      head: served.verdict.kind === "verified" ? served.verdict.head : null,
    });
  }

  async mintArchiveKeyForGroup(
    conversationId: string,
    genesisStateHash: Uint8Array,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    const config = await this.config();
    const key = await mintArchiveKeyForState(
      { conversationId, groupStateHash: genesisStateHash, nowIso },
      { keys: config.archiveKeys, sealKey: config.sealKeyBytes, freshBytes: config.freshBytes },
      tx,
    );
    logger.info("archiveCrypto.minted_at_create", {
      conversationId,
      keyId: toBase64(key.keyId).slice(0, 8),
      head: toBase64(genesisStateHash).slice(0, 8),
    });
  }

  async prepareArchiveHandOver(
    input: { conversationId: string; request: ArchiveHandOverRequest },
    store: ArchiveHandOverStore,
  ): Promise<ArchiveHandOverPrepared> {
    const config = await this.config();
    const { conversationId, request } = input;
    // WHERE THE TIME GOES, per step and summed over every attempt. A hand-over
    // that took 25 s of a phone's background window on a device test had no
    // way to say which step it spent them in — the chain, the member's roster,
    // the sessions, or waiting for the database. Logged whatever the outcome,
    // including a throw, which is its own outcome and says so.
    const started = Date.now();
    const timing: HandOverTiming = {
      chain_ms: 0,
      keys_ms: 0,
      trust_ms: 0,
      lane_wait_ms: 0,
      seal_ms: 0,
      commit_ms: 0,
      seal_load_ms: 0,
      seal_handshake_ms: 0,
      seal_crypto_ms: 0,
      handshakes: 0,
      ratchets: 0,
      seal_split_known: true,
      commit_wait_ms: 0,
      raise_ms: 0,
    };
    // Every chain read the attempts made — parts of chain_ms.
    const chainTiming = newChainTiming();
    let attempts = 0;
    let outcome = "threw";
    try {
      // A send that stepped a session this sealing loaded wins, and this starts
      // over from the state it left — the sealing and the row's envelopes are
      // one transaction, so the attempt that lost stored nothing.
      const prepared = await retryOnConcurrentStateWrite(
        () => {
          attempts += 1;
          return this.prepareArchiveHandOverOnce(
            conversationId,
            request,
            store,
            config,
            timing,
            chainTiming,
          );
        },
        (err, attempt) =>
          logger.info("archiveCrypto.handover_retried", {
            conversationId,
            attempt,
            reason: err.message,
          }),
      );
      outcome = prepared.kind === "send" ? "sealed" : `${prepared.kind}:${prepared.reason}`;
      return prepared;
    } finally {
      logger.info("archiveCrypto.handover_timing", {
        conversationId,
        outcome,
        attempts,
        total_ms: Date.now() - started,
        ...timing,
        ...chainTimingFields(chainTiming),
        // Not measured is not zero: a sealer that gave no timing leaves the
        // split unknown, and each part says so on its own.
        ...(timing.seal_split_known
          ? {}
          : {
              seal_load_ms: null,
              seal_handshake_ms: null,
              seal_crypto_ms: null,
              handshakes: null,
              ratchets: null,
            }),
      });
    }
  }

  private async prepareArchiveHandOverOnce(
    conversationId: string,
    request: ArchiveHandOverRequest,
    store: ArchiveHandOverStore,
    config: GroupMessageCryptoConfig,
    timing: HandOverTiming,
    chainTiming: ChainTiming,
  ): Promise<ArchiveHandOverPrepared> {
    // Time is charged to the step that was running when it ended — finished,
    // returned early, or threw. Charging only on a step's normal end reported
    // 0 for the step a wait or a timeout left from, which is exactly the
    // attempt whose time needs explaining.
    let step: HandOverStep = "chain_ms";
    let mark = Date.now();
    const charge = () => {
      const now = Date.now();
      timing[step] += now - mark;
      mark = now;
    };
    try {
      return await this.prepareArchiveHandOverSteps(
        conversationId,
        request,
        store,
        config,
        next => {
          charge();
          step = next;
        },
        timing,
        chainTiming,
      );
    } finally {
      charge();
    }
  }

  private async prepareArchiveHandOverSteps(
    conversationId: string,
    request: ArchiveHandOverRequest,
    store: ArchiveHandOverStore,
    config: GroupMessageCryptoConfig,
    enter: (step: HandOverStep) => void,
    timing: HandOverTiming,
    chainTiming: ChainTiming,
  ): Promise<ArchiveHandOverPrepared> {
    let chain = await this.chainFor(conversationId, config, { timing: chainTiming });
    if (chain.kind !== "verified") return { kind: "wait", reason: "chain-unverified" };
    const inHead = (verdict: { members: ReadonlyArray<{ userId: string }> }) =>
      request.user_ids.every(id => verdict.members.some(m => m.userId === id));
    if (!inHead(chain)) {
      // The link admitting them may be one this device has not read yet — the
      // admitting device itself is the one sure not to hold it before it reads
      // the head back. Read it, then decide.
      const refreshed = await this.chainFor(conversationId, config, {
        refresh: true,
        timing: chainTiming,
      });
      if (refreshed.kind !== "verified") return { kind: "wait", reason: "chain-unverified" };
      chain = refreshed;
    }
    const chainOwner = (await config.rooms.getParentGroupId(conversationId)) ?? conversationId;
    // A LISTED MEMBER THE SERVER REPORTS GONE is owed nothing — judged only on a
    // membership served with this very head (`listedStanding`). Served with
    // another, the chain is read again first, once.
    const listed = () => this.servedMembersByChain.get(chainOwner) ?? null;
    const before = chain;
    if (request.user_ids.some(id => listedStanding(before, listed(), id) === "recheck")) {
      const refreshed = await this.chainFor(conversationId, config, {
        refresh: true,
        timing: chainTiming,
      });
      if (refreshed.kind !== "verified") return { kind: "wait", reason: "chain-unverified" };
      chain = refreshed;
    }
    enter("keys_ms");
    // EVERY RECIPIENT'S STANDING, apart: some of them are owed (`members`), some
    // are owed nothing (`owedNothing`) and some cannot be sealed to YET
    // (`later`). The row sends to the first and queues the third as a row of
    // its own, so one member whose roster is behind holds nobody back; the
    // second are dropped, with their reason named in the log.
    const served = this.servedMembersByChain.get(chainOwner)?.members ?? null;
    const members: string[] = [];
    const owedNothing: {
      userId: string;
      reason: Extract<ArchiveHandOverPrepared, { kind: "moot" }>["reason"];
    }[] = [];
    const later: {
      userId: string;
      reason: Extract<ArchiveHandOverPrepared, { kind: "wait" }>["reason"];
    }[] = [];
    // A member whose vanish this device VERIFIED (globally or for this group) is
    // owed no key, whatever the chain still names (`keyNotOwedTo`, the sealer's
    // own rule): left in a row, it kept that row waiting for good on keys no one
    // will serve again.
    const vanished = await config.db.runInTransaction(tx =>
      keyNotOwedTo(tx, conversationId, request.user_ids),
    );
    for (const userId of request.user_ids) {
      // MUTATION: the verified vanish not asked — a vanished member's row waits for ever.
      if (vanished.has(userId)) {
        owedNothing.push({ userId, reason: "vanished" });
        continue;
      }
      // MUTATION: the listed-but-gone check skipped — the key reaches someone
      // whose departure no manager has closed yet.
      if (listedStanding(chain, listed(), userId) === "left") {
        owedNothing.push({ userId, reason: "left" });
        continue;
      }
      // What the server served with the chain just fetched; never fetched
      // here means nothing to go on, which is `membership-unknown`.
      const standing = handOverStanding(chain, served, userId);
      if (standing === "member") members.push(userId);
      else if (standing === "left") owedNothing.push({ userId, reason: "left" });
      else later.push({ userId, reason: standing });
    }
    // Nobody is sealable: the row waits for the first thing it waits for, or is
    // removed when nothing is owed to anyone.
    // A wait some fact releases is named before `keys-not-served`, which no fact
    // releases: the row is woken by the first, not left to the slow
    // recheck of the second.
    // MUTATION: `later[0]` taken as it comes — a row behind a roster waits out the recheck.
    const noOneReady = (): ArchiveHandOverPrepared => {
      const released = later.find(w => w.reason !== "keys-not-served") ?? later[0];
      return released
        ? { kind: "wait", reason: released.reason }
        : { kind: "moot", reason: owedNothing[0].reason };
    };
    if (members.length === 0) return noOneReady();

    // The key a send MINTED is the one it owes, named by its row; an admission
    // owes the newest it holds. A named key that is not held is `no-key-held`,
    // never swapped for another: the message written under it would stay shut.
    const keyId = request.minted_key_id
      ? (await config.archiveKeys.find(conversationId, request.minted_key_id))
        ? request.minted_key_id
        : null
      : newestHeldArchiveKey(
          await config.archiveKeys.listForConversation(conversationId),
          chain.hashes.map(toBase64),
        );
    if (!keyId) {
      if (request.minted_key_id) return { kind: "wait", reason: "no-key-held" };
      // Nothing was ever written there that this device has seen: no key exists
      // to be owed, and the first send mints one the newcomer asks for like
      // anyone else. Written, but no key here yet: it is on its way to this
      // device (a hand-over of its own), and this row goes when it lands.
      return (await config.archiveMessagesExist(conversationId))
        ? { kind: "wait", reason: "no-key-held" }
        : { kind: "moot", reason: "nothing-written" };
    }
    enter("trust_ms");

    // What the server takes in one call. A member's devices go together, so the
    // bound is applied to whole members; the rest are a row of their own. A
    // member alone is never over it: a roster holds at most
    // MAX_DEVICES_PER_ACCOUNT devices (the chain rule), which `fanout-bounds`
    // pins at or below the bound.
    //
    // AND NO TRUST IS READ FOR A MEMBER THIS ROW CANNOT TAKE (decision
    // A public group of 1024 members). Every member's trust used to be read
    // and the bound applied after: a key owed to 1024 members at five devices is
    // 52 rows, each reading the trust of every member still left — about 26,700
    // reads for 1024 members. Once fewer than a roster's most devices are free,
    // the members not yet read go to the next row unread: each member is read
    // about once, and a row leaves at most MAX_DEVICES_PER_ACCOUNT - 1 places.
    const chosen: { userId: string; devices: string[] }[] = [];
    const overBound: string[] = [];
    let chosenDevices = 0;
    // ONE MEMBER'S ROSTER FETCH THAT FAILED FAILS THAT MEMBER, NOT THE ROW. It threw out of the loop, and the row — every other member
    // with it — went to backoff for one roster the server did not serve. The
    // member is left over, a row of its own, under its reason; the others are
    // sealed. Kept: when nobody is sealable the first failure is thrown as it
    // came, so the outbox decides from its type as before (an RpcError that left
    // nothing sent spends no attempt).
    //
    // A MEMBER WHOSE KEYS ARE NOT SERVED TO THIS DEVICE IS SET ASIDE, NOT THROWN. A newly linked Pixel minted a key in a public group whose
    // head still named an account that had vanished before the server purged
    // vanished members; the Pixel held no relation with it, so its keys were never
    // asked (`NoSharedConversationError`, `no-relation`) — and that one member
    // threw the whole row on every attempt: nobody got the key, and every other
    // member's phone held the message unopened. Not a failed fetch: an ANSWER
    // ("you may not see it"), final until a relation appears. Its own wait,
    // `keys-not-served`, never folded into `roster-unfetched`; the others are sealed.
    const unfetched: unknown[] = [];
    const notServed = (userId: string, reason: string) => {
      later.push({ userId, reason: "keys-not-served" });
      logger.info("archiveCrypto.handover_keys_not_served", { conversationId, userId, reason });
    };
    for (const userId of members) {
      if (
        chosen.length > 0 &&
        ARCHIVE_DISTRIBUTE_MAX_ENTRIES - chosenDevices < MAX_DEVICES_PER_ACCOUNT
      ) {
        overBound.push(userId);
        continue;
      }
      // Asked before any of its keys is read: with no relation nothing of it may be
      // asked, and a roster held from before would be sealed to through a prekey
      // read that refuses the whole sealing.
      // MUTATION: the relation not asked — the Pixel's row throws for everyone.
      if ((await config.relationOf(userId)) === "none") {
        notServed(userId, "no-relation");
        continue;
      }
      const outcome = await this.memberTrustOutcome(userId, config, { fetchFailure: "report" });
      if (outcome.kind === "unfetched") {
        // MUTATION: the refusal read as a failed fetch — thrown when nobody else is sealable.
        if (outcome.error instanceof NoSharedConversationError) {
          notServed(userId, outcome.error.reason);
          continue;
        }
        unfetched.push(outcome.error);
        later.push({ userId, reason: "roster-unfetched" });
        continue;
      }
      // A roster still behind what the server announced is not "no devices": the
      // member may well have some, and a moot answer would remove them for
      // good. They wait for the roster to catch up.
      if (outcome.kind === "behind") {
        later.push({ userId, reason: "roster-behind" });
        continue;
      }
      const trust = outcome.kind === "trust" ? outcome.trust : null;
      const listed = (trust?.roster.devices ?? []).filter(d => d.deviceId !== config.selfDeviceId);
      if (listed.length === 0) {
        owedNothing.push({ userId, reason: "no-devices" });
        continue;
      }
      // Only devices still valid: every one lapsed is its own fact,
      // never "unreachable" — nothing is sealed to it, and it asks if it returns.
      const live = liveDevices({ devices: listed }, config.serverTime.nowMs()).map(d => d.deviceId);
      if (live.length === 0) {
        owedNothing.push({ userId, reason: "devices-lapsed" });
        continue;
      }
      if (chosen.length > 0 && chosenDevices + live.length > ARCHIVE_DISTRIBUTE_MAX_ENTRIES) {
        overBound.push(userId);
        continue;
      }
      chosen.push({ userId, devices: live });
      chosenDevices += live.length;
    }
    if (chosen.length === 0) {
      if (unfetched.length > 0) throw unfetched[0];
      return noOneReady();
    }
    enter("seal_ms");
    // EVERY CHOSEN DEVICE'S SEND LANE, from the seals to the raise after the commit below:
    // the sessions are committed together, after every key is sealed, so the lanes span all of
    // it. A device set aside on the way is only released late. Never entered again inside
    // (`heldSendLanes`).
    // MUTATION: no lane — a hand-over and a deposit seal commit a gap of two.
    const laneDevices = chosen.flatMap(member =>
      member.devices.map(deviceId => ({ userId: member.userId, deviceId })),
    );
    // The wait for them is its own step: `seal_ms` is the sealing alone.
    enter("lane_wait_ms");
    return inSessionSendLanes(
      config.selfUserId,
      laneDevices,
      async (): Promise<ArchiveHandOverPrepared> => {
        enter("seal_ms");
        // THE SAME GATE AND THE SAME SEALING AS AN ANSWER TO A WANT, on purpose: a
        // second way of deciding who may hold the key would be a second place to
        // decide it wrongly. Captured rather than committed and uploaded as it
        // goes — this is one key, and its sessions are committed below with the
        // row that will send its envelopes.
        let sessions: Parameters<AnswerArchiveWantsDeps["commitSealed"]>[0] = [];
        let distribution: ArchiveDistribution | null = null;
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();
        // THE ADMITTING MEMBER'S OWN CARD RIDES THE GROUP'S KEY. The newcomer was
        // handed the key and no name: the member who let it in stayed a placeholder
        // until that member's phone ran again. Only an admission's row, and only the
        // group's (a room's row follows it and would hand the same card again); a
        // minted key goes to every member, who are not owed this device's card by
        // that send.
        // MUTATION: offered on every row — a send that mints a key mails this
        //   account's card to the whole group unasked.
        const card =
          !request.minted_key_id && chainOwner === conversationId
            ? ((await config.cardForAdmission?.()) ?? null)
            : null;
        const sealChosen = () =>
          answerArchiveWants(
            {
              conversationId,
              ...(card ? { card: card.bytes } : {}),
              wants: chosen.flatMap(member =>
                member.devices.map(deviceId => ({
                  conversationId,
                  keyId,
                  requesterDeviceId: deviceId,
                  requesterUserId: member.userId,
                })),
              ),
              chain,
            },
            {
              selfUserId: config.selfUserId,
              selfDeviceId: config.selfDeviceId,
              nowMs: () => config.serverTime.nowMs(),
              keyFor: async wanted => {
                const row = await config.archiveKeys.find(conversationId, wanted);
                return row
                  ? {
                      key: config.openKeyBytes(row.sealed_key),
                      groupStateHash: row.group_state_hash,
                    }
                  : null;
              },
              sealTo: async (targets, plaintext) => {
                const sealedNow = await config.sealTo(targets, plaintext, nowIso, nowMs);
                // Parts of seal_ms, not added to it. A sealer that does not measure
                // leaves the split unknown — never a zero that reads as measured.
                if (sealedNow.timing) {
                  timing.seal_load_ms += sealedNow.timing.load_ms;
                  timing.seal_handshake_ms += sealedNow.timing.handshake_ms;
                  timing.seal_crypto_ms += sealedNow.timing.crypto_ms;
                  timing.handshakes += sealedNow.timing.handshakes;
                  timing.ratchets += sealedNow.timing.ratchets;
                } else {
                  timing.seal_split_known = false;
                }
                return sealedNow;
              },
              commitSealed: async sealed => {
                sessions = sealed;
              },
              // Held already: this whole sealing, its commit and its raise run in the chosen
              // devices' lanes (below). Entered again here, it would wait for itself.
              // MUTATION: `inSessionSendLanes` — the hand-over waits on its own lanes for ever.
              inSendLanes: heldSendLanes,
              upload: async sealed => {
                distribution = sealed;
              },
              trustFor: id => this.trustFor(id, config),
              newShareId: () => generateUUID(),
            },
          );
        // A member the SERVER refuses to serve keys of at the sealing (a prekey read
        // answered `no_shared_conversation`) refuses the whole sealing: nothing was
        // committed or kept, so it is set aside by name and the others are sealed
        // again without it. Each round removes one member, so it ends.
        let result: Awaited<ReturnType<typeof answerArchiveWants>>;
        for (;;) {
          try {
            result = await sealChosen();
            break;
          } catch (err) {
            const at =
              err instanceof NoSharedConversationError
                ? chosen.findIndex(m => m.userId === err.peerUserId)
                : -1;
            if (at < 0) throw err;
            // MUTATION: rethrown — one member's refusal keeps the key from everyone.
            notServed(chosen[at].userId, (err as NoSharedConversationError).reason);
            chosen.splice(at, 1);
            sessions = [];
            distribution = null;
            if (chosen.length === 0) return noOneReady();
          }
        }
        enter("commit_ms");
        const sealed = distribution as ArchiveDistribution | null;
        if (!sealed) {
          // Every device refused a session (no prekeys yet): they may publish some.
          return { kind: "wait", reason: "unreachable" };
        }

        const wire: ArchiveHandOverWire = {
          conversation_id: conversationId,
          key_id: sealed.keyId,
          entries: sealed.entries.map(e => ({
            recipient_device_id: e.recipientDeviceId,
            share_id: e.shareId,
            sealed_share: e.sealedShare,
          })),
        };
        // A member none of whose devices took a session is not covered by this
        // sealing: it is the next row's, and its devices ask for the key
        // themselves in the meantime. A device of a covered member that refused one
        // is named (`unreachable`) and asks for itself, as before.
        const reached = new Set(wire.entries.map(e => e.recipient_device_id));
        const covered: string[] = [];
        for (const member of chosen) {
          if (member.devices.some(deviceId => reached.has(deviceId))) covered.push(member.userId);
          else later.push({ userId: member.userId, reason: "unreachable" });
        }
        const remainderUsers = [...later.map(l => l.userId), ...overBound];
        // The admission's clock stays with the sealing it measured: a row for the
        // members left over is a later hand-over, not the admission again.
        const { admission, ...leftOver } = request;
        const remainder: ArchiveHandOverRequest | null =
          remainderUsers.length === 0 ? null : { ...leftOver, user_ids: remainderUsers };
        // Parts of commit_ms: the wait for the write lock (a commit queued behind a
        // sync batch is time this hand-over spent) and the anchor raise after it.
        const commitAsked = Date.now();
        const raise = await config.db.runInTransaction(async tx => {
          timing.commit_wait_ms += Date.now() - commitAsked;
          const raiseAnchor = await config.direct.commitSessions(tx, sessions, nowIso);
          await store(
            tx,
            sealedArchiveHandOver({ ...request, user_ids: covered }, wire) as unknown as Record<
              string,
              unknown
            >,
            remainder,
          );
          // The card is a grant like any other, so it is recorded like one — for the
          // devices sealed to, in the transaction that stores their envelopes: a
          // rotation hands them the next key and an edit tells them.
          if (card && config.recordProfileGrants) {
            const grants: GrantOut[] = [];
            for (const member of chosen) {
              if (member.userId === config.selfUserId) continue;
              for (const deviceId of member.devices) {
                if (!reached.has(deviceId)) continue;
                grants.push({
                  epoch: card.epoch,
                  recipientUserId: member.userId,
                  recipientDeviceId: deviceId,
                  tier: PROFILE_TIER_CARD,
                });
              }
            }
            await config.recordProfileGrants(grants, tx);
          }
          return raiseAnchor;
        });
        const raiseStarted = Date.now();
        await raise();
        timing.raise_ms += Date.now() - raiseStarted;
        const reasons = (list: readonly { reason: string }[]) =>
          list.length === 0
            ? null
            : [...new Set(list.map(item => item.reason))]
                .map(reason => `${reason}:${list.filter(item => item.reason === reason).length}`)
                .join(",");
        logger.info("archiveCrypto.handover_sealed", {
          conversationId,
          keyId: sealed.keyId.slice(0, 8),
          devices: wire.entries.length,
          // Whether this account's card rode the key (an admission's group row).
          card: card !== null,
          // Whose row this is: an admission's (the newest key held) or a key a send
          // minted (that key). Without it, a log of four such rows could not say
          // which was which.
          for: request.minted_key_id ? "minted-key" : "admission",
          // Members this one sealing covers; the rest are named below, never folded
          // into a count that reads as everybody.
          users: covered.length,
          user_ids: covered.join(","),
          // Named, not counted away: a device of theirs this could not reach asks
          // for the key itself once it can be reached.
          unreachable: result.unreachable.length,
          // Queued as a row of their own, with the reason each waits.
          deferred: remainderUsers.length,
          deferred_reasons: reasons([...later, ...overBound.map(() => ({ reason: "over-bound" }))]),
          // Owed nothing, with the reason (they left, have no device, all lapsed).
          owed_nothing: reasons(owedNothing),
        });
        if (admission) {
          // Approve → sealed, read from the row's own clock. The
          // device test reads this beside the room's first opened message: what
          // is left between the two is the newcomer's side.
          logger.info("archiveCrypto.admission_timing", {
            conversationId,
            approve_to_queued_ms: admission.queued_after_ms,
            approve_to_sealed_ms: Date.now() - admission.started_ms,
            sealed_devices: wire.entries.length,
            rows: admission.rows,
          });
        }
        return { kind: "send", wire };
      },
    );
  }

  /**
   * When each peer device's session was last dropped on its own report.
   *
   * THE FLOOR UNDER A REPAIR, not under the failure. Re-handshaking costs a
   * one-time prekey and a round trip, and a peer whose trouble is NOT the
   * session reports again the moment the fresh envelope fails too — so without
   * a floor the pair re-handshakes as fast as the network allows and neither
   * side ever notices it is not working. With it, the repair is attempted, and
   * if it did not help the exchange falls back to the ordinary ask cadence
   * where it is visible instead of hot.
   */
  private readonly lastSessionResetAt = new Map<string, number>();

  private static readonly SESSION_RESET_COOLDOWN_MS = 60_000;

  noteUnopenable(input: {
    conversationId: string;
    unopenableFrom: string[];
    reporterUserId: string;
    reporterDeviceId: string;
  }): boolean {
    if (input.unopenableFrom.length === 0) return false;
    if (!input.reporterUserId || !input.reporterDeviceId) return false;

    const peer = `${input.reporterUserId}:${input.reporterDeviceId}`;
    const last = this.lastSessionResetAt.get(peer) ?? 0;
    if (Date.now() - last < GroupMessageCryptoAdapter.SESSION_RESET_COOLDOWN_MS) {
      logger.info("archiveCrypto.session_reset_throttled", {
        conversationId: input.conversationId,
        peer,
      });
      return false;
    }
    this.lastSessionResetAt.set(peer, Date.now());

    // Stored unfiltered by member id: the caller has already established that
    // one of these names us, and the reconcile checks again against the
    // `selfUserId` it loads. Two checks because they are made from different
    // knowledge, and the cheap one runs where the fan-out is decided.
    const pending = this.unopenableReports.get(input.conversationId) ?? new Map<string, string>();
    for (const userId of input.unopenableFrom) {
      if (!userId) continue;
      // Keyed on the naming pair so one device re-asking twice before we
      // reconcile does not queue two resets of the same session.
      pending.set(`${userId}|${input.reporterUserId}|${input.reporterDeviceId}`, userId);
    }
    this.unopenableReports.set(input.conversationId, pending);
    return true;
  }

  async sendVersionFor(conversationId: string): Promise<number> {
    const config = await this.config();
    const model = await config.cryptoModelFor(conversationId);
    if (model === "archive") return ARCHIVE_ENCRYPTION_VERSION;
    if (model === "sender-keys") return GROUP_V2_ENCRYPTION_VERSION;
    // THE REFUSAL `encrypt` MAKES, here too: a row stamped before the model is
    // known would name a reader that cannot open it (see `encrypt`).
    logger.error("groupCrypto.model_unknown", new Error("send refused"), {
      conversationId,
      model,
    });
    throw new Error(
      `conversation ${conversationId} has no known crypto model (${model}) — ` +
        "refusing to send until the server says which one",
    );
  }

  async openAccountSigningKey(): Promise<Uint8Array> {
    const config = await this.config();
    return config.accountSigningSecretKey();
  }

  async encrypt(input: {
    conversationId: string;
    messageId: string;
    versionId: string;
    purpose: "message" | "edit";
    text: string;
    linkPreview?: Record<string, unknown>;
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
    sentAtMs: number;
    nowIso: string;
    nowMs: number;
    signingSecretKey?: Uint8Array;
    localOnly?: boolean;
  }): Promise<GroupEncryptResult> {
    const config = await this.config();
    // Before a key is minted or a chain stepped for a message nobody will open.
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    const chain = await this.chainFor(input.conversationId, config, {
      localOnly: input.localOnly === true,
    });
    if (chain.kind !== "verified") {
      // Fail closed and say which state we are in. A group with no verifiable
      // chain has nothing to bind a key to, and sending anyway would
      // produce a message every recipient refuses.
      throw new GroupStateUnsendableError(input.conversationId, chain.kind);
    }

    // The author's card key rides every message and every edit, so whoever opens
    // one — a newcomer walking back through the archive, in any order — draws its
    // author at once (`MessageBody.profileKey`). Whatever this account's Ghost
    // Trail says: writing is the member's own act (`ownCardKey`).
    // MUTATION: left out — a newcomer reads a writer's old messages with no name on
    //   them unless that writer also left a card row for the group.
    const profileKey = (await config.ownCardKey?.()) ?? null;

    // Bound to its message, under the sender key and the archive key
    // alike. A group's addressed devices and roster versions are not bound: the
    // author records its own when it needs them.
    const body = encodeBoundBody(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: config.selfUserId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        versionId: input.versionId,
        purpose: input.purpose,
        sentAtMs: input.sentAtMs,
        addressed: [],
        rosterVersions: [],
      },
      {
        text: input.text,
        linkPreview: input.linkPreview,
        attachmentKeys: input.attachmentKeys,
        ...(profileKey ? { profileKey } : {}),
      },
      requireKnownSuite,
    );

    // THE FORMAT IS CHOSEN HERE, once, from the conversation's own record of
    // what it was created as. This is the only layer that knows — it is the one
    // that read the row — which is why the result carries the version rather
    // than letting the caller assume one.
    //
    // AND IT REFUSES RATHER THAN PICKING ONE. A model this device has not been
    // told is not a private group; it is a conversation we do not know the
    // shape of, and writing the wrong shape is the one mistake here that cannot
    // be repaired afterwards — the ciphertext is already on the server, under a
    // bargain the rest of the group does not share. The row corrects itself
    // from the next conversation event the server sends (`upsertFromSync`), so
    // the failure is a refused send now rather than unreadable messages later.
    const model = await config.cryptoModelFor(input.conversationId);
    if (model === "archive") {
      return this.encryptForArchive(input, body, chain, config);
    }
    // A PRIVATE group ("sender-keys") is never sealed here: its send is a `grp.send`
    // deposit and its body is sealed, with the chain stepped and the key handed over, by
    // `groupBodySealer.ts`. The server's `message.create` seal below reaches this layer for a
    // PUBLIC group alone (`sendMessage` / `editMessage` queue it only then), so a private
    // conversation arriving here is a caller that skipped the private branch: named, never
    // sealed with the wrong shape.
    // MUTATION: this refusal dropped — a private group's body is sealed for the server's op.
    logger.error("groupCrypto.model_unknown", new Error("send refused"), {
      conversationId: input.conversationId,
      model,
    });
    throw new Error(
      model === "sender-keys"
        ? `conversation ${input.conversationId} is a private group: it is sealed by groupBodySealer, never by the server's seal`
        : `conversation ${input.conversationId} has no known crypto model (${model}) — ` +
            "refusing to send until the server says which one",
    );
  }

  /**
   * A MESSAGE THIS DEVICE SENT NEVER OPENS HERE. Its sender chain
   * stepped past it the moment it was sent; the text exists on this device
   * only in the sealed copy the send wrote. Asked of the reader, it answered
   * `awaiting-key` — "a key is coming" — for a key that never will, and that
   * answer let an echo be written over the readable copy. An archive
   * message is not this case: its author holds the archive key and reads its
   * own messages like anyone.
   *
   * THE PAYLOAD'S SENDER IS NOT VERIFIED HERE — the signature is checked by the
   * reader, which this decision exists to skip — so it is believed only where
   * the server's record agrees: the row's sender is this account too. A member
   * forging "this device" into a payload of its own then reaches the reader
   * like any other message, and is refused there, rather than being labelled
   * as ours. What remains open to a forger is a payload naming this device in
   * a row the server also files under this account — only the server can
   * write that, and the server can withhold the message outright anyway.
   *
   * One decision, asked by every path that would open a group row: the live
   * apply (`open`) and the reconcile (`reopenWaiting`). A rule that lives in
   * one writer is a rule the next writer breaks.
   */
  private sentByThisDevice(
    payload: string,
    rowSenderUserId: string,
    config: GroupMessageCryptoConfig,
  ): boolean {
    if (rowSenderUserId !== config.selfUserId) return false;
    // A payload this cannot parse is left to the reader, which refuses it with
    // its own, named reason.
    const sender = groupPayloadSender(payload);
    return (
      !!sender && sender.userId === config.selfUserId && sender.deviceId === config.selfDeviceId
    );
  }

  async open(input: {
    payload: string;
    conversationId: string;
    senderUserId: string;
    messageId: string;
    versionId: string;
    sentAt: string;
    editedAt: string | null;
    nowIso: string;
    nowMs: number;
    tx: Tx;
  }): Promise<GroupOpenResult> {
    const config = await this.config();

    // THE ROW DECIDES, not the conversation. A public group created before this
    // device learned its model may still hold sender-key rows, and a row says
    // what it is; asking the conversation instead would send those to a reader
    // that has no key for them and report the wrong reason.
    if (isArchivePayload(input.payload)) {
      return this.openArchive(input, config);
    }

    if (this.sentByThisDevice(input.payload, input.senderUserId, config)) {
      return { ok: false, reason: "sent-by-this-device", retryable: false };
    }

    // Local only — see the interface for why this must not touch the network.
    const result = await receiveGroupMessage(
      {
        payload: input.payload,
        conversationId: input.conversationId,
        nowIso: input.nowIso,
        tx: input.tx,
      },
      { keys: config.senderKeys },
    );

    if (!result.ok) {
      return result.reason === "awaiting-key"
        ? { ok: false, reason: "awaiting-key", retryable: true }
        : {
            ok: false,
            reason: result.reason,
            detail: "detail" in result ? result.detail : undefined,
            retryable: false,
          };
    }

    // Refused before the commit: the chain is not stepped for a message this
    // device will not show.
    const mismatch = signedSenderMismatch(
      result.senderUserId,
      input.senderUserId,
      input.conversationId,
    );
    if (mismatch) return mismatch;

    const read = readGroupBody(result.plaintext, {
      suite: result.suite,
      senderUserId: input.senderUserId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      versionId: input.versionId,
      sentAt: input.sentAt,
      editedAt: input.editedAt,
    });
    if (!read.ok) return read;
    const body = read.body;
    return {
      ok: true,
      text: body.text,
      linkPreview: body.linkPreview,
      attachmentKeys: body.attachmentKeys,
      ...(body.profileKey ? { profileKey: body.profileKey } : {}),
      senderUserId: result.senderUserId,
      senderDeviceId: result.senderDeviceId,
      commit: result.commit,
    };
  }

  /**
   * Send into a public group's archive.
   *
   * Shorter than the sender-key path above, and the difference is the design
   * rather than an omission: the fan-out is not sealed HERE. A sender key is
   * useless to a member who does not receive it promptly, so minting one obliges
   * the sender to reach every device in the group; an archive key obliges the
   * same (handed only on request, a message was shut to the group
   * while its sender was offline), but each member's envelopes are sealed when
   * the outbox sends that member's row (`prepareArchiveHandOver`), so the send
   * itself stays one signature and no pairwise work. What this returns is the
   * key the send minted, and to whom it is owed, for the caller to queue in the
   * message's own transaction.
   */
  private async encryptForArchive(
    input: {
      conversationId: string;
      text: string;
      linkPreview?: Record<string, unknown>;
      attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
      nowIso: string;
      nowMs: number;
      signingSecretKey?: Uint8Array;
    },
    /** Already bound (`encodeBoundBody`). */
    body: Uint8Array,
    chain: Extract<ChainVerdict, { kind: "verified" }>,
    config: GroupMessageCryptoConfig,
  ): Promise<GroupEncryptResult> {
    // Opened by the caller first (a seal at the tap: its own to zero), or here, zeroed here.
    const given = input.signingSecretKey;
    const signingSecretKey = given ?? (await config.accountSigningSecretKey());
    let sent: Awaited<ReturnType<typeof sendArchiveMessage>>;
    try {
      sent = await sendArchiveMessage(
        {
          conversationId: input.conversationId,
          plaintext: body,
          groupStateHash: chain.head,
          // Rotated on removal, not on a join.
          writableEras: writableArchiveEras(chain),
          nowIso: input.nowIso,
        },
        {
          keys: config.archiveKeys,
          keyExists: conversationId => this.archiveKeyExists(conversationId, config),
          selfUserId: config.selfUserId,
          selfDeviceId: config.selfDeviceId,
          signingSecretKey,
          openSealedKey: config.openKeyBytes,
          sealKey: config.sealKeyBytes,
          freshBytes: config.freshBytes,
        },
      );
    } finally {
      if (!given) signingSecretKey.fill(0);
    }

    logger.info("archiveCrypto.send", {
      conversationId: input.conversationId,
      minted: sent.mintReason ?? "reused",
      keyId: toBase64(sent.key.keyId).slice(0, 8),
      head: toBase64(chain.head).slice(0, 8),
    });

    return {
      payload: encodeArchivePayload(sent.message),
      encryptionVersion: ARCHIVE_ENCRYPTION_VERSION,
      localContent: await config.direct.sealForSelf(
        input.text,
        input.linkPreview,
        input.attachmentKeys,
      ),
      // No distribution here: a minted archive key is handed over by its own
      // rows, queued by the caller (`queueMintedKeyHandOver`).
      commit: async (tx: Tx, _outbox: DistributionOutbox) => {
        await sent.commit(tx);
        // No pairwise sessions were advanced, so there is no rollback anchor to
        // raise. The empty function is the honest answer rather than a null the
        // caller would have to branch on.
        return async () => {};
      },
      distribution: null,
      // A key only this device holds, owed to every member of the head this
      // send was sealed against — this account's other devices among them — and
      // queued with the message. The head's members, not
      // the server's participant list: the same source a sender key's
      // distribution is addressed from.
      archiveKeyMinted:
        sent.mintReason === "no-existing-key" || sent.mintReason === "group-state-changed"
          ? {
              keyId: toBase64(sent.key.keyId),
              memberUserIds: chain.members.map(member => member.userId),
            }
          : null,
    };
  }

  /**
   * Whether an archive key of this conversation exists, held here or not — what
   * a device with no key asks before it decides to wait for one rather than make
   * one.
   *
   * A GROUP's key is minted with the group (`mintArchiveKeyForGroup`), so it
   * always exists. A ROOM's is minted by the first message written there, so a
   * room has one once this device has seen a message in it
   * (`archiveMessagesExist`) — the same fact a hand-over reads to tell "no key
   * was ever made" from "it is on its way" (`prepareArchiveHandOverSteps`).
   */
  private async archiveKeyExists(
    conversationId: string,
    config: GroupMessageCryptoConfig,
  ): Promise<boolean> {
    if ((await config.rooms.getParentGroupId(conversationId)) === null) return true;
    return config.archiveMessagesExist(conversationId);
  }

  /** Open one archive row with what this device already holds. */
  private async openArchive(
    input: {
      payload: string;
      conversationId: string;
      senderUserId: string;
      messageId: string;
      versionId: string;
      sentAt: string;
      editedAt: string | null;
    },
    config: GroupMessageCryptoConfig,
  ): Promise<GroupOpenResult> {
    const result = await receiveArchiveMessage(
      {
        payload: input.payload,
        conversationId: input.conversationId,
        rowSenderUserId: input.senderUserId,
      },
      {
        keys: config.archiveKeys,
        openSealedKey: config.openKeyBytes,
        signerPublicKey: config.signerPublicKey,
      },
    );

    if (!result.ok) {
      if (result.reason === "sender-mismatch") {
        return senderMismatchVerdict(result.signedUserId, input.senderUserId, input.conversationId);
      }
      if (result.reason === "unknown-signer") {
        // We hold the key but have not pinned the signer's account key: a
        // refresh of THEIR roster is the remedy, not a want (which would ask
        // for a key we already have). Recorded as waiting for the sender, and
        // this conversation is reconciled again once they are judged.
        this.awaitSigner(input.conversationId, result.senderUserId, config);
        return {
          ok: false,
          reason: "unknown-signer",
          detail: `${result.senderUserId}/${result.senderDeviceId}`,
          retryable: false,
        };
      }
      // `awaiting-key` is retryable by a want rather than a pull — recorded by
      // the caller, drained by reconcile.
      return result.reason === "awaiting-key"
        ? { ok: false, reason: "awaiting-key", retryable: true }
        : {
            ok: false,
            reason: result.reason,
            detail: "detail" in result ? result.detail : undefined,
            retryable: false,
          };
    }

    // The signer was compared with the row before anything was looked up
    // (`receiveArchiveMessage`): an open is the row's sender's.
    const read = readGroupBody(result.plaintext, {
      suite: result.suite,
      senderUserId: input.senderUserId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      versionId: input.versionId,
      sentAt: input.sentAt,
      editedAt: input.editedAt,
    });
    if (!read.ok) return read;
    const body = read.body;
    return {
      ok: true,
      text: body.text,
      linkPreview: body.linkPreview,
      attachmentKeys: body.attachmentKeys,
      ...(body.profileKey ? { profileKey: body.profileKey } : {}),
      senderUserId: result.senderUserId,
      senderDeviceId: result.senderDeviceId,
      // Nothing to advance: an archive key is not a chain, so opening a message
      // changes no state that has to land with the row.
      commit: async () => {},
    };
  }

  /**
   * Land a message key its author sent this device for a row it holds shut, inside the caller's transaction. Every one of these must hold,
   * or nothing is written:
   *
   *   - the answer is about this row: conversation, message, version;
   *   - its author is the row's sender, and the device the pairwise envelope
   *     authenticated is the one the ciphertext names — the key's answer is
   *     that device's word, as a distribution would be;
   *   - the stored ciphertext's context is the answer's: epoch and position;
   *   - the group state it names is a link of the chain this device verified,
   *     with both accounts in its membership; and the author is a member now;
   *   - a chain this device holds for that (device, epoch) has the same
   *     signing key;
   *   - the signature verifies, the body opens, and the body is bound to the row.
   *
   * No chain state is read for the key or written: the position stays where
   * this device's chain is. Returns the verdict, never throws for a refusal.
   *
   * `chain` is `groupChainFor`'s, read BEFORE the transaction: verifying it
   * may go to the network, and a write transaction must not wait on that.
   */
  async landKeyAnswer(input: {
    row: UnopenedMessageRow;
    answer: Uint8Array;
    /** The device the pairwise envelope authenticated. */
    fromDeviceId: string;
    /** The suite of the pairwise session that opened the answer. */
    sessionSuite: number;
    chain: ChainVerdict;
    tx: Tx;
  }): Promise<{ landed: true } | { landed: false; why: string }> {
    const config = await this.config();
    const { row, tx } = input;
    let answer;
    let message;
    try {
      answer = decodeGroupMessageKeyAnswer(input.answer, input.sessionSuite);
      message = parseGroupPayload(row.encrypted_content);
    } catch (err) {
      return {
        landed: false,
        why: `unreadable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const ctx = message.context;
    if (
      answer.conversationId !== row.conversation_id ||
      answer.messageId !== row.message_id ||
      answer.versionId !== versionOf(row)
    ) {
      return { landed: false, why: "not-this-row" };
    }
    if (
      answer.senderUserId !== row.sender_id ||
      ctx.senderUserId !== row.sender_id ||
      answer.senderDeviceId !== input.fromDeviceId ||
      ctx.senderDeviceId !== input.fromDeviceId
    ) {
      return { landed: false, why: "not-its-author" };
    }
    if (ctx.epoch !== answer.epoch || ctx.messageNumber !== answer.messageNumber) {
      return { landed: false, why: "not-its-position" };
    }
    const chain = input.chain;
    if (chain.kind !== "verified") return { landed: false, why: `chain:${chain.kind}` };
    const at = chain.hashes.findIndex(h => bytesEqual(h, answer.groupStateHash));
    const membersThen = at >= 0 ? chain.membersAt[at].map(m => m.userId) : [];
    if (!membersThen.includes(config.selfUserId) || !membersThen.includes(row.sender_id)) {
      return { landed: false, why: "state-not-ours" };
    }
    if (!chain.members.some(m => m.userId === row.sender_id)) {
      return { landed: false, why: "author-not-a-member" };
    }
    const held = await config.senderKeys.loadPeer(
      ctx.groupId,
      ctx.senderUserId,
      ctx.senderDeviceId,
      ctx.epoch,
      tx,
    );
    if (held && !bytesEqual(held.signingPublicKey, answer.signingPublic)) {
      return { landed: false, why: "signing-key-differs" };
    }
    const opened = openWithMessageKey(message, answer.messageKey, answer.signingPublic);
    if (!opened.ok) return { landed: false, why: opened.reason };
    const read = readGroupBody(opened.plaintext, {
      ...rowExpectation(row, row.conversation_id),
      suite: message.context.suite,
    });
    if (!read.ok) return { landed: false, why: read.reason };
    // In the caller's transaction, as the open before it is.
    const sealed = await sealReopenedBody(read.body, { directCrypto: config.direct });
    const written = await writeReopenedRow(tx, row, sealed, {
      messages: config.messages,
      attachments: config.attachments,
      openState: config.openState,
      addressedDevices: config.addressedDevices,
    });
    if (!written) return { landed: false, why: "row-moved" };
    // The author's card key with the row it rode, as every other open hands it over:
    // the author is the row's sender, which the ciphertext's signed context and the
    // pairwise session that carried the answer were both held equal to above.
    // MUTATION: not handed over — a message opened by its author's answer has no
    //   name on it.
    if (read.body.profileKey) {
      await config.onMessageCardKey?.(ctx.senderUserId, read.body.profileKey, tx);
    }
    return { landed: true };
  }

  /** The group's verified state chain, as a key's answer is judged by (`landKeyAnswer`). */
  async groupChainFor(conversationId: string): Promise<ChainVerdict> {
    return this.chainFor(conversationId, await this.config());
  }

  /** This device's standing as a reconcile judges it, read now (three fresh reads). */
  async ownDeviceRegistration(): Promise<OwnDeviceRegistration> {
    return (await this.config()).ownDeviceRegistration();
  }

  /**
   * `opts.registration`: this device's standing as the caller's loop asked it once for every group
   * it reconciles (`ownDeviceRegistration`); absent, it is asked here.
   */
  async reconcile(
    conversationId: string,
    opts: { registration?: OwnDeviceRegistration } = {},
  ): Promise<number> {
    const startedAtIso = new Date().toISOString();
    const config = await this.config();
    const registration = opts.registration ?? (await config.ownDeviceRegistration());
    if (registration === "pending") {
      logger.info("groupCrypto.reconcile_deferred", {
        conversationId,
        reason: "this device is not registered yet",
      });
      return 0;
    }
    if (registration === "removed") {
      // This device's own review recorded its removal: nothing asked in its
      // name will be answered. Quiet — it is the device's standing, not news.
      logger.debug("groupCrypto.reconcile_skipped", {
        conversationId,
        reason: "this device was removed from its account",
      });
      return 0;
    }
    if (registration === "vanished") {
      logger.debug("groupCrypto.reconcile_skipped", {
        conversationId,
        reason: "this device's account was vanished",
      });
      return 0;
    }
    if (registration === "lapsed") {
      // Unused past its credential's window: nobody hands a key to a
      // lapsed device, and it may ask for none.
      logger.debug("groupCrypto.reconcile_skipped", {
        conversationId,
        reason: "this device has lapsed",
      });
      return 0;
    }
    if (registration === "displaced") {
      // Our id is listed under a key that is not ours: nothing asked in its
      // name can be answered to this device's key.
      logger.debug("groupCrypto.reconcile_skipped", {
        conversationId,
        reason: "this device's id is listed under another key",
      });
      return 0;
    }
    if (registration === "refused") {
      // The server turned the registration down. No key request can succeed
      // and nothing will re-run this; the outbox failure says why.
      logger.warn("groupCrypto.reconcile_refused", {
        conversationId,
        reason: "this device's registration was refused",
      });
      return 0;
    }
    // A pull commits the pairwise sessions it stepped against the versions it
    // read (migration 0061); a live message stepping one of them meanwhile
    // makes the commit lose. Nothing was stored or acknowledged then, so the
    // answer is the same as a send's: start again from the state that won. It
    // was a failure left for the next trigger, which may never come.
    const done = await retryOnConcurrentStateWrite(
      () => this.reconcileOnce(conversationId, config),
      (err, attempt) =>
        logger.info("groupCrypto.reconcile_retried", {
          conversationId,
          attempt,
          reason: err.message,
        }),
    );
    // Only a pull that ran: a reconcile refused for an unknown model pulled
    // nothing, and a retry must not take it for one that did.
    if (done.pulled) await config.noteKeysPulled(conversationId, startedAtIso);
    return done.opened;
  }

  /** `pulled`: the sender-key pull ran, and the reopen after it. */
  private async reconcileOnce(
    conversationId: string,
    config: GroupMessageCryptoConfig,
  ): Promise<{ opened: number; pulled: boolean }> {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    // An archive conversation reconciles differently, and the difference is the
    // whole point of the design: there is nothing to PULL that someone decided
    // to send us. We ask for what we are missing, and we answer what others are
    // missing — two halves of the same round trip.
    const model = await config.cryptoModelFor(conversationId);
    if (model === "archive") {
      // No sender keys to pull: an archive's readers ask for its key instead,
      // and a retry is never asked in one.
      return {
        opened: await this.reconcileArchive(conversationId, config, nowIso, nowMs),
        pulled: false,
      };
    }
    // THE SAME REFUSAL THE SEND MAKES, and it is the line that would have named
    // this bug in one pass. A device added to a public group by a server
    // function too old to carry the column ran THIS path — asking for sender
    // keys in a conversation where nobody sends them — and said so in no log at
    // all: `groupCrypto.pull fetched:0` is also what a healthy quiet group
    // looks like. Three readable messages sat on the device behind a spinner
    // while every line in the capture read normal.
    if (model === CRYPTO_MODEL_NOT_STORED) {
      // Not a model that is missing: the conversation is not on this device
      // (erased, or its row has not landed). Nothing to pull for it; the row's
      // arrival starts the work again.
      logger.info("groupCrypto.conversation_not_stored", { conversationId });
      return { opened: 0, pulled: false };
    }
    if (model !== "sender-keys") {
      logger.warn("groupCrypto.model_unknown", {
        conversationId,
        model,
        detail: "reconcile refused — waiting for the server to say which model",
      });
      return { opened: 0, pulled: false };
    }

    // NOTHING IS PULLED. A sender key reaches this device as a
    // `group.sender-key` deposit, applied by the pipeline in its own transaction
    // (`receiveSenderKey`); what is left for a reconcile is the part that was
    // always the point of it: open what was stored shut, now that a key may have
    // landed. A member that still cannot open asks the author (`retry.request`,
    // class group), never a server.
    const chainOwner = (await config.rooms.getParentGroupId(conversationId)) ?? conversationId;
    const chain = await this.chainFor(conversationId, config);
    logger.info("groupCrypto.reconcile", {
      conversationId,
      chainOwner: chainOwner === conversationId ? "self" : chainOwner,
      chain: chain.kind,
    });
    return { opened: await this.reopenWaiting(conversationId, config, nowIso), pulled: true };
  }

  /**
   * Open the messages that were stored unreadable, now that a key has landed.
   *
   * One transaction for the batch, and it deliberately does NOT depend on the
   * pull having accepted anything: a key can arrive by the queued path while a
   * message waits, and this is the only place that goes back for it.
   */
  /**
   * Ask for the archive keys this device is missing, and answer what others are
   * missing — in one pass, because both are the same round trip's worth of work
   * and a device that only ever asked would be a member that never gave.
   *
   * NOTHING HERE ITERATES THE GROUP. That is the scaling property, stated as
   * code: the wants decide who gets sealed to, and the rows this device cannot
   * read decide what it asks for. A group of five thousand costs whatever its
   * readers cost, not whatever its membership costs.
   */
  private async reconcileArchive(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    nowIso: string,
    nowMs: number,
  ): Promise<number> {
    // WHERE A RECONCILE'S TIME GOES, step by step (8.4 s
    // from opening a newcomer's room to holding its key, every step of it before
    // a single row could be reopened).
    const reconcileStarted = Date.now();
    const steps = {
      fetch_ms: 0,
      pull_ms: 0,
      commit_ms: 0,
      // From the key's commit to the rows written readable: the
      // reopen runs while the ack is in flight.
      reopen_ms: 0,
      // The ack's own round trip, measured on its own: it overlaps the reopen.
      ack_ms: 0,
      want_ms: 0,
      wants_ms: 0,
      answer_ms: 0,
      // Parts of wants_ms, not added again.
      wants_chain_ms: 0,
      wants_rpc_ms: 0,
      wants_retire_ms: 0,
      wants_refresh_ms: 0,
    };
    // Every read of the chain this reconcile makes, wherever it makes it.
    const chainTiming = newChainTiming();
    let stepMark = reconcileStarted;
    const stepDone = (name: keyof typeof steps) => {
      const now = Date.now();
      steps[name] += now - stepMark;
      stepMark = now;
    };
    // 1. COLLECT what has already been handed to us — one row per sealed
    //    envelope, oldest first, and DRAINED by the ack below. Every envelope
    //    is opened in order: they are messages of a pairwise ratchet stream,
    //    and skipping one leaves the next unopenable (migration 0054).
    //    Every page of it: a mailbox is served in pages.
    //
    //    THE CHAIN READ STARTS WITH IT. The pull vouches each
    //    share's era against the chain, and asked inside the pull it waited for
    //    the mailbox first (a 782 ms chain fetch after a
    //    739 ms mailbox fetch). Started here and awaited where it is needed; a
    //    failure is carried to that point and thrown there, as it was. Not
    //    needed (an empty mailbox), step 3 asks again and joins the fetch still
    //    in flight (`chainFor` is single-flight per chain).
    const earlyChain = this.chainFor(conversationId, config, { timing: chainTiming }).then(
      verdict => ({ ok: true as const, verdict }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const fetchedShares = await fetchKeyMailbox<ArchiveShareRow>(
      config.rpc,
      "archivekey.fetch-shares",
      { conversation_id: conversationId, device_id: config.selfDeviceId },
      "shares",
    );
    stepDone("fetch_ms");

    // OPENING A SHARE ADVANCES A REAL RATCHET, so the session it produced must
    // be committed with the key it carried. Dropping it would leave the next
    // envelope from that device refused forever — the chain moved for us and
    // for nobody else. Collected here and committed in the same transaction as
    // the keys, exactly as `pullSenderKeys` commits its own.
    // Batched (`SessionBatch`): a second share from the same device opens
    // against the first one's step, and each session is saved once.
    const advanced = new SessionBatch(config.sessions);
    // Sessions a refusal proved dead. Forgotten after the pull, so the next
    // handshake with that device starts clean instead of being refused by a
    // state neither side can move.
    const forget: { peerUserId: string; peerDeviceId: string; sessionId: string }[] = [];
    // One-time prekeys a handshake spent. Deleted in the same transaction as
    // the session that spent them, which is the forward-secrecy boundary
    // — and which this path silently did not do. The symptom was already
    // written down and not understood: a stored share re-opened a second time
    // instead of being refused as a replay, because the key it consumed was
    // still sitting there. `pullSenderKeys` collects these; two readers of one
    // envelope kind must owe the same things.
    const consumedPrekeys: string[] = [];
    // Senders this device could not judge yet: their shares stay on the
    // server, and this conversation is reconciled again once they are judged.
    const waitingOnSenders: string[] = [];
    const envelopeDeps = {
      authenticateInitiator: config.authenticateInitiator,
      judgeSendingDevice: config.judgeSendingDevice,
      sessions: advanced,
      prekeySecrets: config.prekeySecrets,
      selfDeviceId: config.selfDeviceId,
      wrapKey: config.wrapKey,
      installSalt: config.installSalt,
      // Sender keys and archive keys are handed over on the message sessions.
      domain: "msg" as const,
    };

    // THE ERA A SHARE CLAIMS IS BELIEVED ONLY AGAINST OUR OWN CHAIN: a state
    // it contains, and a sender who was in it. Read once, and read again only
    // if a share names a state this device has not caught up to yet.
    let vouchChain: ChainVerdict | null = null;
    let vouchRefreshed = false;
    const eraVouched = async (groupStateHash: string, senderUserId: string) => {
      if (vouchChain === null) {
        const early = await earlyChain;
        if (!early.ok) throw early.error;
        vouchChain = early.verdict;
      }
      if (
        vouchChain.kind === "verified" &&
        eraVouchedFor(vouchChain, groupStateHash, senderUserId)
      ) {
        return true;
      }
      if (vouchRefreshed) return false;
      vouchRefreshed = true;
      vouchChain = await this.chainFor(conversationId, config, {
        refresh: true,
        timing: chainTiming,
      });
      return (
        vouchChain.kind === "verified" && eraVouchedFor(vouchChain, groupStateHash, senderUserId)
      );
    };
    const pulled = await pullArchiveKeys(
      { conversationId, shares: fetchedShares, nowIso },
      {
        keys: config.archiveKeys,
        eraVouchedFor: eraVouched,
        openSealed: async (senderUserId, sealed) => {
          const opened = await openDirectEnvelope(
            fromBase64(sealed),
            // Fresh: outside any transaction, and re-run straight after a
            // sender's roster refresh precisely to see it.
            { senderUserId, nowMs, via: "fresh" },
            envelopeDeps,
          );
          if (!opened.ok && waitsOnSender(opened.reason)) {
            waitingOnSenders.push(senderUserId);
          }
          if (!opened.ok) {
            // THE SAME RECOVERY THE OTHER READER RUNS, and its absence here was
            // the whole failure. A confirmation refusal names a session that cannot be
            // repaired; `pullSenderKeys` forgets it so the next handshake can
            // replace it, and this path did not — so the dead session survived
            // every attempt, and each fresh envelope the holder sealed was
            // refused by the same dead state. Two readers of one envelope with
            // two policies, which is the scar `pullSenderKeys` already carries
            // in its own comment.
            if (opened.forgetSession) {
              forget.push({
                peerUserId: senderUserId,
                peerDeviceId: opened.forgetSession.deviceId,
                sessionId: opened.forgetSession.sessionId,
              });
            }
            return {
              ok: false as const,
              reason: opened.detail ? `${opened.reason}:${opened.detail}` : opened.reason,
            };
          }
          // Recorded only when the share is accepted (`take`): an envelope the
          // server filed here that is not this share must not step the session
          // or spend the prekey of the message it really is.
          const session = opened.session;
          const prekey = opened.consumedOneTimePrekeyId;
          return {
            ok: true as const,
            plaintext: opened.plaintext,
            suite: opened.suite,
            senderDeviceId: opened.senderDeviceId,
            take: () => {
              advanced.record(session);
              if (prekey) consumedPrekeys.push(prekey);
            },
          };
        },
        sealKey: config.sealKeyBytes,
      },
    );
    this.retryAfterSenderRefresh(conversationId, waitingOnSenders, config);
    // THE ERAS AN OWN DEVICE'S PACKAGE CLAIMED, judged against this device's own chain as a
    // share's are (the claimer is this account). Vouched: the era is written onto the key and
    // the claim goes. Not vouched by a verified chain after its one refresh: the claim goes, the
    // key stays readable and never writable. A chain not verified yet (or not read) keeps it.
    // MUTATION: the era written without vouching — a key from before a removal becomes
    //   writable on the new device.
    const claims = await this.judgeEraClaims(conversationId, config, eraVouched, () => vouchChain);
    const settleClaims = async (tx: Tx) => {
      for (const keyId of claims.vouched.keys()) {
        await config.archiveKeys.learnEra(conversationId, keyId, claims.vouched.get(keyId)!, tx);
        await config.archiveKeys.deleteEraClaim(conversationId, keyId, tx);
      }
      for (const keyId of claims.refused) {
        await config.archiveKeys.deleteEraClaim(conversationId, keyId, tx);
      }
    };
    const claimsToSettle = claims.vouched.size + claims.refused.length > 0;
    stepDone("pull_ms");
    if (forget.length > 0) {
      // In its own transaction and BEFORE the commit below: forgetting a dead
      // session is what lets the next handshake replace it, and it must land
      // even when nothing else did.
      await config.db.runInTransaction(async tx => {
        for (const dead of forget) {
          await config.sessions.forget(dead.peerUserId, dead.peerDeviceId, dead.sessionId, tx);
        }
      });
      logger.info("archiveCrypto.sessions_forgotten", {
        conversationId,
        peers: forget.map(f => `${f.peerUserId}:${f.peerDeviceId}`).join(","),
      });
    }
    // KEYS PULLED, AS A PRIVATE GROUP'S ARE. The purge of a
    // retired signed prekey waits for every group's mailbox to have been taken
    // from a start after the grace; an archive group never said so, and every
    // account in a public group kept its retired keys for good. Said only when
    // the pull settled EVERY share it was served — opened and stored, or
    // refused for good — and in the transaction that settles them: a share it
    // cannot open yet may be the bootstrap that still needs the retired pair.
    const settled = pulled.waiting.length === 0;
    if (!settled) {
      logger.info("archiveCrypto.keys_not_settled", {
        conversationId,
        waiting: pulled.waiting.length,
        // Categories only: a reason's detail stays out of the log.
        reasons: [...new Set(pulled.waiting.map(w => w.reason.split(":")[0]))].join(","),
      });
    }
    if (pulled.accepted.length > 0 || !advanced.isEmpty()) {
      const cardsStored: Array<{ after: () => void }> = [];
      const raise = await config.db.runInTransaction(async tx => {
        await pulled.commit(tx);
        await settleClaims(tx);
        // With the key it rode, or not at all. Judged by the session that carried
        // it; its reader refuses by name and never throws a key away with it.
        if (config.onCardHandover) {
          for (const card of pulled.cards) {
            cardsStored.push(
              await config.onCardHandover(
                card.bytes,
                { userId: card.senderUserId, deviceId: card.senderDeviceId },
                tx,
              ),
            );
          }
        }
        for (const keyId of consumedPrekeys) {
          // Spending it commits with the session that used it, or not at all.
          await config.prekeySecrets.deleteOneTimePrekey(config.selfDeviceId, keyId, tx);
        }
        if (settled) await config.noteKeysPulledIn(conversationId, nowIso, tx);
        // Each session saved as the batch first read it, and the one each
        // device wrote on last made the one to answer it on.
        return advanced.commit(tx, config.sessions, nowIso);
      });
      // After the commit, never inside: an anchor raised for a transaction that
      // then rolled back would claim sends that never happened.
      await raise();
      for (const stored of cardsStored) stored.after();
      // A hand-over this device queued may be waiting for exactly this key: due now, not at its next backoff.
      if (pulled.accepted.length > 0) {
        config.emitter.emitImmediate(ARCHIVE_KEYS_COLLECTED, { conversationId });
      }
    } else if (settled || claimsToSettle) {
      // Nothing to store — an empty mailbox, or only shares refused for good:
      // the pull settled everything it was served.
      await config.db.runInTransaction(async tx => {
        await settleClaims(tx);
        if (settled) await config.noteKeysPulledIn(conversationId, nowIso, tx);
      });
    }
    stepDone("commit_ms");

    // ACKNOWLEDGED ONLY AFTER THE COMMIT. This empties the part of the mailbox
    // this device is done with — stored, or refused in a way no future state
    // can change. Acking earlier, or draining as the fetch serves, would turn a
    // crash between the two into history this device can never open.
    //
    // Best effort: a failed ack leaves the rows and the next pull re-reads
    // them, which is the behaviour being removed rather than a new one. Logged,
    // not thrown, and self-correcting on the next reconcile.
    //
    // STARTED, NOT AWAITED, BEFORE THE REOPEN. The rows the key
    // opens owe nothing to the ack, the want or the answer, and waited behind
    // all three (1.9 s). The ack is awaited after the reopen.
    const ackStarted = Date.now();
    const acked =
      pulled.acknowledge.length > 0
        ? config.rpc
            .invoke("archivekey.ack-shares", {
              conversation_id: conversationId,
              device_id: config.selfDeviceId,
              share_ids: pulled.acknowledge,
            })
            .then(
              () => undefined,
              (err: unknown) => {
                logger.warn("archiveCrypto.ack_failed", {
                  conversationId,
                  count: pulled.acknowledge.length,
                  error: err instanceof Error ? err.message : String(err),
                });
              },
            )
            .finally(() => {
              steps.ack_ms = Date.now() - ackStarted;
            })
        : Promise.resolve();

    // RE-OPEN what the new keys rescued — as soon as they are committed. A key
    // that arrives with nothing applied to it rescues no message: the same half
    // that is easy to leave out in the sender-key path, and left out here would
    // be the same bug. And it reopens even when nothing was pulled: a key can
    // arrive by the queued path while a message waits.
    //
    // A reopen that FAILS does not skip the want and the answers: its
    // rows are each their own outcome, so what is left to throw is this device's
    // own (a list or a verdict read failing). It is logged here, steps 2 and 3 run —
    // "the reopen failed" and "nothing to ask" stay two facts — and it is thrown
    // after them, as it came.
    let reopened = 0;
    let reopenFailure: { error: unknown } | null = null;
    try {
      reopened = await this.reopenWaitingArchive(conversationId, config, nowIso);
    } catch (error) {
      // MUTATION: not caught here — a failed reopen asks for no key and answers no want.
      logger.warn("archiveCrypto.reopen_failed", {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      reopenFailure = { error };
    }
    stepDone("reopen_ms");
    // The reopen step ran: what an own device's package left owed here is settled, whether or
    // not rows stay shut (a key nobody holds is not the arrival's to wait for). A reopen that
    // threw keeps it: the reconcile is asked again.
    // MUTATION: settled only when nothing stays shut — the arrival waits on a key nobody holds.
    if (reopenFailure === null) {
      await config.db.runInTransaction(tx => config.archiveKeys.openSettled(conversationId, tx));
    }
    await acked;
    // The ack overlapped the reopen and is counted on its own (`ack_ms`).
    stepMark = Date.now();
    if (pulled.rejected.length > 0) {
      // Named, never counted: "the session that sealed it is gone" and "the
      // bytes are not the key they claim to be" are different problems with
      // different remedies, and one of them is an attack.
      logger.warn("archiveCrypto.shares_rejected", {
        conversationId,
        rejected: pulled.rejected.map(r => `${r.keyId.slice(0, 8)}:${r.reason}`).join(","),
      });
    }

    // 2. ASK for what is still missing, naming the keys the unreadable rows
    //    themselves name. A row is the evidence; the want is the question.
    //    Listed after the reopen: only what is STILL shut.
    const stillShut = async () => {
      const rows = await config.messages.listAwaitingGroupKey(
        conversationId,
        ARCHIVE_ENCRYPTION_VERSION,
        SEALED_MESSAGE_PREFIX,
      );
      const wantedIds = new Set<string>();
      for (const row of rows) {
        const keyId = archiveKeyIdOf(row.encrypted_content);
        if (keyId) wantedIds.add(toBase64(keyId));
      }
      return {
        rows,
        missing: await config.archiveKeys.missingKeyIds(conversationId, [...wantedIds]),
      };
    };
    let { rows: waiting, missing } = await stillShut();
    // THE SIGNERS ARE ASKED FOR WHILE THE KEY IS AWAITED. A row opens only once its key is held
    // AND its author's account key is pinned; asked only when the key lands, each author's
    // roster is one more round trip after it, one author at a time. Asked now, the rosters
    // land while the key travels. Nothing waits on them and no follow-up is registered here:
    // the reopen that holds the key asks again for any still not pinned.
    await this.askUnpinnedSigners(waiting, config);
    // BEFORE ANYONE IS ASKED: the links the group left on the server. A holder of
    // a newer key walks back to the older ones with nobody's phone running, and
    // only what the walk could not reach is asked of the members' devices.
    if (missing.length > 0) {
      let walked: string[] = [];
      try {
        walked = await this.walkArchiveKeys(conversationId, missing);
      } catch (error) {
        // MUTATION: not caught here — a links read that fails costs the want, and
        //   the rows wait for a key nobody was asked for.
        logger.warn("archiveCrypto.walk_failed", {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (walked.length > 0) {
        try {
          reopened += await this.reopenWaitingArchive(conversationId, config, nowIso);
        } catch (error) {
          logger.warn("archiveCrypto.reopen_failed", {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          });
          reopenFailure ??= { error };
        }
        // MUTATION: not listed again — the want names keys this device now holds,
        //   and wakes members' phones for them.
        ({ rows: waiting, missing } = await stillShut());
      }
    }
    if (missing.length > 0) {
      await config.rpc.invoke("archivekey.want", {
        conversation_id: conversationId,
        device_id: config.selfDeviceId,
        key_ids: missing,
        // WHO IS CERTAIN TO HOLD THEM: whoever wrote with them. A
        // want otherwise reaches only devices with this chat open, and a holder
        // on any other screen never hears it. The server signals each one that
        // is a member and has written here, on their account topic.
        holders: archiveHoldersOf(waiting, new Set(missing), config.selfUserId),
        // THE RETRY RECEIPT. A pairwise ratchet cannot tell its sender that its
        // ciphertext does not open here, so a session that has drifted past
        // ours produces unreadable answers forever and the same want is asked
        // and answered in a loop. Named here, the members it names drop their
        // session with this device and their next answer is a fresh handshake.
        unopenable_from: pulled.unopenableFrom,
      });
    }
    stepDone("want_ms");

    // 3. ANSWER what other members are missing. Gated on the verified chain,
    //    never on the wants themselves: the server produced those, and the
    //    server does not get to say who is a member.
    const wantsChainStarted = Date.now();
    let chain = await this.chainFor(conversationId, config, { timing: chainTiming });
    const wantsRpcStarted = Date.now();
    steps.wants_chain_ms = wantsRpcStarted - wantsChainStarted;
    const openWants = (await config.rpc.invoke("archivekey.wants", {
      conversation_id: conversationId,
    })) as {
      wants?: {
        conversation_id?: string;
        key_id: string;
        requester_device_id: string;
        requester_user_id: string;
      }[];
    };

    // A GROUP'S WANTS ARRIVE WITH ITS ROOMS'. A room has no membership of its
    // own, so whoever answers for the group is the right party to answer for
    // its rooms — and a room's own "somebody is waiting" signal reaches only a
    // device with that exact room open, which is nobody most of the time. The
    // row names its conversation; a server too old to say means this one.
    steps.wants_rpc_ms = Date.now() - wantsRpcStarted;
    const servedWants = (openWants.wants ?? []).map(w => ({
      conversationId: w.conversation_id ?? conversationId,
      keyId: w.key_id,
      requesterDeviceId: w.requester_device_id,
      requesterUserId: w.requester_user_id,
    }));
    // ONLY THIS GROUP'S WANTS ARE ANSWERED HERE. The membership gate is this
    // group's chain, so it decides only for this group and the rooms this device
    // itself files under it; a want naming any other conversation is refused,
    // counted and never named. A room not yet synced here waits for a later pass.
    // MUTATION: not compared — another conversation's key is sealed to a member
    //   of this group.
    // Read only for a want naming another conversation than the one reconciled.
    let wantsChainOwner: string | undefined;
    const ownsWant = new Map<string, boolean>([[conversationId, true]]);
    const wants: typeof servedWants = [];
    let otherConversation = 0;
    for (const want of servedWants) {
      let owned = ownsWant.get(want.conversationId);
      if (owned === undefined) {
        wantsChainOwner ??= (await config.rooms.getParentGroupId(conversationId)) ?? conversationId;
        owned =
          want.conversationId === wantsChainOwner ||
          (await config.rooms.getParentGroupId(want.conversationId)) === wantsChainOwner;
        ownsWant.set(want.conversationId, owned);
      }
      if (owned) wants.push(want);
      else otherConversation++;
    }
    if (otherConversation > 0) {
      logger.warn("archiveCrypto.wants_other_conversation", {
        conversationId,
        refused: otherConversation,
      });
    }

    // A SESSION THE PEER CANNOT READ IS RETIRED BEFORE WE SEAL INTO IT AGAIN.
    //
    // Consumed here, at the last moment before sealing, because that is what
    // makes the next envelope a handshake instead of another ratchet message
    // the peer will refuse.
    //
    // RETIRED, NOT DELETED. The report can be about nothing more than a
    // handshake still in another mailbox — `no-session` is the ordinary state
    // of that — while the peer goes on writing to us under the very session
    // we would drop. Deleting it threw those envelopes away for good; retired,
    // it still opens them, and the next seal starts a new session regardless. Without this the pair deadlocks: the asker re-posts
    // the same want, we answer it with ciphertext built on a state they do not
    // have, and neither side can break the loop — the sender has no way to
    // observe the failure and the receiver has no way to repair it alone.
    const retireStarted = Date.now();
    const reports = this.unopenableReports.get(conversationId);
    if (reports) {
      // Taken, not copied: a report is spent by acting on it once. If the reset
      // does not help, the peer says so again with its next ask.
      this.unopenableReports.delete(conversationId);
      const mine: { peerUserId: string; peerDeviceId: string }[] = [];
      for (const [pair, namedUserId] of reports) {
        if (namedUserId !== config.selfUserId) continue; // addressed to another member
        const [, reporterUserId, reporterDeviceId] = pair.split("|");
        mine.push({ peerUserId: reporterUserId, peerDeviceId: reporterDeviceId });
      }
      if (mine.length > 0) {
        await config.db.runInTransaction(async tx => {
          for (const peer of mine) {
            await config.sessions.retire(peer.peerUserId, peer.peerDeviceId, tx);
          }
        });
        logger.info("archiveCrypto.session_reset_requested", {
          conversationId,
          peers: mine.map(p => `${p.peerUserId}:${p.peerDeviceId}`).join(","),
        });
      }
    }

    // MEMBERSHIP IS SETTLED BEFORE ANYTHING IS SEALED, AND THE ORDER IS THE FIX.
    //
    // This used to answer, notice it had refused someone, refresh the chain and
    // answer AGAIN. Both calls sealed. The first created the pairwise session
    // and produced a HANDSHAKE envelope; the second, with that session now in
    // place, produced an ordinary RATCHET envelope — and only the last one is
    // stored. The recipient received a ratchet message for a session it had
    // never been introduced to and refused it, correctly, forever.
    //
    // Sealing is the stateful, expensive half and it must happen exactly once.
    // So the question sealing depends on — who is a member — is answered first:
    // a want from someone our chain does not contain means our chain is behind
    // (the device that approved a member is the one guaranteed not to hold the
    // link admitting them), so refresh, and only then seal.
    const refreshStarted = Date.now();
    steps.wants_retire_ms = refreshStarted - retireStarted;
    const known = chain.kind === "verified" ? new Set(chain.members.map(m => m.userId)) : null;
    const unknownRequester = wants.some(w => !known || !known.has(w.requesterUserId));
    if (unknownRequester) {
      const refreshed = await this.chainFor(conversationId, config, {
        refresh: true,
        timing: chainTiming,
      });
      if (refreshed.kind === "verified") {
        logger.info("archiveCrypto.chain_refreshed_for_wants", {
          conversationId,
          wants: wants.length,
        });
        chain = refreshed;
      }
    }

    steps.wants_refresh_ms = Date.now() - refreshStarted;
    stepDone("wants_ms");

    // A WANT A QUEUED HAND-OVER ALREADY ANSWERS IS NOT ANSWERED AGAIN. The device that admitted a member has the key's hand-over
    // in its outbox; the newcomer's devices ask for the same key the moment they
    // see a message they cannot open, and this reconcile — running while that
    // row waits its turn — sealed it a second (and third) time: one ratchet step
    // per copy, an RPC each, the newcomer's key arriving in whichever came
    // first. Judged from the rows themselves (`queuedHandOverCovers`); a want the
    // row does not cover (a device it did not reach) is answered as ever.
    const coveredByQueued = new Set<(typeof wants)[number]>();
    // The rows those wants are left to: each made due now, so the
    // asker waits for the row's send and not for its backoff or the next boot.
    const relied = new Set<string>();
    if (chain.kind === "verified") {
      const queuedOf = new Map<string, { rows: QueuedHandOver[]; admissionKeyId: string | null }>();
      const ownPending = new Map<string, boolean>();
      for (const want of wants) {
        if (want.requesterDeviceId === config.selfDeviceId) continue; // counted as own, not answered
        // A device of this account whose hand-over is still to carry its keys: the package
        // answers it (every key held, in one sealing), not one sealing per want.
        // MUTATION: not asked — every want of a new own device is sealed on its own.
        if (want.requesterUserId === config.selfUserId) {
          let pending = ownPending.get(want.requesterDeviceId);
          if (pending === undefined) {
            pending = await config.ownHandOverPending(want.requesterDeviceId);
            ownPending.set(want.requesterDeviceId, pending);
          }
          if (pending) {
            coveredByQueued.add(want);
            continue;
          }
        }
        let queued = queuedOf.get(want.conversationId);
        if (!queued) {
          queued = {
            rows: await config.queuedHandOvers(want.conversationId),
            admissionKeyId: newestHeldArchiveKey(
              await config.archiveKeys.listForConversation(want.conversationId),
              chain.hashes.map(toBase64),
            ),
          };
          queuedOf.set(want.conversationId, queued);
        }
        const covering = handOverCovering(queued.rows, want, queued.admissionKeyId);
        if (covering) {
          coveredByQueued.add(want);
          relied.add(covering.outboxId);
        }
      }
      if (coveredByQueued.size > 0) {
        const woken = relied.size > 0 ? await config.wakeHandOvers([...relied]) : 0;
        logger.info("archiveCrypto.covered_by_queued", {
          conversationId,
          wants: coveredByQueued.size,
          keys: [...new Set([...coveredByQueued].map(w => w.keyId.slice(0, 8)))].join(","),
          rows: [...queuedOf.values()].reduce((n, q) => n + q.rows.length, 0),
          // Of the rows relied on, those that were waiting (backoff or parked)
          // and were made due now.
          woken,
        });
      }
    }

    // ONE PASS PER CONVERSATION THE WANTS NAME. The chain is the group's and its
    // rooms are authorised by it, so the membership gate is the same for all of
    // them — but the KEY is per conversation, and a room's want answered
    // against the group's key would seal something that cannot open what was
    // asked for.
    const byConversation = new Map<string, typeof wants>();
    for (const want of wants) {
      if (coveredByQueued.has(want)) continue;
      const list = byConversation.get(want.conversationId);
      if (list) list.push(want);
      else byConversation.set(want.conversationId, [want]);
    }

    const answered = { distributions: 0, notHeld: 0, notMembers: 0, unreachable: 0, own: 0 };
    for (const [wantConversationId, group] of byConversation) {
      const result = await answerArchiveWants(
        { conversationId: wantConversationId, wants: group, chain },
        {
          selfUserId: config.selfUserId,
          selfDeviceId: config.selfDeviceId,
          nowMs: () => config.serverTime.nowMs(),
          keyFor: async keyId => {
            const row = await config.archiveKeys.find(wantConversationId, keyId);
            return row
              ? { key: config.openKeyBytes(row.sealed_key), groupStateHash: row.group_state_hash }
              : null;
          },
          sealTo: (targets, plaintext) => config.sealTo(targets, plaintext, nowIso, nowMs),
          // THE SEALING MOVED REAL SESSIONS. Committed per key, before the next
          // key is sealed and before this key is uploaded: a failure to upload
          // leaves a session that is merely ahead — recoverable — rather than
          // an uploaded envelope whose sender forgot how it made it.
          commitSealed: async sessions => {
            const raise = await config.db.runInTransaction(tx =>
              config.direct.commitSessions(tx, sessions, nowIso),
            );
            await raise();
          },
          // Each key's seal, commit and raise in its targets' send lanes; the upload
          // after them holds none.
          inSendLanes: (devices, work) => inSessionSendLanes(config.selfUserId, devices, work),
          // Each key goes out as soon as its sessions are committed — see
          // `upload` — so nothing committed is left unsent behind a failure.
          upload: async distribution => {
            await config.rpc.invoke("archivekey.distribute", {
              conversation_id: wantConversationId,
              key_id: distribution.keyId,
              // The device that sealed these; a removed one is refused.
              sender_device_id: config.selfDeviceId,
              entries: distribution.entries.map(e => ({
                recipient_device_id: e.recipientDeviceId,
                share_id: e.shareId,
                sealed_share: e.sealedShare,
              })),
            });
          },
          trustFor: userId => this.trustFor(userId, config),
          newShareId: () => generateUUID(),
        },
      );

      answered.distributions += result.distributions.length;
      answered.notHeld += result.notHeld.length;
      answered.notMembers += result.notMembers.length;
      answered.unreachable += result.unreachable.length;
      answered.own += result.own;
    }

    stepDone("answer_ms");

    // EVERY REASON NAMED. `answered: 0` used to mean both "there was nothing to
    // answer" and "I refused to answer", which are different problems with
    // different fixes — and the log could not tell them apart, so neither could
    // I. `wants_seen` separates them; `not_members` and `chain` say which
    // refusal it was.
    logger.info("archiveCrypto.reconciled", {
      conversationId,
      collected: pulled.accepted.length,
      wanted: missing.length,
      wants_seen: wants.length,
      // Of those, this device's own — skipped, never a refusal.
      own_wants: answered.own,
      // Of those, already answered by a hand-over row waiting in the outbox:
      // skipped, named, never folded into "answered" or "not held".
      covered_by_queued: coveredByQueued.size,
      answered: answered.distributions,
      // Conversations the wants named, so a room served through its group is
      // visible as such rather than folded into the group's own number.
      want_convs: byConversation.size,
      not_held: answered.notHeld,
      not_members: answered.notMembers,
      unreachable: answered.unreachable,
      chain: chain.kind,
      reconcile_ms: Date.now() - reconcileStarted,
      ...steps,
      ...chainTimingFields(chainTiming),
    });

    if (reopenFailure) throw reopenFailure.error;
    return reopened;
  }

  /**
   * Open the archive rows that a newly-collected key made readable.
   *
   * OPENED FIRST, OFF THE LANE; WRITTEN IN ONE TURN. Each row
   * used to be opened and then written in a transaction of its own, so a
   * reopen of N rows queued N times on the FIFO write lane, each time behind
   * whatever the sync stream had queued meanwhile (4 rows,
   * 10.3 s of the 11.4 s waiting for turns). An archive open spends nothing —
   * no chain is stepped, no session moved — so every row is opened and sealed
   * for this device first, outside any transaction, and the writes (rows
   * opened and verdicts of rows still shut alike) are taken in one turn per
   * `REOPEN_ROWS_PER_TURN` rows. Each row is still written only if it holds
   * the version that was opened; one that moved is skipped and the others of
   * its turn are written.
   *
   * Keys and signers are read once per distinct key id and signer for this
   * call: in a local map, dropped at return (single-flight, nothing kept).
   */
  private async reopenWaitingArchive(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    nowIso: string,
  ): Promise<number> {
    // WHERE A REOPEN'S TIME GOES (8 rows took 9 s on a
    // newcomer's room). The key and signer reads, the opens, the seals; then the
    // write turns — whose wait for the lane is counted apart from the writes,
    // so "behind the sync" and "slow to write" are not one number. `turns` is
    // how many write turns the reopen took; `turns_ahead` how many write turns
    // completed between asking for each and entering it, summed — null when
    // the handle has no gauge.
    const startedAt = Date.now();
    const timing = {
      list_ms: 0,
      key_ms: 0,
      signer_ms: 0,
      open_ms: 0,
      seal_ms: 0,
      wait_ms: 0,
      write_ms: 0,
    };
    const waiting = await config.messages.listAwaitingGroupKey(
      conversationId,
      ARCHIVE_ENCRYPTION_VERSION,
      SEALED_MESSAGE_PREFIX,
    );
    timing.list_ms = Date.now() - startedAt;
    if (waiting.length === 0) return 0;

    // Read once per call, joined while in flight, and gone at return.
    const keyReads = new Map<string, ReturnType<ArchiveKeyRepository["find"]>>();
    const signerReads = new Map<string, Promise<Uint8Array | null>>();
    const timed = async <T>(read: Promise<T>, field: "key_ms" | "signer_ms"): Promise<T> => {
      const t = Date.now();
      try {
        return await read;
      } finally {
        timing[field] += Date.now() - t;
      }
    };
    const keysOnce = {
      find: (keyConversationId: string, keyId: string) => {
        const at = `${keyConversationId}|${keyId}`;
        let read = keyReads.get(at);
        if (!read) {
          read = timed(config.archiveKeys.find(keyConversationId, keyId), "key_ms");
          keyReads.set(at, read);
        }
        return read;
      },
    };
    const signerOnce = (userId: string) => {
      let read = signerReads.get(userId);
      if (!read) {
        read = timed(config.signerPublicKey(userId), "signer_ms");
        signerReads.set(userId, read);
      }
      return read;
    };

    // PHASE A — no transaction: open and seal every row, or name why it stays shut.
    type Shut = { row: UnopenedMessageRow; result: { reason: string; detail?: string } };
    // The author's card key an opened body carried, with the account its signature
    // verified: kept from the open to the row's write transaction, where it is
    // handed over with the row (never before it, never for a row not written).
    type CardKey = { senderUserId: string; key: { epoch: number; key: Uint8Array } };
    type Opened = { sealed: SealedReopenedBody; cardKey: CardKey | null };
    const opens: ({ row: UnopenedMessageRow } & Opened)[] = [];
    const shut: Shut[] = [];
    // ONE ROW'S OUTCOME, NEVER THE PASS'S. Every row ends as an open or
    // a shut entry: a verdict the readers return, or — for a row whose open or seal
    // threw — `reopen-failed`, logged with the error and recorded on that row alone
    // (it is listed again at the next pass, and its verdict cleared when it opens).
    // One throw used to end the call before ANY row was written, and before the
    // want and the answers that follow the reopen.
    const openOne = async (
      row: UnopenedMessageRow,
    ): Promise<{ open: Opened } | { shut: { reason: string; detail?: string } }> => {
      const receiveStarted = Date.now();
      const keyBefore = timing.key_ms;
      const signerBefore = timing.signer_ms;
      const result = await receiveArchiveMessage(
        { payload: row.encrypted_content, conversationId, rowSenderUserId: row.sender_id },
        {
          keys: keysOnce,
          openSealedKey: config.openKeyBytes,
          signerPublicKey: signerOnce,
        },
      );
      timing.open_ms +=
        Date.now() -
        receiveStarted -
        (timing.key_ms - keyBefore) -
        (timing.signer_ms - signerBefore);
      if (!result.ok) {
        if (result.reason === "sender-mismatch") {
          return {
            shut: senderMismatchVerdict(result.signedUserId, row.sender_id, conversationId),
          };
        }
        if (result.reason === "unknown-signer") {
          this.awaitSigner(conversationId, result.senderUserId, config);
        }
        return { shut: result };
      }
      const read = readGroupBody(result.plaintext, {
        ...rowExpectation(row, conversationId),
        suite: result.suite,
      });
      if (!read.ok) return { shut: read };
      const sealStarted = Date.now();
      try {
        return {
          open: {
            sealed: await sealReopenedBody(read.body, { directCrypto: config.direct }),
            cardKey: read.body.profileKey
              ? { senderUserId: result.senderUserId, key: read.body.profileKey }
              : null,
          },
        };
      } finally {
        timing.seal_ms += Date.now() - sealStarted;
      }
    };
    for (const row of waiting) {
      let outcome;
      try {
        outcome = await openOne(row);
      } catch (err) {
        // MUTATION: rethrown — one row stops the room's reopen, its want and its answers.
        // THIS DEVICE's error, not the sender's: logged as one, and nothing is
        // recorded for the row (`groupOpenState` answers null), so it is tried again.
        const detail = err instanceof Error ? err.message : String(err);
        logger.error("archiveCrypto.reopen_row_failed", err, {
          conversationId,
          messageId: row.message_id,
        });
        outcome = { shut: { reason: "reopen-failed", detail } };
      }
      if ("open" in outcome) opens.push({ row, ...outcome.open });
      else shut.push({ row, result: outcome.shut });
    }

    // A verdict is written only when it CHANGED: "still waiting for the
    // key" is what the row already says, and a verdict that stands is not
    // written again. Read once for every row that stays shut.
    // A fault of this device (state null) records nothing: the row stays as it
    // was and is listed again at the next pass.
    const verdicts = shut.flatMap(s => {
      const state = groupOpenState(s.result.reason, s.result.detail);
      return state === null || state === "awaiting-key" ? [] : [{ ...s, state }];
    });
    const recorded = await config.openState.statesFor(verdicts.map(v => v.row.message_id));
    type Write =
      | ({ kind: "open"; row: UnopenedMessageRow } & Opened)
      | {
          kind: "shut";
          row: UnopenedMessageRow;
          state: MessageOpenState;
          result: { reason: string; detail?: string };
        };
    const writes: Write[] = [
      ...opens.map(o => ({ kind: "open" as const, ...o })),
      ...verdicts
        .filter(v => recorded.get(v.row.message_id) !== v.state)
        .map(v => ({ kind: "shut" as const, row: v.row, state: v.state, result: v.result })),
    ];

    // PHASE B — the writes, one turn per chunk.
    const writeDeps = {
      messages: config.messages,
      attachments: config.attachments,
      openState: config.openState,
      addressedDevices: config.addressedDevices,
    };
    // Bound so a method call keeps its receiver; null when there is no gauge.
    const lanePosition = config.db.writeActivity
      ? () => config.db.writeActivity!().completed
      : null;
    let turns = 0;
    let turnsAhead: number | null = lanePosition ? 0 : null;
    let opened = 0;
    let writeFailed = 0;
    const writeOne = async (w: Write, tx: Tx): Promise<boolean> => {
      if (w.kind === "shut") {
        await config.openState.record(stillShutVerdict(w.row, w.state, w.result), tx);
        return false;
      }
      // A row that moved to another version meanwhile is not written: not opened.
      const written = await writeReopenedRow(tx, w.row, w.sealed, writeDeps);
      // The key of a row that was written, in the transaction that wrote it.
      // MUTATION: not handed over — a message that waited for its archive key opens
      //   with no name on it, which is every message of a newcomer's first read.
      if (written && w.cardKey) {
        await config.onMessageCardKey?.(w.cardKey.senderUserId, w.cardKey.key, tx);
      }
      return written;
    };
    // A ROW'S WRITE THAT THROWS IS THAT ROW'S OUTCOME: its chunk rolls
    // back, and the chunk's rows are written again one turn each, so the throw is
    // pinned on the row that raised it — logged as this device's error with the
    // error — and every other row, of this chunk and of the later ones, is written.
    // Nothing is recorded for it: a write that failed here says nothing about
    // the message, which was `refused` for good when it was recorded so; the row
    // keeps what it had and is tried again at the next pass.
    const writeAlone = async (w: Write): Promise<number> => {
      try {
        return (await config.db.runInTransaction(tx => writeOne(w, tx))) ? 1 : 0;
      } catch (err) {
        logger.error("archiveCrypto.reopen_row_write_failed", err, {
          conversationId,
          messageId: w.row.message_id,
          reason: "reopen-write-failed",
        });
        writeFailed += 1;
        return 0;
      }
    };
    for (let at = 0; at < writes.length; at += REOPEN_ROWS_PER_TURN) {
      const chunk = writes.slice(at, at + REOPEN_ROWS_PER_TURN);
      const asked = Date.now();
      const positionAsked = lanePosition?.() ?? null;
      let turn: { written: number; entered: number; positionEntered: number | null };
      try {
        turn = await config.db.runInTransaction(async tx => {
          const entered = Date.now();
          const positionEntered = lanePosition?.() ?? null;
          let written = 0;
          for (const w of chunk) if (await writeOne(w, tx)) written += 1;
          return { written, entered, positionEntered };
        });
      } catch (err) {
        // MUTATION: rethrown — the chunk's rows and every later chunk stay unwritten.
        logger.warn("archiveCrypto.reopen_chunk_failed", {
          conversationId,
          rows: chunk.length,
          error: err instanceof Error ? err.message : String(err),
        });
        const entered = Date.now();
        let written = 0;
        for (const w of chunk) written += await writeAlone(w);
        turn = { written, entered, positionEntered: null };
        turns += chunk.length;
      }
      turns += 1;
      opened += turn.written;
      timing.wait_ms += turn.entered - asked;
      timing.write_ms += Date.now() - turn.entered;
      if (turnsAhead !== null && positionAsked !== null && turn.positionEntered !== null) {
        turnsAhead += turn.positionEntered - positionAsked;
      }
    }
    logger.info("archiveCrypto.reopened", {
      conversationId,
      found: waiting.length,
      opened,
      // Rows whose open or seal threw, and whose write threw: each recorded on its row.
      reopen_failed: shut.filter(x => x.result.reason === "reopen-failed").length,
      write_failed: writeFailed,
      total_ms: Date.now() - startedAt,
      turns,
      turns_ahead: turnsAhead,
      ...timing,
    });
    return opened;
  }

  private async reopenWaiting(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    nowIso: string,
  ): Promise<number> {
    const waiting = await config.messages.listAwaitingGroupKey(
      conversationId,
      GROUP_V2_ENCRYPTION_VERSION,
      SEALED_MESSAGE_PREFIX,
    );
    if (waiting.length === 0) return 0;

    let opened = 0;
    for (const row of waiting) {
      // Asked here too, before the reader (see `sentByThisDevice`): a row of
      // this device's own, written before the live apply asked, is labelled
      // for what it is and leaves this list for good.
      if (this.sentByThisDevice(row.encrypted_content, row.sender_id, config)) {
        await this.noteStillShut(row, { reason: "sent-by-this-device" }, config);
        continue;
      }
      // Read, open and write back in ONE transaction. The chain is read through
      // it, so a live apply cannot step the same chain between this read and
      // the save and have its position written over (see `receiveGroupMessage`).
      // A row whose transaction throws is that row's outcome: rolled
      // back (no chain stepped), recorded `reopen-failed` and logged, and the pass
      // goes on to the next row.
      let shut: typeof SETTLED | typeof STILL_SHUT | null;
      try {
        shut = await this.reopenOneWaiting(row, conversationId, config, nowIso);
      } catch (err) {
        // MUTATION: rethrown — one row stops every later row of the room's reopen.
        // THIS DEVICE's error: logged as one; nothing is recorded for the row,
        // which keeps what it had and is tried again at the next pass.
        logger.error("groupCrypto.reopen_row_failed", err, {
          conversationId,
          messageId: row.message_id,
          reason: "reopen-failed",
        });
        continue;
      }
      // Settled by someone else, or still shut with its verdict written: either
      // way not opened here.
      if (shut === SETTLED || shut === STILL_SHUT) continue;
      opened += 1;
    }

    // `found` and `still_waiting` are two different facts, and the field used
    // to carry only the first under the name of the second: `waiting` was the
    // size of the batch BEFORE opening it, so a clean pass that opened
    // everything read as "one message is still stuck". Misread in this very
    // codebase while diagnosing something else.
    logger.info("groupCrypto.reconciled", {
      conversationId,
      found: waiting.length,
      opened,
      still_waiting: waiting.length - opened,
    });
    return opened;
  }

  /** One waiting sender-key row: read, open and write back in its own transaction. */
  private async reopenOneWaiting(
    row: UnopenedMessageRow,
    conversationId: string,
    config: GroupMessageCryptoConfig,
    nowIso: string,
  ): Promise<typeof SETTLED | typeof STILL_SHUT | null> {
    return config.db.runInTransaction(async tx => {
      // STILL THE ROW THAT WAS LISTED, read in this transaction (as the
      // direct reopen does). A live delivery can open it, or an edit replace
      // it, between the list and here; opening the listed bytes again would
      // then read as a replay and write "unopenable" over an open row.
      const current = await config.messages.findVersionById(row.message_id, tx);
      if (!current || current.encrypted_content !== row.encrypted_content) return SETTLED;
      const result = await receiveGroupMessage(
        { payload: row.encrypted_content, conversationId, nowIso, tx },
        { keys: config.senderKeys },
      );
      // A refusal's verdict is written HERE, in the transaction that re-read
      // the row: written after it, a live open landing in between would be
      // overwritten by a verdict about bytes it already opened.
      if (!result.ok) return this.recordStillShut(tx, row, result, config);
      // Not committed either: the chain is not stepped for a refused row.
      const mismatch = signedSenderMismatch(result.senderUserId, row.sender_id, conversationId);
      if (mismatch) return this.recordStillShut(tx, row, mismatch, config);
      // Checked before the commit, like the sender: a body bound to another
      // message steps no chain.
      const read = readGroupBody(result.plaintext, {
        ...rowExpectation(row, conversationId),
        suite: result.suite,
      });
      if (!read.ok) return this.recordStillShut(tx, row, read, config);
      // Sealed here: the open that produced the body reads and steps the
      // chain through this transaction, and the seal follows the open.
      const sealed = await sealReopenedBody(read.body, { directCrypto: config.direct });
      // The row first, then the chain step it made readable — together, or
      // the next message from that member opens against a chain that already
      // spent the key it needs. A row that no longer holds this version
      // writes nothing, and then nothing is stepped for it.
      const written = await writeReopenedRow(tx, row, sealed, {
        messages: config.messages,
        attachments: config.attachments,
        openState: config.openState,
        addressedDevices: config.addressedDevices,
      });
      if (!written) return SETTLED;
      await result.commit(tx);
      // The author's card key with the row it rode, as the live open hands it over:
      // owned by the account the chain's signature proved.
      // MUTATION: not handed over — a message that waited for its sender key opens
      //   with no name on it.
      if (read.body.profileKey) {
        await config.onMessageCardKey?.(result.senderUserId, read.body.profileKey, tx);
      }
      return null;
    });
  }

  /**
   * The chain as THIS device verifies it — never as the gateway presents it.
   *
   * ONE FETCH WHEN WE HOLD NOTHING USABLE, THEN THE ANSWER STANDS.
   *
   * Only the author of a link stores it locally; every other member learns the
   * chain by asking. Without this, a member who was invited into a group could
   * not read or send in it until they happened to open the admin card that
   * refreshes the chain for its own display — a correctness requirement resting
   * on a screen nobody has to visit.
   *
   * The refusal is still real: a group whose chain is genuinely absent stays
   * `empty`, and the send fails. What changes is that the failure means "there
   * is no chain" rather than "this device never asked". Same shape as `open`'s
   * single pull — no loop, because a second identical request cannot answer
   * differently.
   */
  async cardSealingKey(groupId: string, storedKeyId: string | null): Promise<CardSealingKey> {
    const config = await this.config();
    const chain = await this.chainFor(groupId, config);
    if (chain.kind !== "verified") return { kind: "unverified", chain: chain.kind };
    if (!chain.members.some(m => m.userId === config.selfUserId)) return { kind: "not-a-member" };
    const eras = writableArchiveEras(chain);
    const held = await config.archiveKeys.listForConversation(groupId);
    const writable = newestWritable(held, eras);
    const storedRow = storedKeyId === null ? null : held.find(row => row.key_id === storedKeyId);
    return {
      kind: "verified",
      writable: writable
        ? openHandedArchiveKey({
            groupId,
            keyId: fromBase64(writable.key_id),
            key: config.openKeyBytes(writable.sealed_key),
          })
        : null,
      stored:
        storedKeyId === null
          ? null
          : !storedRow
            ? "not-held"
            : storedRow.group_state_hash !== null && eras.includes(storedRow.group_state_hash)
              ? "writable"
              : "closed",
    };
  }

  async sealOwnCard(input: {
    key: ArchiveKey;
    epoch: number;
    cardKey: Uint8Array;
  }): Promise<Uint8Array> {
    const config = await this.config();
    // Unsealed for this one signature and zeroed after it, as a send's is; a
    // locked phone throws here and the outbox holds the row for the unlock.
    const signingSecretKey = await config.accountSigningSecretKey();
    try {
      return sealGroupCard({
        archiveKey: input.key,
        ownerUserId: config.selfUserId,
        ownerDeviceId: config.selfDeviceId,
        epoch: input.epoch,
        cardKey: input.cardKey,
        signingSecretKey,
        nonce: config.freshBytes(24),
      });
    } finally {
      signingSecretKey.fill(0);
    }
  }

  async openMemberCard(input: {
    groupId: string;
    ownerUserId: string;
    archiveKeyId: string;
    sealed: Uint8Array;
  }): Promise<MemberCardOpened> {
    const config = await this.config();
    // Decoding never refuses: only the right length is a key id.
    const keyId = fromBase64(input.archiveKeyId);
    if (keyId.length !== ARCHIVE_KEY_ID_BYTES) return { ok: false, reason: "malformed" };
    const row = await config.archiveKeys.find(input.groupId, input.archiveKeyId);
    if (!row) return { ok: false, reason: "awaiting-key" };
    // The PINNED account key, never one served with the card: a key the server
    // chose would verify whatever the server filed.
    const signer = await config.signerPublicKey(input.ownerUserId);
    if (!signer) return { ok: false, reason: "unknown-signer" };
    return openGroupCard({
      // The stored key is checked against its id again on the way out of storage.
      archiveKey: openHandedArchiveKey({
        groupId: input.groupId,
        keyId,
        key: config.openKeyBytes(row.sealed_key),
      }),
      ownerUserId: input.ownerUserId,
      sealed: input.sealed,
      signerPublicKey: signer,
    });
  }

  async wantArchiveKeys(conversationId: string, keyIds: readonly string[]): Promise<number> {
    const config = await this.config();
    const wanted = [...new Set(keyIds)];
    let missing = await config.archiveKeys.missingKeyIds(conversationId, wanted);
    if (missing.length === 0) return 0;
    // The group's own links first: what they give needs nobody's phone.
    try {
      const walked = await this.walkArchiveKeys(conversationId, missing);
      if (walked.length > 0) {
        // MUTATION: not read again — keys the walk just stored are asked of the
        //   group all the same.
        missing = await config.archiveKeys.missingKeyIds(conversationId, wanted);
      }
    } catch (error) {
      // A links read that failed must not cost the ask.
      logger.warn("archiveCrypto.walk_failed", {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (missing.length === 0) return 0;
    // Posted to the group, as a message's want is: whichever holder is online, or
    // connects next, answers. Nobody is named, so nobody's phone is woken for a name.
    await config.rpc.invoke("archivekey.want", {
      conversation_id: conversationId,
      device_id: config.selfDeviceId,
      key_ids: missing,
    });
    return missing.length;
  }

  /**
   * Walks that reached everything they could and still left a key wanted, by
   * conversation: the keys held when it ended, and when. In memory only — a
   * restart walks again, once.
   */
  private readonly hopelessWalks = new Map<string, { held: string; at: number }>();

  async linkArchiveKeys(
    conversationId: string,
    requestKey: string,
  ): Promise<{ filed: number; known: number }> {
    const config = await this.config();
    const held = await config.archiveKeys.listForConversation(conversationId);
    // Fewer than two keys with a known state: no pair exists, and nothing is read
    // — not even the chain, which may have to be fetched.
    if (held.filter(row => row.group_state_hash !== null).length < 2) {
      return { filed: 0, known: 0 };
    }
    const chain = await this.chainFor(conversationId, config);
    // Which key is the newer is the chain's to say. Unverified, nothing is guessed:
    // a link the wrong way round hands a removed member every later key.
    // MUTATION: an unverified chain answered as "nothing to file" — the row
    //   settles, and the links are never filed once the chain verifies.
    if (chain.kind !== "verified") throw new ArchiveKeyLinkWaitingError("chain-unverified");
    const pairs = archiveKeyLinkPairs(
      held,
      chain.hashes.map(hash => toBase64(hash)),
    );
    const pairKey = (pair: ArchiveKeyLinkPair) => `${pair.keyId}>${pair.prevKeyId}`;
    const ledger = new Set(
      (await config.archiveKeys.listLinkedPairs(conversationId)).map(
        row => `${row.key_id}>${row.prev_key_id}`,
      ),
    );
    // MUTATION: the ledger not consulted — every pass reads the server again for
    //   pairs it already saw standing.
    const owed = pairs.filter(pair => !ledger.has(pairKey(pair)));
    const known = pairs.length - owed.length;
    if (owed.length === 0) return { filed: 0, known };
    if (!chain.members.some(m => m.userId === config.selfUserId)) {
      throw new ArchiveKeyLinkWaitingError("not-in-chain");
    }

    const rowOf = new Map(held.map(row => [row.key_id, row]));
    const opened = new Map<string, ArchiveKey>();
    const keyOf = (keyId: string): ArchiveKey => {
      let key = opened.get(keyId);
      if (!key) {
        const row = rowOf.get(keyId);
        if (!row) throw new Error("linkArchiveKeys: a pair names a key that is not held");
        // Checked against its id again on the way out of storage.
        key = openHandedArchiveKey({
          groupId: conversationId,
          keyId: fromBase64(keyId),
          key: config.openKeyBytes(row.sealed_key),
        });
        opened.set(keyId, key);
      }
      return key;
    };

    // WHAT ALREADY STANDS. Another member, or another device of this account, may
    // have filed the same pair: a link that verifies is as good as one of ours,
    // and one that does not (junk, or sealed for another pair) changes nothing.
    let served: Awaited<ReturnType<typeof readArchiveKeyLinks>>;
    try {
      served = await readArchiveKeyLinks(config.rpc, conversationId, [
        ...new Set(owed.map(pair => pair.keyId)),
      ]);
    } catch (err) {
      throw linkWaitOr(err);
    }
    const signerKeysOf = linkSignerKeys(chain, config);
    const owedByKey = new Map(owed.map(pair => [pairKey(pair), pair]));
    const standing = new Map<string, ArchiveKeyLinkPair>();
    for (const link of served) {
      const at = `${link.key_id}>${link.prev_key_id}`;
      const pair = owedByKey.get(at);
      if (!pair || standing.has(at)) continue;
      const sealed = sealedLinkBytes(link.sealed);
      if (!sealed) continue;
      // MUTATION: a served row counted without opening it — any member files junk
      //   for a pair, and no real link for it is ever written.
      const verdict = openArchiveKeyLink({
        conversationId,
        newer: keyOf(pair.keyId),
        prevKeyId: fromBase64(pair.prevKeyId),
        sealed,
        signerKeysOf,
      });
      if (verdict.ok) standing.set(at, pair);
    }
    if (standing.size > 0) {
      await config.db.runInTransaction(tx =>
        config.archiveKeys.recordLinkedPairs(
          conversationId,
          [...standing.values()].map(pair => ({ key_id: pair.keyId, prev_key_id: pair.prevKeyId })),
          tx,
        ),
      );
    }
    const toFile = owed.filter(pair => !standing.has(pairKey(pair)));
    if (toFile.length === 0) {
      logger.info("archiveCrypto.links_standing", { conversationId, standing: standing.size });
      return { filed: 0, known: known + standing.size };
    }

    // Sealed with the account's key, unsealed for these signatures and zeroed
    // after them, as a send's is; a locked phone throws here and the row waits.
    const links: { key_id: string; prev_key_id: string; sealed: string }[] = [];
    const signingSecretKey = await config.accountSigningSecretKey();
    try {
      for (const pair of toFile) {
        links.push({
          key_id: pair.keyId,
          prev_key_id: pair.prevKeyId,
          sealed: toBase64(
            sealArchiveKeyLink({
              conversationId,
              newer: keyOf(pair.keyId),
              older: keyOf(pair.prevKeyId),
              signerUserId: config.selfUserId,
              signerDeviceId: config.selfDeviceId,
              signingSecretKey,
              nonce: config.freshBytes(24),
            }),
          ),
        });
      }
    } finally {
      signingSecretKey.fill(0);
    }

    let filed = 0;
    for (let from = 0; from < links.length; from += ARCHIVE_KEY_LINK_WRITE_BATCH) {
      const batch = links.slice(from, from + ARCHIVE_KEY_LINK_WRITE_BATCH);
      // A new request key per call: each try seals again, under a fresh nonce.
      const nonce = `${requestKey}:${generateUUID()}`;
      try {
        await config.rpc.invoke(
          ARCHIVE_KEY_LINK_OP,
          {
            conversation_id: conversationId,
            nonce,
            sender_device_id: config.selfDeviceId,
            links: batch,
          },
          { idempotencyKey: nonce },
        );
      } catch (err) {
        if (refusalReasonOf(err) === "link_budget") {
          // This account has filed all the links the server keeps for one member
          // here. Final for this row: asking again changes nothing, and what is
          // missing is still asked of the members' devices.
          logger.warn("archiveCrypto.link_budget", {
            conversationId,
            filed,
            unfiled: links.length - from,
          });
          return { filed, known: known + standing.size };
        }
        throw linkWaitOr(err);
      }
      // Recorded per call, so a failure of a later call repeats only what is left.
      await config.db.runInTransaction(tx =>
        config.archiveKeys.recordLinkedPairs(
          conversationId,
          batch.map(link => ({ key_id: link.key_id, prev_key_id: link.prev_key_id })),
          tx,
        ),
      );
      filed += batch.length;
    }
    logger.info("archiveCrypto.links_filed", {
      conversationId,
      filed,
      standing: standing.size,
      known,
    });
    return { filed, known: known + standing.size };
  }

  async walkArchiveKeys(
    conversationId: string,
    wantedKeyIds: readonly string[],
  ): Promise<string[]> {
    const config = await this.config();
    const rows = await config.archiveKeys.listForConversation(conversationId);
    const heldRows = new Map(rows.map(row => [row.key_id, row.sealed_key]));
    const wanted = new Set(wantedKeyIds.filter(id => !heldRows.has(id)));
    // Nothing wanted, or no key to walk from: no read.
    if (wanted.size === 0 || heldRows.size === 0) return [];

    // A walk that reached everything it could is not repeated while the keys held
    // are the same: only a link filed since could change its answer.
    const hopeless = this.hopelessWalks.get(conversationId);
    if (
      hopeless &&
      hopeless.held === [...heldRows.keys()].sort().join(",") &&
      Date.now() - hopeless.at < ARCHIVE_KEY_WALK_QUIET_MS
    ) {
      return [];
    }

    const chain = await this.chainFor(conversationId, config);
    // Who may have signed a link is the chain's to say: unverified, none is judged.
    if (chain.kind !== "verified") return [];
    const signerKeysOf = linkSignerKeys(chain, config);

    const keys = new Map<string, ArchiveKey>();
    const keyOf = (keyId: string): ArchiveKey | null => {
      const cached = keys.get(keyId);
      if (cached) return cached;
      const sealedKey = heldRows.get(keyId);
      if (sealedKey === undefined) return null;
      const key = openHandedArchiveKey({
        groupId: conversationId,
        keyId: fromBase64(keyId),
        key: config.openKeyBytes(sealedKey),
      });
      keys.set(keyId, key);
      return key;
    };

    const stored: string[] = [];
    const refused = new Map<string, number>();
    let frontier = [...heldRows.keys()];
    let exhausted = false;
    const nowIso = new Date().toISOString();
    try {
      // Breadth first from the keys held: each round asks for the links sealed
      // under the keys reached in the round before. Bounded by the keys stored
      // (`ARCHIVE_KEY_WALK_MAX_KEYS`): every round but the last stores at least
      // one, so the rounds are bounded with them.
      while (wanted.size > 0 && stored.length < ARCHIVE_KEY_WALK_MAX_KEYS) {
        let served: Awaited<ReturnType<typeof readArchiveKeyLinks>>;
        try {
          served = await readArchiveKeyLinks(config.rpc, conversationId, frontier);
        } catch (err) {
          // The server does not hold this account a member (yet, or any more):
          // there is nothing to read, and the ask that follows says the same.
          if (refusalReasonOf(err) === "not_a_participant") break;
          throw err;
        }
        const reached: { keyId: string; key: ArchiveKey; under: string }[] = [];
        const taken = new Set<string>();
        for (const link of served) {
          if (stored.length + reached.length >= ARCHIVE_KEY_WALK_MAX_KEYS) break;
          // A key already held (or just taken from another member's row for the
          // same pair) is not news.
          if (heldRows.has(link.prev_key_id) || taken.has(link.prev_key_id)) continue;
          const prevKeyId = fromBase64(link.prev_key_id);
          const sealed = sealedLinkBytes(link.sealed);
          // Only a link sealed under a key held here can be opened.
          const newer = keyOf(link.key_id);
          if (!newer || !sealed || prevKeyId.length !== ARCHIVE_KEY_ID_BYTES) {
            refused.set("malformed", (refused.get("malformed") ?? 0) + 1);
            continue;
          }
          // Nothing is stored that did not pass every check: opened under the
          // held key for this very pair, carrying the key the row names, signed
          // by an account the chain has named.
          const verdict = openArchiveKeyLink({
            conversationId,
            newer,
            prevKeyId,
            sealed,
            signerKeysOf,
          });
          if (!verdict.ok) {
            // Another member's row for the same pair may stand beside it: go on.
            refused.set(verdict.reason, (refused.get(verdict.reason) ?? 0) + 1);
            continue;
          }
          taken.add(link.prev_key_id);
          reached.push({ keyId: link.prev_key_id, key: verdict.older, under: link.key_id });
        }
        if (reached.length === 0) {
          // Every link sealed under a key held here was read, and none gave a new key.
          exhausted = true;
          break;
        }
        const sealedKeys = reached.map(found => config.sealKeyBytes(found.key.key));
        // One transaction for the round: each key with the link that gave it.
        await config.db.runInTransaction(async tx => {
          for (const [at, found] of reached.entries()) {
            await config.archiveKeys.save(
              {
                conversation_id: conversationId,
                key_id: found.keyId,
                sealed_key: sealedKeys[at],
                created_at: nowIso,
                // NO ERA. Which membership state a key was minted for is its
                // writer's word, and a link does not carry it. Unplaced, the key
                // opens what was written under it and is never one to write
                // with or to link from: both need the era vouched by the chain.
                group_state_hash: null,
              },
              tx,
            );
          }
          await config.archiveKeys.recordLinkedPairs(
            conversationId,
            reached.map(found => ({ key_id: found.under, prev_key_id: found.keyId })),
            tx,
          );
        });
        frontier = [];
        for (const [at, found] of reached.entries()) {
          heldRows.set(found.keyId, sealedKeys[at]);
          keys.set(found.keyId, found.key);
          wanted.delete(found.keyId);
          stored.push(found.keyId);
          frontier.push(found.keyId);
        }
      }
    } finally {
      // Once, for every round that stored: a row waiting for one of these keys is
      // due now. Also when a later read failed — what was stored is stored.
      if (stored.length > 0) {
        config.emitter.emitImmediate(ARCHIVE_KEYS_COLLECTED, { conversationId });
      }
    }
    if (wanted.size > 0 && exhausted) {
      this.hopelessWalks.set(conversationId, {
        held: [...heldRows.keys()].sort().join(","),
        at: Date.now(),
      });
    } else {
      this.hopelessWalks.delete(conversationId);
    }
    logger.info("archiveCrypto.walked", {
      conversationId,
      stored: stored.length,
      still_wanted: wanted.size,
      // Categories and counts only: nothing of a link is logged.
      refused: [...refused].map(([reason, n]) => `${reason}:${n}`).join(","),
    });
    return stored;
  }

  private async chainFor(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    opts: { refresh?: boolean; timing?: ChainTiming; localOnly?: boolean } = {},
  ): Promise<ChainVerdict> {
    const timing = opts.timing;
    // A ROOM HAS NO CHAIN OF ITS OWN — it uses its parent group's.
    //
    // A room's membership IS the group's membership; that invariant is enforced
    // elsewhere and there is nothing independent for a second chain to record.
    // Giving each room its own would mean every membership change had to extend
    // N+1 chains in lockstep, and the room whose extension failed would become
    // unsendable while the group looked fine.
    //
    // Rooms were created with no chain at all, so every send into one was
    // refused with "group state is empty" — the room existed, was visible to
    // everyone, and could not carry a single message.
    //
    // The sender KEY stays keyed on the room, because an epoch is per-stream.
    // Only the authorisation it binds to is the group's.
    const chainOwner = (await config.rooms.getParentGroupId(conversationId)) ?? conversationId;
    const forkedAt = this.forkedChains.get(chainOwner);
    if (forkedAt !== undefined) return { kind: "forked", atSeq: forkedAt };
    // "VERIFIED" IS NOT "COMPLETE". A valid prefix of the chain verifies — every
    // link signed, every hash linked — and is still missing whatever landed
    // after it. So a local chain that checks out is not a reason to skip the
    // fetch when the caller has evidence it is behind; `refresh` is that
    // evidence, and it comes from a pulled key bound to a state this device
    // has never seen.
    //
    // THE MARK IS SPENT ONLY BY A FETCH THAT ANSWERED. It was cleared before the
    // fetch, so a fetch that failed — a member re-invited and opening the group
    // before their acceptance landed, refused as not a participant — lost the
    // only evidence the local copy was behind, and every send after it bound
    // its key to the head from before they left: the others could not open it
    // (seen on a phone). A failed fetch now throws with the mark kept.
    // A forced refresh has its own reason the copy is behind, found at this
    // step: it joins only a fetch that began after it asked.
    const askedAt = ++this.chainClock;
    const stale = this.staleChains.has(chainOwner);
    if (!opts.refresh && !stale) {
      const verdict = await this.verifyLocalChain(chainOwner, config, timing);
      if (verdict.kind === "verified") return verdict;
    }
    // Asked to answer from what this device holds (a seal at the tap): the fetch below waits on
    // the network, so it is refused, never waited for; the outbox seals the message instead.
    // MUTATION: fetched anyway — the tap, and every pass that waits for its seal, waits on it.
    if (opts.localOnly) throw new SealNeedsNetworkError(conversationId);

    // ONE FETCH OF A CHAIN AT A TIME, JOINED — and nothing kept once it lands.
    // Two key hand-overs released by the same link (a group and its room share
    // the group's chain) each fetched, verified and stored the whole chain at
    // once, queued on the same write lock. A fetch in
    // flight is joined only if it began after the chain was last marked stale
    // and, for a forced refresh, after this read asked: one that began before
    // cannot be trusted to hold what the mark, or the caller's reason, is
    // about. Not a cache: the entry is dropped the moment the fetch settles.
    const fetchChain = async (): Promise<{
      served: Awaited<ReturnType<typeof refreshGroupState>>;
      startedAt: number;
      step: number;
    }> => {
      const inFlight = this.chainFetches.get(chainOwner);
      const joinableAfter = Math.max(
        this.staleMarkedAt.get(chainOwner) ?? 0,
        opts.refresh ? askedAt : 0,
      );
      if (inFlight && inFlight.step > joinableAfter) {
        if (timing) timing.fetches_joined += 1;
        return {
          served: await inFlight.promise,
          startedAt: inFlight.startedAt,
          step: inFlight.step,
        };
      }
      const step = ++this.chainClock;
      const startedAt = Date.now();
      const promise = refreshGroupState(
        {
          // The OWNER's id, not the room's: fetching a room's chain asks for
          // something that does not exist and would answer "empty" forever.
          conversationId: chainOwner,
          selfUserId: config.selfUserId,
          selfAccountPublicKey: config.selfAccountPublicKey,
        },
        {
          db: config.db,
          groupState: config.groupState,
          peerTrust: config.peerTrust,
          rpc: config.rpc,
          vanishProofHolds: config.vanishProofHolds,
        },
      );
      const entry = { step, startedAt, promise };
      this.chainFetches.set(chainOwner, entry);
      let fetched: Awaited<ReturnType<typeof refreshGroupState>>;
      try {
        fetched = await promise;
      } finally {
        if (this.chainFetches.get(chainOwner) === entry) this.chainFetches.delete(chainOwner);
      }
      if (timing) {
        timing.fetches += 1;
        timing.fetch_rpc_ms += fetched.timing.rpc_ms;
        timing.fetch_anchors_ms += fetched.timing.anchors_ms;
        timing.fetch_verify_ms += fetched.timing.verify_ms;
        timing.fetch_store_wait_ms += fetched.timing.store_wait_ms;
        timing.fetch_store_ms += fetched.timing.store_ms;
        timing.fetch_signatures_checked += fetched.timing.signatures_checked;
      }
      return { served: fetched, startedAt, step };
    };
    let fetchedNow = await fetchChain();
    let served = fetchedNow.served;
    this.noteServedMembers(chainOwner, fetchedNow.startedAt, served);
    // A MARK THAT ARRIVED WHILE THIS FETCH RAN — a removal landing mid-read —
    // is about a change the answer may not hold, and this very call may be the
    // send about to bind a key to it. Read once more, from a fetch that began
    // after the mark (its announcement comes after the link is committed, so
    // that one holds it). Once: a stream of marks must not hold the call.
    if ((this.staleMarkedAt.get(chainOwner) ?? 0) > fetchedNow.step) {
      fetchedNow = await fetchChain();
      served = fetchedNow.served;
      this.noteServedMembers(chainOwner, fetchedNow.startedAt, served);
    }
    if (served.verdict.kind === "forked") {
      // Two histories for one group: evidence, not a hiccup. Said loudly and
      // held, and neither history is answered as verified.
      this.forkedChains.set(chainOwner, served.verdict.atSeq);
      logger.error("groupCrypto.chain_forked", undefined, {
        conversationId: chainOwner,
        atSeq: served.verdict.atSeq,
      });
      return served.verdict;
    }
    // The server answered: the mark is spent — by a fetch that began after it
    // and no other. A mark set while this fetch was already running (a removal
    // landing mid-read) is about a change it never saw, and it stays: spent anyway, the next send would bind its key to the
    // head from before the removal and hand it to the member removed.
    //
    // A chain it serves that still does not verify is NOT a reason to refuse
    // every send — any member can publish an unverifiable link, and refusing
    // would let one member freeze the group. The local copy stands, as it
    // always has; the finding is logged.
    if (fetchedNow.step > (this.staleMarkedAt.get(chainOwner) ?? 0)) {
      this.staleChains.delete(chainOwner);
    }
    if (served.verdict.kind === "key-mismatch") {
      // Evidence of a lie — in the chain, or in a key this device verified —
      // said as loudly as a fork, so a group frozen by it is diagnosable rather
      // than looking like a flaky send (3111).
      logger.error("groupCrypto.chain_key_mismatch", undefined, {
        conversationId: chainOwner,
        atSeq: served.verdict.atSeq,
        memberUserId: served.verdict.userId,
      });
    } else if (served.verdict.kind !== "verified" && served.verdict.kind !== "empty") {
      logger.warn("groupCrypto.served_chain_unverifiable", { kind: served.verdict.kind });
    }
    return this.verifyLocalChain(chainOwner, config, timing);
  }

  private async verifyLocalChain(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    timing?: ChainTiming,
  ): Promise<ChainVerdict> {
    const readStarted = Date.now();
    const rows = await config.groupState.findChain(conversationId);
    if (timing) timing.local_read_ms += Date.now() - readStarted;
    if (rows.length === 0) return { kind: "empty" };

    // A stored link that does not parse is this group's verdict, never a throw
    // out of a pass over many (`refreshGroupState` names it the same way).
    const parsed = parseGroupStateChain(rows);
    if (!parsed.ok) {
      noteUnreadable(conversationId, parsed.atSeq, parsed.reason);
      return { kind: "unreadable", atSeq: parsed.atSeq, reason: parsed.reason };
    }
    const links = parsed.links;

    // EVERY STORED LINK'S SIGNATURE WAS CHECKED WHEN IT WAS STORED — a link
    // reaches this table only after the whole chain it came in verified
    // (`refreshGroupState` → `appendNew`), or as a genesis this device signed
    // (`createGroup`). So reading it replays the chain — position, linkage,
    // authorisation, hashes — and checks no signature again: that was a strict
    // Ed25519 verify per link per read, on every send, reconcile and hand-over
    // (`verifyGroupStateChain`).
    //
    // No signature again — but every recorded key against the keys this device
    // holds NOW (3111): one it has verified since the chain was stored, by a
    // safety number or a direct chat, is held against it too. Equality only, and
    // a member it holds no key for (a contact who vanished) is simply not
    // compared — the chain it verified stays readable.
    const keysStarted = Date.now();
    const named = Array.from(new Set(links.flatMap(l => l.members.map(m => m.userId)))).filter(
      id => id !== config.selfUserId,
    );
    const held = new Map(
      (await config.peerTrust.findAccountIdentitiesFor(named)).map(a => [
        a.peer_user_id,
        fromBase64(a.account_public_key),
      ]),
    );
    if (timing) timing.local_read_ms += Date.now() - keysStarted;
    const verifyStarted = Date.now();
    const verdict = verifyGroupStateChain(conversationId, links, id => held.get(id) ?? null, {
      signaturesVerified: links.length,
      self: { userId: config.selfUserId, accountPublicKey: config.selfAccountPublicKey },
      vanishProofHolds: config.vanishProofHolds,
    });
    if (timing) {
      timing.local_verify_ms += Date.now() - verifyStarted;
      timing.links = Math.max(timing.links, links.length);
    }
    if (verdict.kind === "wrong-group") noteWrongGroup(conversationId, verdict.atSeq, "held");
    return verdict;
  }

  /**
   * The era claims an own device's key package left for this conversation, each judged:
   * `vouched` (key id to era), `refused` (a verified chain does not vouch it after its one
   * refresh), and the rest kept (no verified chain, or none could be read: logged, never
   * thrown, so the reopen still runs).
   */
  private async judgeEraClaims(
    conversationId: string,
    config: GroupMessageCryptoConfig,
    eraVouched: (groupStateHash: string, senderUserId: string) => Promise<boolean>,
    chainNow: () => ChainVerdict | null,
  ): Promise<{ vouched: Map<string, string>; refused: string[] }> {
    const out = { vouched: new Map<string, string>(), refused: [] as string[] };
    const claims = await config.archiveKeys.eraClaimsFor(conversationId);
    if (claims.length === 0) return out;
    let kept = 0;
    try {
      for (const claim of claims) {
        // Claimed by this account's own device, so vouched as this account's word.
        if (await eraVouched(claim.group_state_hash, config.selfUserId)) {
          out.vouched.set(claim.key_id, claim.group_state_hash);
        } else if (chainNow()?.kind === "verified") {
          out.refused.push(claim.key_id);
        } else {
          kept++;
        }
      }
    } catch (error) {
      kept = claims.length - out.vouched.size - out.refused.length;
      logger.warn("archiveCrypto.era_claims_unjudged", {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    logger.info("archiveCrypto.era_claims_judged", {
      conversationId,
      vouched: out.vouched.size,
      refused: out.refused.length,
      kept,
    });
    return out;
  }

  /**
   * The authors of rows still shut whose account key this device has not pinned: their
   * rosters requested, once each, never this account's own. A request only; nothing is
   * awaited and no reconcile is registered.
   */
  private async askUnpinnedSigners(
    rows: readonly UnopenedMessageRow[],
    config: GroupMessageCryptoConfig,
  ): Promise<void> {
    const authors = [...new Set(rows.map(r => r.sender_id))].filter(id => id !== config.selfUserId);
    for (const userId of authors) {
      // The reader's own question (`signerPublicKey`), so "pinned" means what the open needs.
      // MUTATION: not requested — each author's roster waits for the key, one after another.
      if ((await config.signerPublicKey(userId)) === null) config.senderTrust.request(userId);
    }
  }

  /**
   * An archive row signed by an account this device has not pinned yet: ask
   * for their roster, and reconcile this conversation once it is judged.
   * Pure recording — safe inside the apply transaction.
   */
  private awaitSigner(
    conversationId: string,
    signerUserId: string,
    config: GroupMessageCryptoConfig,
  ): void {
    config.senderTrust.request(signerUserId);
    this.retryAfterSenderRefresh(conversationId, [signerUserId], config);
  }

  /** Record why a waiting row is still shut, when that is news. */
  /**
   * `noteStillShut`, inside the caller's transaction: a key that arrived can
   * still leave a row shut for good — handed over at a later position than
   * this message. Say so, or the screen keeps drawing "waiting" for a
   * message nothing will ever open. "Still waiting for the key" is what the
   * row already says, and is not written again.
   */
  private async recordStillShut(
    tx: Tx,
    row: UnopenedMessageRow,
    result: { reason: string; detail?: string },
    config: GroupMessageCryptoConfig,
  ): Promise<typeof STILL_SHUT> {
    const state = groupOpenState(result.reason, result.detail);
    // Null is a fault of this device: never recorded as the message's verdict.
    if (state !== null && state !== "awaiting-key") {
      await config.openState.record(stillShutVerdict(row, state, result), tx);
    }
    return STILL_SHUT;
  }

  private async noteStillShut(
    row: UnopenedMessageRow,
    result: { reason: string; detail?: string },
    config: GroupMessageCryptoConfig,
  ): Promise<void> {
    const state = groupOpenState(result.reason, result.detail);
    // Only a CHANGED answer is written. "Still waiting for the key" is what
    // the row already says, and a verdict that stands is not worth a
    // transaction per row per reconcile. Null, a fault of this device, is
    // never recorded as the message's verdict.
    if (state === null || state === "awaiting-key") return;
    const recorded = (await config.openState.statesFor([row.message_id])).get(row.message_id);
    if (recorded === state) return;
    await config.db.runInTransaction(tx =>
      config.openState.record(stillShutVerdict(row, state, result), tx),
    );
  }

  /**
   * Reconcile this conversation again once each of these senders has been
   * judged, or a session with one of their devices has landed. Keyed
   * per conversation, so repeats collapse; nothing is requested here — the
   * judgement that refused to decide already asked for the refresh, and a
   * session landing announces itself.
   */
  private retryAfterSenderRefresh(
    conversationId: string,
    senders: readonly string[],
    config: GroupMessageCryptoConfig,
  ): void {
    for (const userId of new Set(senders)) {
      config.senderTrust.after(userId, `group:${conversationId}`, async () => {
        await this.reconcile(conversationId);
      });
    }
  }

  /**
   * One member's pinned key and verified roster, or null if we have neither —
   * fetched first when missing, or behind what the server announced. A roster
   * the refresh left BEHIND the announcement is null too: never
   * addressed from a stale copy, reported by the callers as a member that could
   * not be addressed. `memberTrustOutcome` keeps the two apart for the caller
   * that must tell them apart.
   */
  private async trustFor(
    userId: string,
    config: GroupMessageCryptoConfig,
  ): Promise<MemberTrust | null> {
    const outcome = await this.memberTrustOutcome(userId, config);
    return outcome.kind === "trust" ? outcome.trust : null;
  }

  /**
   * `fetchFailure`: what a roster fetch that threw becomes. Thrown as it came
   * for every caller that addresses one member at a time; reported as its own
   * outcome to the hand-over, which seals many members in one row and must not
   * let one member's fetch decide for all of them.
   */
  private async memberTrustOutcome(
    userId: string,
    config: GroupMessageCryptoConfig,
    opts: { fetchFailure: "throw" | "report" } = { fetchFailure: "throw" },
  ): Promise<MemberTrustOutcome> {
    if (userId === config.selfUserId) {
      // Ourselves, as a member like any other: our other
      // devices hold our sender keys and answer our archive wants exactly as a
      // peer's devices do. `distributeSenderKey` skips THIS device by id.
      return { kind: "trust", trust: await requireOwnTrust(config) };
    }
    let [anchor, rosterRow] = await Promise.all([
      config.peerTrust.findAccountIdentity(userId),
      config.peerTrust.findRoster(userId),
    ]);

    // Behind is as bad as missing. `announced_version` is what the server said
    // this peer's roster moved to; `roster_version` is what we verified. A peer
    // who reinstalled has a NEW device and a version we have not fetched, so a
    // fan-out from a stale cache addresses a device that no longer exists —
    // sealed copies nobody can open, and a member who never gets the key while
    // everything looks like it was delivered.
    const stale = !!rosterRow && rosterRow.announced_version > rosterRow.roster_version;
    const ran: { result: RefreshPeerTrustResult | null; failed: { error: unknown } | null } = {
      result: null,
      failed: null,
    };
    const fetchPeer = async () => {
      try {
        await fetchPeerOnce();
      } catch (error) {
        // Named in the log by `refreshPeerRoster`; remembered so a caller that
        // asked for it as an outcome is told THIS failure and no other.
        ran.failed = { error };
        throw error;
      }
    };
    const fetchPeerOnce = async () => {
      ran.result = await refreshPeerRoster(
        userId,
        () =>
          refreshPeerTrust(
            { peerUserId: userId, nowIso: new Date().toISOString() },
            {
              db: config.db,
              rpc: config.rpc,
              peerTrust: config.peerTrust,
              sessions: config.sessions,
              revokedIds: config.rosterRevokedIds,
              clock: config.serverTime,
            },
          ),
        stale || !rosterRow || !anchor ? "missing-or-behind" : "lapsed-copy",
      );
    };
    const reread = async () => {
      [anchor, rosterRow] = await Promise.all([
        config.peerTrust.findAccountIdentity(userId),
        config.peerTrust.findRoster(userId),
      ]);
    };

    try {
      if (!anchor || !rosterRow || stale) {
        // FETCH WHAT WE ARE MISSING, exactly as `createGroup` does for an
        // invitee's account key and `extendGroupState` does for a new member.
        //
        // Reading only local tables looked safe and was the reason a group went
        // one-way. The DEVICE THAT REPLIES has never needed the other side's
        // roster: answering on the pairwise path uses the session the initiator
        // established, so a responder can exchange messages for weeks with no
        // roster pinned for its peer. The moment it sends in a GROUP it must fan
        // a key out to that peer's devices — and with nothing local it addressed
        // nobody, while the same group worked perfectly in the other direction.
        //
        // Refusing after the fetch is still refusing: a peer we genuinely cannot
        // verify is reported, never guessed at.
        await fetchPeer();
        await reread();
      } else if (
        // Lapsed in our copy is not yet lapsed: a renewal missed while
        // this phone was offline reads exactly as a lapse, and the device would
        // be handed no sender or archive key. Read again before believing it —
        // once per listed lapse, counted only when the read succeeded — as a DM
        // send does (`directTargets`).
        await config.lapsedRechecks.recheck(
          userId,
          parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig),
          config.serverTime.nowMs(),
          fetchPeer,
        )
      ) {
        await reread();
      }
    } catch (err) {
      // Only the fetch's own failure is an outcome; a local read that failed is
      // thrown whatever the caller asked.
      if (opts.fetchFailure === "report" && ran.failed !== null && ran.failed.error === err) {
        return { kind: "unfetched", error: err };
      }
      throw err;
    }

    // NEVER ADDRESS A STALE ROSTER: the same judgement a DM send
    // makes, by the same function. A refresh that ran and left the copy behind
    // its announcement is logged under the fact it is, and the member is not
    // addressed from the old devices.
    if (ran.result) {
      const behind = behindAfterRefresh(userId, rosterRow, ran.result);
      if (behind) {
        logger.warn("groupCrypto.member_roster_unusable", {
          userId,
          fact: behind.name,
          held: rosterRow?.roster_version ?? null,
          announced: rosterRow?.announced_version ?? null,
          refresh: `${ran.result.anchor}/${ran.result.roster}`,
        });
        return { kind: "behind" };
      }
    }
    if (!anchor || !rosterRow) return { kind: "none" };
    return {
      kind: "trust",
      trust: {
        userId,
        accountPublicKey: fromBase64(anchor.account_public_key),
        roster: parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig),
      },
    };
  }
}

/**
 * What a member's trust came to: their verified roster, nothing held
 * even after asking, or a roster that is held and BEHIND what the server
 * announced after the refresh. Three facts; `trustFor` folds the last two into
 * "cannot be addressed" for the callers that only address, and the hand-over
 * keeps them apart because "none" ends it and "behind" only waits.
 */
type MemberTrustOutcome =
  | { kind: "trust"; trust: MemberTrust }
  | { kind: "none" }
  | { kind: "behind" }
  /** The roster fetch threw (only when the caller asked for it as an outcome). */
  | { kind: "unfetched"; error: unknown };

/**
 * THE SIGNED SENDER IS THE ROW'S SENDER.
 *
 * A group message is signed by its sender, and the reader verifies that
 * signature against the sender the payload names. The row's `sender_id` —
 * whose name and picture the bubble is drawn under — is the SERVER's word,
 * and nothing compared the two: a server could take a real message member X
 * signed and file it as member Y's, and every device would show X's words
 * over Y's name, verified. A direct message has always been held to this; a
 * group message is held to it here, at the four places where group or archive
 * plaintext comes into being: `open` (which every live apply, edit, backfill
 * and history page goes through), `openArchive`, and both reconciles.
 *
 * A mismatch is refused, by name, and never shown. It is NOT COMMITTED either,
 * and that is the point rather than a tidy-up: a server that delivered the
 * relabelled copy first would otherwise spend the message key on it, and the
 * genuine copy, filed under X, would then fail as a replay. Left unspent, the
 * key stays at the chain head or becomes a skipped key, bounded by SKIP_TTL.
 */
function signedSenderMismatch(
  signedUserId: string,
  rowSenderUserId: string,
  conversationId: string,
): { ok: false; reason: "sender-mismatch"; detail: string; retryable: false } | null {
  if (signedUserId === rowSenderUserId) return null;
  return senderMismatchVerdict(signedUserId, rowSenderUserId, conversationId);
}

/** The verdict, and its log line, for a signer that is not the row's sender. */
function senderMismatchVerdict(
  signedUserId: string,
  rowSenderUserId: string,
  conversationId: string,
): { ok: false; reason: "sender-mismatch"; detail: string; retryable: false } {
  logger.error("groupCrypto.sender_mismatch", new Error("signed sender is not the row's"), {
    conversationId,
    signed: signedUserId,
    filedUnder: rowSenderUserId,
  });
  return {
    ok: false,
    reason: "sender-mismatch",
    // The reason leads the detail: the open-state row stores the detail, and
    // must still name what this was.
    detail: `sender-mismatch: signed by ${signedUserId}, filed under ${rowSenderUserId}`,
    retryable: false,
  };
}

/**
 * Record, in the send's own transaction, which devices now hold this epoch and
 * through which session (migration 0058). Only devices that were actually
 * sealed to — a refused device is still owed. A minted epoch retires the
 * records of the ones before it: nobody is owed a retired key.
 */
export async function recordHandOver(
  conversationId: string,
  sent: Pick<SendGroupMessageResult, "mintReason" | "epoch" | "distribution" | "current">,
  fanOut: DistributeSenderKeyResult | null,
  tx: Tx,
  nowIso: string,
  config: { senderKeyRecipients: Pick<SenderKeyRecipientRepository, "record" | "retireBefore"> },
): Promise<void> {
  if (sent.mintReason)
    await config.senderKeyRecipients.retireBefore(conversationId, sent.epoch, tx);
  // The position the hand-over was made at: the minted key's start, or the
  // key in use as it stood before this message (`current`).
  const handedAt = (sent.distribution ?? sent.current).messageNumber;
  await config.senderKeyRecipients.record(
    [...(fanOut?.copies.keys() ?? [])].map(target => {
      const at = target.indexOf(":");
      return {
        conversation_id: conversationId,
        epoch: sent.epoch,
        user_id: target.slice(0, at),
        device_id: target.slice(at + 1),
        // A deposit, not a session: the refusal of its job (`markRefused`) is what
        // makes the device owed again.
        session_id: DEPOSIT_HANDOVER,
        distributed_at: nowIso,
        refused_at: null,
        from_message_number: handedAt,
      };
    }),
    tx,
  );
}

/**
 * A pairwise refusal that the SENDER'S side settles: its device judged
 * (`initiator-unverified`), or the session its handshake creates landing
 * (`no-session` — a share sealed after a handshake this device has not taken
 * in yet, the ordinary case for a new phone handing keys into two groups). The
 * share stays in the mailbox either way; this is what re-pulls it.
 */
function waitsOnSender(reason: string): boolean {
  return reason === "initiator-unverified" || reason === "no-session";
}

/**
 * Where one hand-over's time went, per step, summed over its attempts (ms).
 * The six steps add up to the attempts' time; the rest are PARTS of a step —
 * seal_* of seal_ms, commit_wait_ms and raise_ms of commit_ms — not added again.
 */
interface HandOverTiming {
  chain_ms: number;
  keys_ms: number;
  trust_ms: number;
  /** The wait for the recipients' send lanes before the sealing: never in `seal_ms`. */
  lane_wait_ms: number;
  seal_ms: number;
  commit_ms: number;
  seal_load_ms: number;
  seal_handshake_ms: number;
  seal_crypto_ms: number;
  handshakes: number;
  ratchets: number;
  /** False when a sealer gave no timing: the seal_* parts are then not measured. */
  seal_split_known: boolean;
  commit_wait_ms: number;
  raise_ms: number;
}

type HandOverStep = "chain_ms" | "keys_ms" | "trust_ms" | "lane_wait_ms" | "seal_ms" | "commit_ms";

/**
 * Where reading a group's chain spent its time (ms), summed over every read in
 * one operation (a newcomer's reconcile spent 10 s on
 * the step that reads the chain, with no network call above a second and a
 * chain of nine links).
 *  - local_*: this device's stored chain — the rows and the authors' keys read,
 *    and the verification.
 *  - authors_*: authors this device had never met, fetched over the network.
 *  - fetch_*: the server's copy — its answer, the authors' keys read, the
 *    verification, the store's wait for the write lock and the store.
 */
interface ChainTiming {
  local_read_ms: number;
  local_verify_ms: number;
  links: number;
  fetches: number;
  /** Fetches already in flight that this read joined instead of starting its own. */
  fetches_joined: number;
  fetch_rpc_ms: number;
  fetch_anchors_ms: number;
  fetch_verify_ms: number;
  fetch_store_wait_ms: number;
  fetch_store_ms: number;
  /** Served links whose signatures were checked: the ones this device did not hold. */
  fetch_signatures_checked: number;
}

function newChainTiming(): ChainTiming {
  return {
    local_read_ms: 0,
    local_verify_ms: 0,
    links: 0,
    fetches: 0,
    fetches_joined: 0,
    fetch_rpc_ms: 0,
    fetch_anchors_ms: 0,
    fetch_verify_ms: 0,
    fetch_store_wait_ms: 0,
    fetch_store_ms: 0,
    fetch_signatures_checked: 0,
  };
}

/** A chain timing as log fields, each prefixed `chain_`. */
function chainTimingFields(t: ChainTiming): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(t)) out[`chain_${k}`] = v;
  return out;
}

/**
 * A group body, checked against the row or event it is opened for.
 * Asked before any commit, so a body the server moved under another message
 * steps no chain and leaves that message able to open where it belongs.
 */
function readGroupBody(
  plaintext: Uint8Array,
  expect: {
    /** The suite the payload declared: compared with the sealed copy. */
    suite: number;
    senderUserId: string;
    conversationId: string;
    messageId: string;
    versionId: string | null;
    sentAt: string;
    editedAt: string | null;
  },
):
  | { ok: true; body: MessageBody }
  | {
      ok: false;
      reason: "bound-field-mismatch" | "unversioned" | UnreadableByThisBuild;
      detail: string;
      retryable: false;
    } {
  // A row from before versions were named: nothing to check a body against,
  // and not tamper — its own name.
  if (expect.versionId === null) {
    return { ok: false, reason: "unversioned", detail: "no version id", retryable: false };
  }
  const versionId = expect.versionId;
  let bound: BoundBody;
  try {
    // A group body is a sender chain's, never a session's: suite 2 is the scope.
    bound = decodeBoundBody(plaintext, requireKnownSuite);
  } catch (err) {
    // Too old to read it is its own verdict, never a tamper one and never a throw:
    // the body is a peer's, and a throw here stopped the reopen
    // pass and left the conversation's cursor where it was, for every member.
    // MUTATION: rethrown — one member's body naming suite 42 stops the room's
    //   reopen at every pass and its sync at every pull.
    const unreadable = unreadableByThisBuild(err);
    if (unreadable) return { ok: false, ...unreadable, retryable: false };
    return {
      ok: false,
      reason: "bound-field-mismatch",
      detail: `not a message body: ${err instanceof Error ? err.message : String(err)}`,
      retryable: false,
    };
  }
  const mismatch = boundMismatch(bound.fields, messageExpectation({ ...expect, versionId }));
  if (mismatch) {
    return {
      ok: false,
      reason: "bound-field-mismatch",
      detail: `${mismatch} does not match`,
      retryable: false,
    };
  }
  return { ok: true, body: bound.body };
}

function rowExpectation(
  row: {
    message_id: string;
    sender_id: string;
    version_id: string | null;
    sent_at: string;
    edited_at: string | null;
  },
  conversationId: string,
) {
  return {
    senderUserId: row.sender_id,
    conversationId,
    messageId: row.message_id,
    versionId: versionOf(row),
    sentAt: row.sent_at,
    editedAt: row.edited_at,
  };
}

/**
 * The most rows the archive reopen writes in one turn of the write lane. A
 * row's write measured ~50 ms on a device, so a turn stays far inside
 * `LANE_TURN_BOUND_MS` (30 s) and a room of hundreds never holds the lane in
 * one long turn.
 */
export const REOPEN_ROWS_PER_TURN = 25;

/** A reopen found the row settled by someone else — opened, edited, gone. Not a verdict. */
const SETTLED = Symbol("settled");
/** A reopen left the row shut, its verdict written in the same transaction. */
const STILL_SHUT = Symbol("still-shut");

/** A reopen's verdict for a row still shut: about the version it read. */
function stillShutVerdict(
  row: UnopenedMessageRow,
  state: MessageOpenState,
  result: { reason: string; detail?: string },
) {
  return {
    messageId: row.message_id,
    versionId: versionOf(row),
    state,
    reason: result.reason,
    detail: result.detail ?? result.reason,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** The server's named reason for a refusal, or null when the failure is not one. */
function refusalReasonOf(err: unknown): string | null {
  if (!(err instanceof RpcError)) return null;
  const reason = err.details?.reason;
  return typeof reason === "string" ? reason : null;
}

/**
 * This device holds the account a member and the server does not: one of the two
 * is behind, and the link row waits. Any other failure is returned as it came.
 */
function linkWaitOr(err: unknown): unknown {
  return refusalReasonOf(err) === "not_a_participant"
    ? new ArchiveKeyLinkWaitingError("membership-not-on-server")
    : err;
}

/** A served link's sealed bytes, or null when they are not the one size a link has. */
function sealedLinkBytes(text: string): Uint8Array | null {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(text);
  } catch {
    return null;
  }
  return bytes.length === ARCHIVE_KEY_LINK_SEALED_BYTES ? bytes : null;
}

/**
 * Whose signature a link may carry: every account key the verified chain has
 * named for a user id, at any state, and this account's own.
 *
 * At any state, not the head alone: a link is the group's and outlives its
 * writer's membership, so one filed by a member who has since left still opens
 * the history for a newcomer. An account the chain never named signs nothing
 * this device takes.
 */
function linkSignerKeys(
  chain: Extract<ChainVerdict, { kind: "verified" }>,
  config: Pick<GroupMessageCryptoConfig, "selfUserId" | "selfAccountPublicKey">,
): (userId: string) => Uint8Array[] {
  const byUser = new Map<string, Map<string, Uint8Array>>();
  const add = (userId: string, key: Uint8Array) => {
    let keys = byUser.get(userId);
    if (!keys) byUser.set(userId, (keys = new Map()));
    keys.set(toBase64(key), key);
  };
  // MUTATION: the head's members alone — a link filed by a member who has left,
  //   or before a member's account key changed, is refused, and the history
  //   behind it stays shut to every newcomer.
  for (const state of chain.membersAt) {
    for (const member of state) add(member.userId, member.accountPublicKey);
  }
  add(config.selfUserId, config.selfAccountPublicKey);
  return userId => [...(byUser.get(userId)?.values() ?? [])];
}
