/**
 * The seam between a use case and the v2 group machinery.
 *
 * The group counterpart of `DirectMessageCrypto`, and deliberately the same
 * shape so `sendTextMessage` reads the same either way. What differs is what
 * comes back: a group send can produce a DISTRIBUTION — a fan-out of the newly
 * minted sender key over the pairwise sessions — which the caller queues
 * separately (that tail, and nothing else, runs in the background).
 */

import type { Tx } from "@/infrastructure/db";
import type { ArchiveKey } from "@/data/crypto/v2/archiveKey";
import type { GroupCardOpenResult } from "@/data/crypto/v2/groupCard";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type {
  ArchiveHandOverPrepared,
  ArchiveHandOverRequest,
  ArchiveHandOverStore,
  ArchiveKeyMinted,
} from "@/core/use-cases/archive/handOverArchiveKey";

export interface GroupEncryptResult {
  /** The group envelope, for `encrypted_content` on the wire. */
  payload: string;
  /**
   * Which format the payload above actually is.
   *
   * STATED BY THE LAYER THAT CHOSE IT, not inferred by the caller. A public
   * group writes an archive message and a private one writes a sender-key
   * message, and only this layer knows which — it is the one that read the
   * conversation's model. A caller that stamped a constant would be a second
   * place deciding the format, free to disagree with the first; the
   * disagreement would surface as a message nothing can open, with nothing
   * anywhere saying why.
   */
  encryptionVersion: number;
  /** This device's own sealed copy, for its `messages` row. */
  localContent: string;
  /**
   * Commit the advanced sender chain — and, when a key was minted, the
   * pairwise sessions the fan-out advanced — in the caller's transaction, then
   * hand back the rollback anchor raise.
   *
   * RETURNING THE RAISE IS NOT OPTIONAL BOOKKEEPING. A distribution advances
   * real pairwise sessions, and the rollback guard reads the anchor to decide
   * whether a session's send counter was tampered with. Committing the session
   * without raising the anchor makes an honest device look exactly like one
   * whose state was rolled back — and the guard, doing its job, then refuses to
   * load that session at all. It did: after enough group sends the creator
   * could no longer pull anyone's key, so it stopped seeing their messages
   * while they saw everything.
   */
  /**
   * AND THE DISTRIBUTION GOES OUT WITH THE RECORD THAT SAYS IT DID. Committing
   * records which devices now hold this epoch (migration 0058) — the record the
   * next send reads to decide who is still owed the key. So the
   * `group.sender-key` rows are queued HERE, in the same transaction, never
   * left to the caller: an edit that minted an epoch committed the record and
   * queued nothing, every other member was recorded as holding a key that never
   * left this device, nothing was ever owed again, and every later message of
   * that epoch was unreadable to all of them.
   */
  commit: (tx: Tx, outbox: DistributionOutbox) => Promise<() => Promise<void>>;
  /**
   * What `commit` queues as `group.sender-key` control deposits: the
   * labelled key bytes, keyed `userId:deviceId` — for a newly minted epoch every
   * ACCEPTED member device, for a reused one only the devices still owed it.
   * For logs and tests; the caller never queues it. Nothing here is ciphertext:
   * the deposit scheduler seals each copy for its device when its slot comes.
   *
   * Null when nothing is owed. Distributing per message would turn an O(1)
   * send into O(members × devices).
   */
  distribution: {
    distributionId: string;
    copies: Map<string, Uint8Array>;
    unverifiedMembers: string[];
  } | null;
  /**
   * The archive key this send minted, or null. Only this device holds it, so
   * the caller queues its hand-over to EVERY current member (`queueMintedKeyHandOver`)
   * in the same transaction as the message: a key handed
   * only to this account's own devices left the message shut to the rest of the
   * group for as long as this device was offline. Always null for a sender-key
   * send, whose distribution `commit` queues itself.
   */
  archiveKeyMinted: ArchiveKeyMinted | null;
}

/** The one outbox method a group commit needs. */
export interface DistributionOutbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
}

