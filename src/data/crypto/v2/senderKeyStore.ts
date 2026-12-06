/**
 * Loading and saving sender chains.
 *
 * The one place a sealed row becomes a usable chain and back — the same role
 * `RatchetSessionStore` plays for pairwise sessions, and it reads the same
 * way on purpose: the wrap key lives in `secretStore`, the row lives in the
 * repository, and neither knows about the other.
 *
 * A ROW THAT WILL NOT PARSE IS TREATED AS ABSENT, AND THAT IS NOT A FALLBACK
 *
 * The distinction earned on a device (see `RatchetSessionStore`) applies here
 * unchanged. A row that will not UNSEAL throws: the seal authenticates, so the
 * wrap key is wrong or the row was altered, and that is a device-level problem
 * every other row shares. A row that unseals but will not PARSE is a chain
 * from a build with a different shape — dead, unrecoverable, and the honest
 * answer is to report it loudly and let a fresh distribution replace it.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import {
  ConcurrentStateWrite,
  type RowExpectation,
} from "@/data/repositories/ConcurrentStateWrite";
import type { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { logger } from "@/infrastructure/logger";

import { getWrapKey, openSessionState, sealSessionState } from "./secretStore";
import { parseSenderKey, serializeSenderKey, type StoredSenderKey } from "./senderKeyWire";
import type { OwnSenderKey, PeerSenderKey } from "./senderKey";
import { isSkippedKeyExpired, type SkippedSweepVerdict } from "./skippedKeys";

export class SenderKeyStore {
  constructor(
    private readonly repo: SenderKeyRepository,
    /** This account — the wrap key is per account, not per group. */
    private readonly rootId: string,
  ) {}

  /** Our own current chain for a group, or null if we have not minted one. */
  async loadOwn(
    conversationId: string,
    selfUserId: string,
    selfDeviceId: string,
    via: ReadVia,
  ): Promise<{ key: OwnSenderKey; version: number } | null> {
    const row = await this.repo.findCurrent(conversationId, selfUserId, selfDeviceId, via);
    if (!row) return null;
    const stored = await this.open(row.sealed_state, conversationId);
    if (!stored) return null;
    if (stored.role !== "own") {
      // A peer's chain filed under our own identity. Not recoverable and not
      // ignorable: using it would mean signing with a key we do not hold.
      logger.error("senderKey.own_row_is_peer", undefined, { conversationId });
      return null;
    }
    // With the version it was read at: our own send must present it when it
    // saves the stepped chain (migration 0061).
    return { key: stored.key, version: row.row_version };
  }

  /** A peer's chain for one epoch, or null if this device was never given it. */
  async loadPeer(
    conversationId: string,
    senderUserId: string,
    senderDeviceId: string,
    epoch: number,
    via: ReadVia,
  ): Promise<PeerSenderKey | null> {
    const row = await this.repo.find(conversationId, senderUserId, senderDeviceId, epoch, via);
    if (!row) return null;
    const stored = await this.open(row.sealed_state, conversationId);
    if (!stored || stored.role !== "peer") return null;
    return stored.key;
  }

  /**
   * The highest epoch we hold for one sender in one group, or null.
   *
   * Reads the row, never opens it: the question is "have we seen this sender
   * rotate past epoch N", and the answer is in the primary key. Unsealing to
   * find out would decrypt state for a message we may be about to refuse.
   */
  async latestEpochFor(
    conversationId: string,
    senderUserId: string,
    senderDeviceId: string,
    via: ReadVia,
  ): Promise<number | null> {
    const row = await this.repo.findCurrent(conversationId, senderUserId, senderDeviceId, via);
    return row?.epoch ?? null;
  }

  /**
   * Write a chain back inside the caller's transaction. `expected` is our own
   * send's — see `SenderKeyRepository.save`.
   */
  async save(
    stored: StoredSenderKey,
    tx: Tx,
    nowIso: string,
    expected?: RowExpectation,
  ): Promise<void> {
    const wrapKey = await getWrapKey(this.rootId);
    const k = stored.key;
    await this.repo.save(
      {
        conversation_id: k.groupId,
        sender_user_id: k.senderUserId,
        sender_device_id: k.senderDeviceId,
        epoch: k.epoch,
        sealed_state: sealSessionState(serializeSenderKey(stored), wrapKey),
        updated_at: nowIso,
      },
      tx,
      expected,
    );
  }

  /** Every peer chain held, by identity: what the sweep of expired skipped keys walks. */
  async listPeerChainKeys(self: { userId: string; deviceId: string }) {
    return this.repo.listPeerChainKeys(self.userId, self.deviceId);
  }

  /**
   * Delete the skipped message keys of ONE peer chain that are older than
   * `SKIP_TTL` at `nowMs`, and nothing else.
   *
   * A chain drops its expired keys whenever it opens a message; a chain that never
   * opens another — a member who stopped writing, a retired epoch — would
   * otherwise keep unused keys on disk for good, which is the forward-secrecy hole
   * the age bound exists to close. Read, decided on, and written against the
   * version it was read at, in a transaction of its own: a receive that stepped the
   * chain in between is never overwritten (`raced`). `updated_at` is carried over,
   * because `prunePeerEpochs` dates a chain's last open from it.
   */
  async sweepExpiredSkipped(
    k: { conversation_id: string; sender_user_id: string; sender_device_id: string; epoch: number },
    nowMs: number,
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> },
  ): Promise<SkippedSweepVerdict> {
    const row = await this.repo.find(
      k.conversation_id,
      k.sender_user_id,
      k.sender_device_id,
      k.epoch,
      "fresh",
    );
    if (!row) return { kind: "gone" };
    const stored = await this.open(row.sealed_state, k.conversation_id);
    if (!stored) return { kind: "unreadable" };
    // Our own chains hold no skipped keys: they only step forward.
    if (stored.role !== "peer") return { kind: "clean" };
    const live = stored.key.skipped.filter(s => !isSkippedKeyExpired(s.storedAtMs, nowMs));
    const dropped = stored.key.skipped.length - live.length;
    if (dropped === 0) return { kind: "clean" };
    try {
      await db.runInTransaction(tx =>
        this.save({ role: "peer", key: { ...stored.key, skipped: live } }, tx, row.updated_at, {
          version: row.row_version,
        }),
      );
    } catch (err) {
      if (err instanceof ConcurrentStateWrite) return { kind: "raced" };
      throw err;
    }
    return { kind: "swept", dropped };
  }

  /** See SenderKeyRepository.ownEpochFloor. */
  ownEpochFloor(conversationId: string, selfDeviceId: string, via: ReadVia): Promise<number> {
    return this.repo.ownEpochFloor(conversationId, selfDeviceId, via);
  }

  /** See SenderKeyRepository.rotationOwed. */
  rotationOwed(conversationId: string, via: ReadVia): Promise<{ reason: string } | null> {
    return this.repo.rotationOwed(conversationId, via);
  }

  /**
   * Replace our chain for a group and DISCARD the epochs it supersedes.
   *
   * One call, because the two halves must not drift apart: a mint that forgets
   * to retire leaves the old key on disk, and a device whose state leaked
   * still holds what opens the next message. The discarding is the security
   * property, not the housekeeping.
   */
  async rotateOwn(key: OwnSenderKey, tx: Tx, nowIso: string): Promise<number> {
    // "absent": two sends that each minted this epoch must not both land.
    await this.save({ role: "own", key }, tx, nowIso, "absent");
    // A rotation owed (a departure, a revocation, a block) is paid by this mint.
    await this.repo.clearRotationOwed(key.groupId, tx);
    return this.repo.retireOwnEpochsBefore(
      key.groupId,
      key.senderUserId,
      key.senderDeviceId,
      key.epoch,
      tx,
    );
  }

  private async open(sealed: string, conversationId: string): Promise<StoredSenderKey | null> {
    const wrapKey = await getWrapKey(this.rootId);
    // Unseal failures propagate: wrong wrap key or an altered row, which is a
    // device-level problem every row shares and must not be buried here.
    const opened = openSessionState(sealed, wrapKey);
    try {
      return parseSenderKey(opened);
    } catch (err) {
      logger.error("senderKey.unreadable_state", err, { conversationId });
      return null;
    }
  }
}
