/**
 * The keys of the encrypted profile this device holds (migration 0170): the account's own root `K_p`, the keys other accounts
 * granted it, what it has granted, and the wants it has already sent.
 *
 * Every key is SEALED under the Keychain-held wrap key (`secretStore.ts`) by the
 * `ProfileKeySealer` the composition root builds; this repository moves rows and
 * never holds a wrap key itself, exactly as `DevicePrekeySecretRepository` does.
 *
 * A KEY IS ONLY EVER REPLACED BY A HIGHER EPOCH. A grant for an epoch not above
 * the one held is ignored: `storeInbound` answers whether it stored, so the
 * caller can tell "nothing new" from "stored" — two facts, two answers.
 *
 * No query here reads the network, and none swallows an error: a key that cannot
 * be opened throws (`SealedSecretError`), because "no key" and "a key that will
 * not open" are not the same thing and the second must be seen.
 */
import type { InboundProfileKey } from "@/data/crypto/v2/profileGrant";
import type { ProfileTier } from "@/data/crypto/v2/profileKeys";
import type { Tx } from "@/infrastructure/db";

/** The admins kept for one of this account's join requests were replaced (`{ conversationId }`). */
export const JOIN_ADMINS_CHANGED = "join_admins_changed";

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/**
 * Seal and open a 32-byte key under this account's wrap key. Asynchronous
 * because the wrap key is a Keychain read (`getWrapKey`), and a repository that
 * waits for it cannot be handed a stale or absent one.
 */
export interface ProfileKeySealer {
  seal(key: Uint8Array): Promise<string>;
  open(sealed: string): Promise<Uint8Array>;
}

export interface OwnProfileKey {
  userId: string;
  epoch: number;
  /** `K_p`. */
  root: Uint8Array;
  /** The version this device last published or applied for its own profile. */
  version: number;
  /** P7's lazy rotation: a holder left the audience, so the next publish starts a new epoch. */
  dirty: boolean;
}

export interface HeldInboundKey {
  ownerUserId: string;
  tier: ProfileTier;
  epoch: number;
  key: Uint8Array;
  receivedAt: string;
}

/** One unanswered join request of this account: the group, and the identity of THIS attempt. */
export interface PendingJoinRequest {
  conversationId: string;
  requestKey: string;
}

export interface GrantOut {
  epoch: number;
  recipientUserId: string;
  recipientDeviceId: string;
  tier: ProfileTier;
}

interface GrantOutRow {
  epoch: number;
  recipient_user_id: string;
  recipient_device_id: string;
  tier: number;
}

interface OwnRow {
  user_id: string;
  epoch: number;
  root_sealed: string;
  version: number;
  dirty: number;
}

interface InboundRow {
  owner_user_id: string;
  tier: number;
  epoch: number;
  key_sealed: string;
  received_at: string;
}

export class ProfileKeyRepository {
  constructor(
    private readonly db: DbHandle,
    private readonly sealer: ProfileKeySealer,
  ) {}

  // -- a key carried inside an outbox row ------------------------------------------

  /**
   * A key that must wait in a payload (a new root a publish has sealed but not
   * landed): sealed under the same wrap key as the tables, never plaintext in the
   * outbox (the local database is not encrypted).
   */
  sealForPayload(key: Uint8Array): Promise<string> {
    return this.sealer.seal(key);
  }

  openFromPayload(sealed: string): Promise<Uint8Array> {
    return this.sealer.open(sealed);
  }

  // -- the account's own root -------------------------------------------------

  /** On the write connection: a publish reads it right after the commit that stored it. */
  async getOwnFresh(userId: string): Promise<OwnProfileKey | null> {
    const row = await this.db.getFresh<OwnRow>(`SELECT * FROM profile_own WHERE user_id = ?`, [
      userId,
    ]);
    return row ? await this.ownOf(row) : null;
  }

  /**
   * The epoch of the account's root alone, on the write connection: for a pass that
   * only compares it, so the sealed root is not opened to read a number.
   */
  async ownEpochFresh(userId: string): Promise<number | null> {
    const row = await this.db.getFresh<{ epoch: number }>(
      `SELECT epoch FROM profile_own WHERE user_id = ?`,
      [userId],
    );
    return row ? row.epoch : null;
  }

  async getOwn(userId: string, tx?: Tx): Promise<OwnProfileKey | null> {
    const sql = `SELECT * FROM profile_own WHERE user_id = ?`;
    const row = tx ? await tx.get<OwnRow>(sql, [userId]) : await this.db.get<OwnRow>(sql, [userId]);
    return row ? await this.ownOf(row) : null;
  }