export type GroupOpenResult =
  | {
      ok: true;
      text: string;
      linkPreview?: Record<string, unknown>;
      attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
      /**
       * The author's card key, when the message carried one (`MessageBody.profileKey`).
       * The caller that stores the message stores it too, in the same transaction, as
       * the key of `senderUserId` — the account the signature or the chain proved —
       * and of no other (`ProfileDistribution.receiveMessageCardKey`).
       */
      profileKey?: { epoch: number; key: Uint8Array };
      senderUserId: string;
      senderDeviceId: string;
      commit: (tx: Tx) => Promise<void>;
    }
  /**
   * The key has not arrived. RETRYABLE, and the only refusal that is: the
   * caller pulls with `senderkey.fetch-shares` and tries again.
   */
  | { ok: false; reason: "awaiting-key"; retryable: true }
  /** Every other refusal, named. None of them is fixed by trying again. */
  | { ok: false; reason: string; detail?: string; retryable: false };

/**
 * A seal asked to answer from local state only (`localOnly`, a seal at the tap) would have had
 * to fetch the group's chain first: refused, never waited for. Not a refusal of the message: the
 * outbox seals it, fetching what it needs.
 */
export class SealNeedsNetworkError extends Error {
  constructor(readonly conversationId: string) {
    super(`the seal of a message in ${conversationId} needs the group's chain fetched first`);
    this.name = "SealNeedsNetworkError";
  }
}

/**
 * This device's verdict on a group's membership chain forbids a send:
 * the chain is not one it can bind a key to. `kind` is the verdict's own name.
 *
 * Typed so the layer that sends can tell the verdicts that are FINDINGS (a
 * fork, a bad signature, a key that does not match) from `empty`, which is only
 * "no genesis yet" and may be fixed by the next fetch. A plain `Error` made the
 * two the same string.
 */
export class GroupStateUnsendableError extends Error {
  constructor(
    readonly conversationId: string,
    readonly kind: string,
  ) {
    super(`cannot send to ${conversationId}: group state is ${kind}`);
    this.name = "GroupStateUnsendableError";
  }

  /**
   * `empty` is "no genesis fetched yet": the next fetch may fix it. Every other
   * verdict is a finding this device made about the chain, and sending again
   * would reach the same one.
   */
  get isFinal(): boolean {
    return this.kind !== "empty";
  }
}

export interface GroupMessageCrypto {
  /**
   * The `messages.encryption_version` a send into this group will carry, from
   * the conversation's own record of what it was created as.
   *
   * LOCAL, no network: the tap writes the message row before anything is
   * sealed, and the row must already say which reader can open it. Refuses a
   * model this device has not been told, exactly as `encrypt` does — a row
   * stamped with a guess is the one mistake that cannot be repaired afterwards.
   * `encrypt` states the version again for the sealed payload, and a
   * disagreement between the two is a bug that throws.
   */
  sendVersionFor(conversationId: string): Promise<number>;

  /**
   * The account's signing secret, opened from the history now: the caller's to zero, and to
   * hold no longer than the one seal it is opened for (`sealQueuedSendAtTap`). Throws
   * `AccountIdentityLockedError` (a `HistoryLockedError`) while the history is closed.
   */
  openAccountSigningKey(): Promise<Uint8Array>;

  encrypt(input: {
    conversationId: string;
    /** What the body is bound to: every reader checks it against its row. */
    messageId: string;
    versionId: string;
    purpose: "message" | "edit";
    text: string;
    linkPreview?: Record<string, unknown>;
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
    /**
     * The version's own time (`sent_at`, or `edited_at` for an edit): bound
     * into the body, which every reader checks against its row.
     * Fixed at the tap, however much later the message is sealed.
     */
    sentAtMs: number;
    /** THIS DEVICE'S clock now — what the chain and the sessions record. */
    nowIso: string;
    nowMs: number;
    /**
     * An archive message's signing secret, opened by the caller before anything else of its
     * seal (`openAccountSigningKey`): the caller zeroes it. Absent: opened here, and zeroed here.
     */
    signingSecretKey?: Uint8Array;
    /**
     * Answered from what this device holds, or refused: a step that would wait on the network
     * (the group's chain fetched because the copy held is behind or does not verify) rejects with
     * `SealNeedsNetworkError` instead (a seal at the tap, which the outbox then makes).
     */
    localOnly?: boolean;
  }): Promise<GroupEncryptResult>;

  /**
   * Open one group message using ONLY what this device already holds.
   *
   * NO NETWORK, AND THE CALLER IS THE REASON. This runs inside the transaction
   * that advances the topic cursor, so an RPC here holds the write lock across
   * a round trip — and a round trip that itself needs a transaction deadlocks
   * outright. That is not hypothetical: pulling from here wedged the write
   * connection on the receiving device, and every later send sat at
   * "encrypting…" forever while the chat never finished loading.
   *
   * So `awaiting-key` means exactly "not with what I have". Getting what is
   * missing is `reconcile`, which runs after the batch settles.
   *
   * `tx` is the transaction the result commits in: the sender's chain is read
   * through it, because a chain the previous message in the same batch stepped
   * is invisible to anything else (`ReadVia`).
   */
  open(input: {
    payload: string;
    conversationId: string;
    /** Who the server says sent it: the row's `sender_id`. */
    senderUserId: string;
    /** The message and version it is delivered as — what the body must be bound to. */
    messageId: string;
    versionId: string;
    /** The times the row shows: the body binds the version's own. */
    sentAt: string;
    editedAt: string | null;
    nowIso: string;
    nowMs: number;
    tx: Tx;
  }): Promise<GroupOpenResult>;

  /**
   * Fetch what this device is owed for a group, then re-open what was waiting.
   *
   * The return path, run OUTSIDE any transaction — after a sync batch
   * settles, the way every other network-touching reconcile in this app runs.
   *
   * Re-opening is half the job and the half that is easy to leave out: a key
   * that arrives with nothing to apply it to rescues no message. The rows are
   * still exactly as they arrived, so this opens them, reseals them for this
   * device, and tells the UI.
   *
   * Returns how many messages became readable.
   */
  reconcile(conversationId: string): Promise<number>;

  /**
   * A member's device reports that OUR sealed envelopes do not open there.
   *
   * The retry receipt a pairwise ratchet cannot send by itself. A session that
   * has drifted past the peer's — an envelope dropped, or a handshake the peer
   * never received — produces ciphertext that will never open, and the sender
   * is never told: it answers the same want again and again, each answer as
   * unreadable as the last. Nothing on the sender's side can detect this, so
   * the receiver says it.
   *
   * Recorded, not acted on immediately: it is consumed by the next reconcile of
   * that conversation, which drops the named session so the answer it then
   * seals is a fresh handshake. Ignored unless `unopenableFrom` names us —
   * a report is addressed to whoever sealed the envelope, and every member of
   * the group hears it.
   *
   * Returns whether the report was taken. A repeat inside the reset floor is
   * refused — re-handshaking a peer whose trouble is not the session would
   * otherwise run as fast as the network — and the caller uses that answer to
   * decide whether this signal is urgent or falls back to the ordinary cadence.
   */
  noteUnopenable(input: {
    conversationId: string;
    unopenableFrom: string[];
    reporterUserId: string;
    reporterDeviceId: string;
  }): boolean;

  /**
   * Seal the archive key the members of a row are owed — every device of every
   * one of them, in one sealing — for an outbox hand-over row, and store the sealed envelopes through `store` in the
   * transaction that commits the sessions they advanced.
   *
   * THE ONE KEY THAT IS PUSHED, and the only one. History arrives by want — a
   * device that meets a message it cannot read asks, and any holder answers —
   * which keeps the cost proportional to the readers rather than to the
   * membership. But a newcomer with no key at all depends on some holder being
   * awake to answer the very first ask; the device that admitted them hands
   * over the newest key it holds instead, through the outbox, so the hand-over
   * survives that device being put down the moment after.
   *
   * Decided against the chain and the keys held WHEN THE ROW IS SENT: the
   * membership it waits on was not on the server when the row was queued.
   */
  prepareArchiveHandOver(
    input: { conversationId: string; request: ArchiveHandOverRequest },
    store: ArchiveHandOverStore,
  ): Promise<ArchiveHandOverPrepared>;

  /**
   * Mint a public group's archive key WITH the group, bound to the state its
   * genesis records, in the transaction that creates it. The
   * members it names are handed it by the outbox rows the creation queues
   * (`enqueueArchiveHandOver`), once the group exists on the server.
   */
  mintArchiveKeyForGroup(
    conversationId: string,
    genesisStateHash: Uint8Array,
    nowIso: string,
    tx: Tx,
  ): Promise<void>;