  /** A new root or a new epoch: the row is replaced whole (the old root is not kept). */
  async saveOwn(own: OwnProfileKey, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO profile_own (user_id, epoch, root_sealed, version, dirty)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         epoch = excluded.epoch, root_sealed = excluded.root_sealed,
         version = excluded.version, dirty = excluded.dirty`,
      [own.userId, own.epoch, await this.sealer.seal(own.root), own.version, own.dirty ? 1 : 0],
    );
  }

  /** Never backwards: the version this device knows only goes up. Returns whether it moved. */
  async raiseOwnVersion(userId: string, version: number, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `UPDATE profile_own SET version = ? WHERE user_id = ? AND version < ?`,
      [version, userId, version],
    );
    return rowsAffected === 1;
  }

  /** Mark the epoch dirty (a holder left). Idempotent; 0 rows means this account has no root yet. */
  async markOwnDirty(userId: string, tx: Tx): Promise<number> {
    const { rowsAffected } = await tx.execute(
      `UPDATE profile_own SET dirty = 1 WHERE user_id = ?`,
      [userId],
    );
    return rowsAffected;
  }

  // -- where this device stands with the keyring object on the server -------------------

  async getKeyringState(
    userId: string,
    tx?: Tx,
  ): Promise<{ epoch: number; version: number } | null> {
    const sql = `SELECT epoch, version FROM profile_keyring_state WHERE user_id = ?`;
    return tx
      ? tx.get<{ epoch: number; version: number }>(sql, [userId])
      : this.db.getFresh<{ epoch: number; version: number }>(sql, [userId]);
  }

  /** The (epoch, version) of the server's keyring this device has merged. */
  async saveKeyringState(userId: string, epoch: number, version: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO profile_keyring_state (user_id, epoch, version) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET epoch = excluded.epoch, version = excluded.version`,
      [userId, epoch, version],
    );
  }

  // -- keys granted to this device ---------------------------------------------

  async getInbound(
    ownerUserId: string,
    tier: ProfileTier,
    tx?: Tx,
  ): Promise<HeldInboundKey | null> {
    const sql = `SELECT * FROM profile_keys_in WHERE owner_user_id = ? AND tier = ?`;
    const row = tx
      ? await tx.get<InboundRow>(sql, [ownerUserId, tier])
      : await this.db.get<InboundRow>(sql, [ownerUserId, tier]);
    return row ? await this.inboundOf(row) : null;
  }

  /**
   * The epoch of a held key alone, or null when none is held: one indexed read
   * (the table's primary key) that opens no sealed key. For a caller that only
   * compares it — a group message's card key is judged on every message read.
   */
  async inboundEpoch(ownerUserId: string, tier: ProfileTier, tx: Tx): Promise<number | null> {
    const row = await tx.get<{ epoch: number }>(
      `SELECT epoch FROM profile_keys_in WHERE owner_user_id = ? AND tier = ?`,
      [ownerUserId, tier],
    );
    return row ? row.epoch : null;
  }

  async getInboundFresh(ownerUserId: string, tier: ProfileTier): Promise<HeldInboundKey | null> {
    const row = await this.db.getFresh<InboundRow>(
      `SELECT * FROM profile_keys_in WHERE owner_user_id = ? AND tier = ?`,
      [ownerUserId, tier],
    );
    return row ? await this.inboundOf(row) : null;
  }

  /** Every held key, for the own-device bundle. */
  async listInbound(tx?: Tx): Promise<InboundProfileKey[]> {
    const sql = `SELECT * FROM profile_keys_in ORDER BY owner_user_id, tier`;
    const rows = tx ? await tx.getAll<InboundRow>(sql) : await this.db.getAll<InboundRow>(sql);
    const out: InboundProfileKey[] = [];
    for (const r of rows) {
      const k = await this.inboundOf(r);
      out.push({ ownerUserId: k.ownerUserId, tier: k.tier, epoch: k.epoch, key: k.key });
    }
    return out;
  }

  /**
   * Keep a granted key only if its epoch is above the one held. Returns true when
   * stored, false when ignored (no downgrade, and a replayed grant is a no-op).
   */
  async storeInbound(
    k: { ownerUserId: string; tier: ProfileTier; epoch: number; key: Uint8Array },
    receivedAt: string,
    tx: Tx,
  ): Promise<boolean> {
    const held = await this.getInbound(k.ownerUserId, k.tier, tx);
    if (held && held.epoch >= k.epoch) return false;
    await tx.execute(
      `INSERT INTO profile_keys_in (owner_user_id, tier, epoch, key_sealed, received_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_user_id, tier) DO UPDATE SET
         epoch = excluded.epoch, key_sealed = excluded.key_sealed, received_at = excluded.received_at`,
      [k.ownerUserId, k.tier, k.epoch, await this.sealer.seal(k.key), receivedAt],
    );
    return true;
  }

  /** The keys of an account that vanished or whose conversations were all erased from this device. */
  async deleteInboundOf(ownerUserId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM profile_keys_in WHERE owner_user_id = ?`, [ownerUserId]);
    await tx.execute(`DELETE FROM profile_wants_out WHERE owner_user_id = ?`, [ownerUserId]);
  }

  // -- the admins a pending join request was told about --------------------------

  /**
   * The admins the server named in its answer to this account's `join-request.create`: the set is
   * REPLACED (a re-request is a new answer). They are who the requester shows itself to while the
   * request is pending (`profileAudience`); nothing else reads this table.
   */
  async replaceJoinAdmins(
    conversationId: string,
    adminUserIds: readonly string[],
    tx: Tx,
  ): Promise<void> {
    await tx.execute(`DELETE FROM profile_join_admins WHERE conversation_id = ?`, [conversationId]);
    for (const id of new Set(adminUserIds)) {
      await tx.execute(
        `INSERT INTO profile_join_admins (conversation_id, admin_user_id) VALUES (?, ?)`,
        [conversationId, id],
      );
    }
    // Who this account shows itself to changed: mail to them waiting for a shared conversation
    // looks again (the request is pending, so the server carries it now).
    tx.emit(JOIN_ADMINS_CHANGED, { conversationId });
  }

  /**
   * The admins the server named for these groups' requests, as committed (read on the write
   * connection: asked straight after the answer that wrote them). Who among them is shown
   * anything is still the audience's to say.
   */
  async listJoinAdmins(conversationIds: readonly string[]): Promise<string[]> {
    if (conversationIds.length === 0) return [];
    const marks = conversationIds.map(() => "?").join(", ");
    const rows = await this.db.getAllFresh<{ admin_user_id: string }>(
      `SELECT DISTINCT admin_user_id FROM profile_join_admins
        WHERE conversation_id IN (${marks}) ORDER BY admin_user_id`,
      conversationIds,
    );
    return rows.map(r => r.admin_user_id);
  }

  /**
   * The groups this account has an unanswered join request in: its own PENDING row, asked by
   * itself, not left. Who may be shown the requester is the server's CURRENT admin list for each
   * (`join-request.admins`), read when an account that is not on the list wants the profile.
   */
  async listPendingJoinRequests(
    selfUserId: string,
    via: Tx | "fresh",
  ): Promise<PendingJoinRequest[]> {
    type Row = { conversation_id: string; participant_id: string; joined_at: string };
    const sql = `SELECT conversation_id, participant_id, joined_at FROM conversation_participants
        WHERE user_id = ? AND acceptance_status = 'PENDING'
          AND requested_by = user_id AND left_at IS NULL
        ORDER BY conversation_id`;
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<Row>(sql, [selfUserId])
        : await via.getAll<Row>(sql, [selfUserId]);
    return rows.map(r => ({
      conversationId: r.conversation_id,
      // A re-request after a rejection reuses the participant row with a fresh `joined_at`
      // (`useJoinRequest`, the server's per-attempt key): it is a request of its own.
      requestKey: `${r.participant_id}|${r.joined_at}`,
    }));
  }

  /**
   * Drop the admins of every request that is no longer this account's own PENDING join request
   * (approved, rejected, withdrawn, the group gone). The audience already ignores them; this
   * keeps the table from holding who an old request asked.
   */
  /**
   * Whether `pruneJoinAdmins` has anything to delete: an admin list or a re-read record held for
   * a request that is no longer this account's own PENDING one. Read on the write connection, the
   * same two tests as the deletes, so a pass with nothing to prune opens no transaction.
   */
  async joinAdminsStale(selfUserId: string): Promise<boolean> {
    const row = await this.db.getFresh<{ stale: number }>(
      `SELECT (EXISTS (SELECT 1 FROM profile_join_admins
                        WHERE conversation_id NOT IN (
                          SELECT conversation_id FROM conversation_participants
                           WHERE user_id = ? AND acceptance_status = 'PENDING'
                             AND requested_by = user_id AND left_at IS NULL))
               OR EXISTS (SELECT 1 FROM profile_join_rereads
                           WHERE NOT EXISTS (
                             SELECT 1 FROM conversation_participants p
                              WHERE p.user_id = ? AND p.acceptance_status = 'PENDING'
                                AND p.requested_by = p.user_id AND p.left_at IS NULL
                                AND p.conversation_id = profile_join_rereads.conversation_id
                                AND p.participant_id || '|' || p.joined_at
                                    = profile_join_rereads.request_key))) AS stale`,
      [selfUserId, selfUserId],
    );
    return row?.stale === 1;
  }

  async pruneJoinAdmins(selfUserId: string, tx: Tx): Promise<number> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM profile_join_admins
        WHERE conversation_id NOT IN (
          SELECT conversation_id FROM conversation_participants
           WHERE user_id = ? AND acceptance_status = 'PENDING'
             AND requested_by = user_id AND left_at IS NULL)`,
      [selfUserId],
    );
    // The record of re-reads goes with the request it was made for — by the request's identity, so
    // an old attempt's record does not outlive it when the group is asked again.
    await tx.execute(
      `DELETE FROM profile_join_rereads
        WHERE NOT EXISTS (
          SELECT 1 FROM conversation_participants p
           WHERE p.user_id = ? AND p.acceptance_status = 'PENDING'
             AND p.requested_by = p.user_id AND p.left_at IS NULL
             AND p.conversation_id = profile_join_rereads.conversation_id
             AND p.participant_id || '|' || p.joined_at = profile_join_rereads.request_key)`,
      [selfUserId],
    );
    return rowsAffected;
  }

  /**
   * When this account last read the group's admins for `wanter` on one request, or null when it
   * never did (an absent record is not a time). On the write connection: the next want reads it
   * right after the commit that wrote it.
   */
  async joinRereadAt(request: PendingJoinRequest, wanterUserId: string): Promise<string | null> {
    const row = await this.db.getFresh<{ read_at: string }>(
      `SELECT read_at FROM profile_join_rereads
        WHERE conversation_id = ? AND request_key = ? AND wanter_user_id = ?`,
      [request.conversationId, request.requestKey, wanterUserId],
    );
    return row ? row.read_at : null;
  }

  /** Record a read the server answered, replacing the earlier time of the same (request, wanter). */
  async recordJoinReread(
    request: PendingJoinRequest,
    wanterUserId: string,
    readAt: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO profile_join_rereads (conversation_id, request_key, wanter_user_id, read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, request_key, wanter_user_id) DO UPDATE SET read_at = excluded.read_at`,
      [request.conversationId, request.requestKey, wanterUserId, readAt],
    );
  }

  // -- what this account has granted ---------------------------------------------

  /** On the write connection without a `tx`: the G2 offer reads it right after a commit that recorded one. */
  async hasGrantedOut(g: GrantOut, tx?: Tx): Promise<boolean> {
    const sql = `SELECT 1 AS c FROM profile_grants_out
                  WHERE epoch = ? AND recipient_user_id = ? AND recipient_device_id = ? AND tier = ?`;
    const args = [g.epoch, g.recipientUserId, g.recipientDeviceId, g.tier];
    const row = tx
      ? await tx.get<{ c: number }>(sql, args)
      : await this.db.getFresh<{ c: number }>(sql, args);
    return row !== null;
  }

  /** Record a grant sent. A second record of the same (epoch, device, tier) is a no-op: one grant per device per epoch. */
  async recordGrantedOut(g: GrantOut, sentAt: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `INSERT INTO profile_grants_out (epoch, recipient_user_id, recipient_device_id, tier, sent_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(epoch, recipient_user_id, recipient_device_id, tier) DO NOTHING`,
      [g.epoch, g.recipientUserId, g.recipientDeviceId, g.tier, sentAt],
    );
    return rowsAffected === 1;
  }

  /** A new epoch obsoletes every record of an older one: the new audience is sent the new key afresh. */
  async deleteGrantsBelow(epoch: number, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM profile_grants_out WHERE epoch < ?`, [epoch]);
  }

  async listGrantedOutFor(recipientUserId: string, epoch: number): Promise<GrantOut[]> {
    const rows = await this.db.getAllFresh<{
      epoch: number;
      recipient_user_id: string;
      recipient_device_id: string;
      tier: number;
    }>(
      `SELECT epoch, recipient_user_id, recipient_device_id, tier FROM profile_grants_out
        WHERE recipient_user_id = ? AND epoch = ?`,
      [recipientUserId, epoch],
    );
    return rows.map(r => ({
      epoch: r.epoch,
      recipientUserId: r.recipient_user_id,
      recipientDeviceId: r.recipient_device_id,
      tier: r.tier as ProfileTier,
    }));
  }

  /** Every grant recorded for an epoch, to whom and at which tier: the holders the audience is compared with. */
  async listGrantedOut(epoch: number, tx?: Tx): Promise<GrantOut[]> {
    const sql = `SELECT epoch, recipient_user_id, recipient_device_id, tier FROM profile_grants_out
                  WHERE epoch = ?`;
    const rows = tx
      ? await tx.getAll<GrantOutRow>(sql, [epoch])
      : await this.db.getAllFresh<GrantOutRow>(sql, [epoch]);
    return rows.map(r => ({
      epoch: r.epoch,
      recipientUserId: r.recipient_user_id,
      recipientDeviceId: r.recipient_device_id,
      tier: r.tier as ProfileTier,
    }));
  }

  /**
   * When a grant was recorded, or null when none was (an absent record is not a time). On the
   * write connection without a `tx`: a queued mail is judged against the record as committed.
   */
  async grantedOutAt(g: GrantOut, tx?: Tx): Promise<string | null> {
    const sql = `SELECT sent_at FROM profile_grants_out
                  WHERE epoch = ? AND recipient_user_id = ? AND recipient_device_id = ? AND tier = ?`;
    const args = [g.epoch, g.recipientUserId, g.recipientDeviceId, g.tier];
    const row = tx
      ? await tx.get<{ sent_at: string }>(sql, args)
      : await this.db.getFresh<{ sent_at: string }>(sql, args);
    return row ? row.sent_at : null;
  }

  /** Forget a record, so the grant it stood for can be sent again (a want proved it lost). */
  async deleteGrantedOut(g: GrantOut, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM profile_grants_out
        WHERE epoch = ? AND recipient_user_id = ? AND recipient_device_id = ? AND tier = ?`,
      [g.epoch, g.recipientUserId, g.recipientDeviceId, g.tier],
    );
  }

  /**
   * Forget the record ONE mail stood for — the one recorded at `sentAt`, which that mail's row
   * names. Its mail was moot or refused for good, so the device never got the
   * grant; a record left behind would say it holds a key it never received, and nothing would
   * send it again. A later record of the same grant (a re-answered want) is another mail's and
   * stays. Returns whether one was there.
   */
  async forgetGrantedOut(g: GrantOut, sentAt: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM profile_grants_out
        WHERE epoch = ? AND recipient_user_id = ? AND recipient_device_id = ? AND tier = ?
          AND sent_at = ?`,
      [g.epoch, g.recipientUserId, g.recipientDeviceId, g.tier, sentAt],
    );
    return rowsAffected === 1;
  }

  /**
   * Every grant recorded for ONE device, with the time each was recorded: what a mail to that
   * device that ended unsent is matched against, so it forgets the record it stood for and no
   * other (`ProfileDistribution.mailRefused`).
   */
  async listGrantedOutTo(
    recipientUserId: string,
    recipientDeviceId: string,
    tx: Tx,
  ): Promise<Array<{ grant: GrantOut; sentAt: string }>> {
    const rows = await tx.getAll<GrantOutRow & { sent_at: string }>(
      `SELECT epoch, recipient_user_id, recipient_device_id, tier, sent_at FROM profile_grants_out
        WHERE recipient_user_id = ? AND recipient_device_id = ? ORDER BY epoch, tier`,
      [recipientUserId, recipientDeviceId],
    );
    return rows.map(r => ({
      grant: {
        epoch: r.epoch,
        recipientUserId: r.recipient_user_id,
        recipientDeviceId: r.recipient_device_id,
        tier: r.tier as ProfileTier,
      },
      sentAt: r.sent_at,
    }));
  }

  /** Whether any record of an epoch BELOW `epoch` is held, read on the write connection. */
  async hasGrantedOutBelow(epoch: number): Promise<boolean> {
    const row = await this.db.getFresh<{ c: number }>(
      `SELECT 1 AS c FROM profile_grants_out WHERE epoch < ? LIMIT 1`,
      [epoch],
    );
    return row !== null;
  }

  /** Every record of an epoch BELOW `epoch`: who held the key a rotation just replaced. */
  async listGrantedOutBelow(epoch: number, tx: Tx): Promise<GrantOut[]> {
    const rows = await tx.getAll<GrantOutRow>(
      `SELECT epoch, recipient_user_id, recipient_device_id, tier FROM profile_grants_out
        WHERE epoch < ? ORDER BY recipient_user_id, recipient_device_id, tier`,
      [epoch],
    );
    return rows.map(r => ({
      epoch: r.epoch,
      recipientUserId: r.recipient_user_id,
      recipientDeviceId: r.recipient_device_id,
      tier: r.tier as ProfileTier,
    }));
  }

  // -- wants already sent -----------------------------------------------------------

  /**
   * When this device last asked the owner for this key, or null when it never did (an absent
   * record is not a time). A want is asked again once the record is older than the window the
   * owner answers in (`WANT_REANSWER_AFTER_MS`): the grant it asked for may have
   * been lost, and a record that never expired kept the device from ever asking again. On the
   * write connection without a `tx`: a want follows the commit that recorded the last one.
   */
  async wantedOutAt(
    ownerUserId: string,
    tier: ProfileTier,
    epochHeld: number,
    tx?: Tx,
  ): Promise<string | null> {
    const sql = `SELECT sent_at FROM profile_wants_out WHERE owner_user_id = ? AND tier = ? AND epoch_held = ?`;
    const args = [ownerUserId, tier, epochHeld];
    const row = tx
      ? await tx.get<{ sent_at: string }>(sql, args)
      : await this.db.getFresh<{ sent_at: string }>(sql, args);
    return row ? row.sent_at : null;
  }

  /** Record a want sent at `sentAt`, replacing the time of an earlier one of the same key. */
  async recordWantedOut(
    ownerUserId: string,
    tier: ProfileTier,
    epochHeld: number,
    sentAt: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO profile_wants_out (owner_user_id, tier, epoch_held, sent_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_user_id, tier, epoch_held) DO UPDATE SET sent_at = excluded.sent_at`,
      [ownerUserId, tier, epochHeld, sentAt],
    );
  }

  /** Every want this device has on record for one owner, with the time each was asked. */
  async listWantedOutOf(
    ownerUserId: string,
    tx: Tx,
  ): Promise<Array<{ tier: ProfileTier; epochHeld: number; sentAt: string }>> {
    const rows = await tx.getAll<{ tier: number; epoch_held: number; sent_at: string }>(
      `SELECT tier, epoch_held, sent_at FROM profile_wants_out
        WHERE owner_user_id = ? ORDER BY tier, epoch_held`,
      [ownerUserId],
    );
    return rows.map(r => ({
      tier: r.tier as ProfileTier,
      epochHeld: r.epoch_held,
      sentAt: r.sent_at,
    }));
  }

  /**
   * Forget the want asked at `sentAt` — the one whose mail reached no device of the owner. A
   * want asked again since has another time and stays. Returns whether one was there.
   */
  async forgetWantedOut(
    ownerUserId: string,
    tier: ProfileTier,
    epochHeld: number,
    sentAt: string,
    tx: Tx,
  ): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM profile_wants_out
        WHERE owner_user_id = ? AND tier = ? AND epoch_held = ? AND sent_at = ?`,
      [ownerUserId, tier, epochHeld, sentAt],
    );
    return rowsAffected === 1;
  }

  /**
   * Forget every want this account sent to these owners, whatever its tier and epoch: a want
   * sent under a relation that has since changed is no longer "being answered". Returns
   * how many records went.
   */
  async forgetWantsOutOf(ownerUserIds: readonly string[], tx: Tx): Promise<number> {
    let forgotten = 0;
    for (const id of new Set(ownerUserIds)) {
      const { rowsAffected } = await tx.execute(
        `DELETE FROM profile_wants_out WHERE owner_user_id = ?`,
        [id],
      );
      forgotten += rowsAffected;
    }
    return forgotten;
  }

  // -- row shapes ---------------------------------------------------------------------

  private async ownOf(r: OwnRow): Promise<OwnProfileKey> {
    return {
      userId: r.user_id,
      epoch: r.epoch,
      root: await this.sealer.open(r.root_sealed),
      version: r.version,
      dirty: r.dirty === 1,
    };
  }

  private async inboundOf(r: InboundRow): Promise<HeldInboundKey> {
    return {
      ownerUserId: r.owner_user_id,
      tier: r.tier as ProfileTier,
      epoch: r.epoch,
      key: await this.sealer.open(r.key_sealed),
      receivedAt: r.received_at,
    };
  }
}