  /**
   * The archive key a member's card for `groupId` may be sealed under NOW, and
   * how the key of a card already stored stands (`storedKeyId`, null for none).
   *
   * The sealing key is the newest key this device holds of an era that may still
   * WRITE — the rule a send follows — and never a key of a closed era: a member
   * who left holds that one, and a card key sealed under it after they left is
   * one they can still open. Nothing is minted for a card: a mint owes the key to
   * every member, which only a message is worth.
   */
  cardSealingKey(groupId: string, storedKeyId: string | null): Promise<CardSealingKey>;

  /**
   * Seal this account's card key for a group under `key` (from `cardSealingKey`),
   * signed by the account. Throws `AccountIdentityLockedError` while the device
   * is locked, which the outbox holds as a wait.
   */
  sealOwnCard(input: { key: ArchiveKey; epoch: number; cardKey: Uint8Array }): Promise<Uint8Array>;

  /**
   * Open a member's card served for a group, with the archive key it names and
   * the member's pinned account key. LOCAL: nothing is fetched. `awaiting-key`
   * (the archive key is not here yet) and `unknown-signer` (the member's account
   * key is not pinned yet) may be judged again later; every other refusal is
   * about the bytes.
   */
  openMemberCard(input: {
    groupId: string;
    ownerUserId: string;
    archiveKeyId: string;
    sealed: Uint8Array;
  }): Promise<MemberCardOpened>;

  /**
   * Get archive keys this device lacks, by id: first from the links the group left
   * on the server (`walkArchiveKeys`, nobody's phone needed), then by asking the
   * group for what the links did not give. Returns how many were asked for —
   * those already held, or reached by the walk, are not.
   */
  wantArchiveKeys(conversationId: string, keyIds: readonly string[]): Promise<number>;

  /**
   * File the links this device owes for a conversation: each older archive key it
   * holds sealed under the next newer one, so a holder of the newest key reaches
   * the whole history with nobody online. Pairs it already knows stand on the
   * server are skipped, and so are pairs for which the server serves a link that
   * verifies. `requestKey` names the outbox row it runs for: each write's request
   * key is made from it.
   *
   * Nothing to file resolves with no network call. Throws
   * `ArchiveKeyLinkWaitingError` when the membership cannot be judged now, and
   * `AccountIdentityLockedError` while the device is locked: the outbox row waits.
   */
  linkArchiveKeys(
    conversationId: string,
    requestKey: string,
  ): Promise<{ filed: number; known: number }>;

  /**
   * Walk the links on the server back from the keys this device holds, storing
   * every older key reached, until each of `wantedKeyIds` is held or nothing more
   * can be reached. Returns the ids it newly stored. A key reached this way is
   * readable and is never written with.
   *
   * Nothing wanted, or a membership this device cannot verify now: none, with no
   * read. A read that fails is thrown; the caller decides what it costs.
   */
  walkArchiveKeys(conversationId: string, wantedKeyIds: readonly string[]): Promise<string[]>;

  /**
   * The group's membership chain moved — by our own link or another admin's.
   * The next send refreshes it before binding a key, even though the local
   * prefix still verifies. Pure; the fetch happens on the send.
   */
  markChainStale(conversationId: string): void;
  /** The conversation was erased here: forget what memory held about its chain. */
  forgetChain(conversationId: string): void;
}

export type CardSealingKey =
  /** The chain does not verify on this device now (`chain` says how): nothing is decided. */
  | { kind: "unverified"; chain: string }
  /** The verified head does not name this account. */
  | { kind: "not-a-member" }
  | {
      kind: "verified";
      /** The key to seal under, or null when this device holds none of a writable era. */
      writable: ArchiveKey | null;
      /**
       * The stored card's key: of a writable era, of a closed one, or not held
       * here (it cannot be judged). Null when no stored key was asked about.
       */
      stored: "writable" | "closed" | "not-held" | null;
    };

export type MemberCardOpened =
  | GroupCardOpenResult
  /** The archive key the card names is not held here yet. */
  | { ok: false; reason: "awaiting-key" }
  /** The member's account key is not pinned on this device yet. */
  | { ok: false; reason: "unknown-signer" };

/**
 * Emitted (immediately) with `{ conversationId }` when this device collected
 * archive keys for a conversation: a hand-over row waiting for a key it did
 * not hold yet is due now rather than at its next backoff.
 */
export const ARCHIVE_KEYS_COLLECTED = "archive_keys_collected";
