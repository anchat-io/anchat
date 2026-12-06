/**
 * UserRepository + UserSettingsRepository.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

interface UserRow {
  user_id: string;
  username: string;
  display_name: string | null;
  bio: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  /** The own avatar chosen and not yet uploaded (migration 0180); null on a peer's row. */
  avatar_pending_id: string | null;
  avatar_pending_key: string | null;
  preferences: string | null;
  is_active: number;
  ghost_trail_enabled: number;
  // Profile flag, learned from the encrypted profile (`full` only). When 1, a DM
  // with this user secures the screen on BOTH devices (screenshot block).
  screenshot_block_enabled: number;
  status: string | null;
  status_updated_at: string | null;
  created_at: string;
  /** The version of the blob this row was written from (migration 0170; was `server_seq`). */
  profile_version: number | null;
  profile_epoch: number | null;
  /** 1 = from the `full` blob, 2 = from the `card` blob, NULL = no profile applied. */
  profile_tier: number | null;
  profile_digest: string | null;
  /**
   * The NAMED reason the row has no current profile, NULL
   * when it holds one. A placeholder is a state, never an empty name.
   */
  profile_state: string | null;
  handle_verified_for: string | null;
}

export interface UserSettingsRow {
  user_id: string;
  notifications_enabled: number;
  invite_only_enabled: number;
  invite_code: string | null;
  screenshot_block_enabled: number;
  touch_reveal_enabled: number;
  voice_mask_enabled: number;
  // Additional toggles present in the canonical schema but currently lacking
  // UI surfaces.
  message_preview: number;
  typing_indicators_enabled: number;
  privacy_level: string;
  allow_group_invites: number;
  theme: string;
  /** The user's default background for DMs. NULL = app default. */
  dm_background_id: string | null;
  /**
   * "Don't accept calls": the server enforces it and no
   * peer may learn it, so it lives here and never in a profile. Optional for the
   * same reason as `wallet_cloak_enabled`: an event without it keeps the stored value.
   */
  calls_disabled_global?: number | null;
  /**
   * Wallet Cloak. Optional because an event or snapshot from a server
   * that predates it has no such field — and absent must keep the stored value.
   */
  wallet_cloak_enabled?: number | null;
  /**
   * The seq on the account's settings topic of the server state `invite_code`
   * reflects (migration 0305). NULL: none known — a code drawn here and not yet accepted.
   * Local only: an event never carries it (its `server_seq` is what a writer compares).
   */
  invite_code_seq?: number | null;
  /**
   * 1: the server holds a code at `invite_code_seq` this device has not received yet (another
   * device's rotation, its mail on the way; migration 0307). Local only.
   */
  invite_code_awaited?: number | null;
  updated_at: string;
  server_seq: number | null;
}

interface HeldPairCode {
  invite_code: string | null;
  invite_code_seq: number | null;
}

/** What taking a server pair code did: named, so every path's log can say it. */
export interface PairCodeAdoption {
  outcome: "applied" | "same" | "older";
  /** The seq held before, null when none. */
  heldSeq: number | null;
}

/** The settings row as the server sends it: a `user-settings.updated` event, the snapshot's row. */
export type UserSettingsSyncRow = UserSettingsRow & {
  /**
   * Whether the server holds a pair code at this row's `server_seq` (its tag is not null). Never stored: a 0 drops a code accepted before it. Absent: an older server.
   */
  invite_code_set?: number | null;
};

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class UserRepository {
  constructor(private readonly db: DbHandle) {}

  async findById(userId: string): Promise<UserRow | null> {
    return this.db.get<UserRow>(`SELECT * FROM users WHERE user_id = ?`, [userId]);
  }

  /** The readable username on the row, inside the caller's transaction (null: none, or no row). */
  async usernameOf(userId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ username: string | null }>(
      `SELECT username FROM users WHERE user_id = ?`,
      [userId],
    );
    return row?.username ?? null;
  }

  /**
   * `findById` through the write connection, for a read made because the row
   * just changed: the read connection can still answer with the row as it was
   * before the commit, and nothing would ask again.
   */
  async findByIdFresh(userId: string): Promise<UserRow | null> {
    return this.db.getFresh<UserRow>(`SELECT * FROM users WHERE user_id = ?`, [userId]);
  }

  /**
   * The OWNER'S edit of its own row (and the row a signup seeds). A peer's
   * profile columns are written by `ProfileSync` and nothing else
   * (`tests/specs/profile-sync-single-writer.test.ts`): this method is for the
   * signed-in account's own `userId`, called by the settings use cases.
   */
  async updateLocal(
    userId: string,
    changes: Partial<{
      display_name: string;
      username: string;
      bio: string | null;
      profile_picture_url: string | null;
      avatar_encryption_key: string | null;
      ghost_trail_enabled: number;
      screenshot_block_enabled: number;
      preferences: string;
    }>,
    tx: Tx,
  ): Promise<void> {
    const keys = Object.keys(changes);
    if (keys.length === 0) return;
    // Ensure the row exists first — during signup the seed insert can fail
    // silently if infra wasn't ready when handleUsernameSubmit ran, and then
    // a plain UPDATE here no-ops and the user's bio/display_name/avatar are
    // silently lost locally. INSERT OR IGNORE creates a stub row keyed by
    // user_id; the UPDATE below then writes the actual fields.
    const ts = new Date().toISOString();
    await tx.execute(
      `INSERT OR IGNORE INTO users
        (user_id, is_active, ghost_trail_enabled, status, created_at, updated_at)
       VALUES (?, 0, 0, 'OFFLINE', ?, ?)`,
      [userId, ts, ts],
    );
    const sets = keys.map(k => `${k} = ?`).join(", ");
    const args = keys.map(k => (changes as any)[k]);
    args.push(userId);
    await tx.execute(`UPDATE users SET ${sets} WHERE user_id = ?`, args);
    tx.emit(`users_changed`, { userId });
  }

  /**
   * The own avatar a picture has been chosen for and not uploaded yet (migration
   * 0180): its id (which names the sealed upload and the phone's
   * own copy) and its file key. Null when nothing is pending. Inside the caller's
   * transaction: the writers that ask decide what to take back from it.
   */
  async pendingAvatarOf(
    userId: string,
    tx: Tx,
  ): Promise<{ avatarId: string; keyHex: string } | null> {
    const row = await tx.get<{
      avatar_pending_id: string | null;
      avatar_pending_key: string | null;
    }>(`SELECT avatar_pending_id, avatar_pending_key FROM users WHERE user_id = ?`, [userId]);
    if (!row?.avatar_pending_id) return null;
    if (!row.avatar_pending_key) {
      // The pair is written together and cleared together; half of it is a fault, said.
      throw new Error(`users row ${userId} has a pending avatar id without its key`);
    }
    return { avatarId: row.avatar_pending_id, keyHex: row.avatar_pending_key };
  }

  /** The id of the pending avatar as committed (the write connection), or null: the upload step asks it between files. */
  async pendingAvatarIdFresh(userId: string): Promise<string | null> {
    const row = await this.db.getFresh<{ avatar_pending_id: string | null }>(
      `SELECT avatar_pending_id FROM users WHERE user_id = ?`,
      [userId],
    );
    return row?.avatar_pending_id ?? null;
  }

  /**
   * A picture was chosen: the row now has a pending avatar, and keeps the avatar the
   * profile holds (`profile_picture_url`) until the upload lands — the two are different
   * facts and stay in different columns.
   */
  async setPendingAvatar(userId: string, avatarId: string, keyHex: string, tx: Tx): Promise<void> {
    // The same stub `updateLocal` makes: a signup that wrote no row yet still takes the pick.
    const ts = new Date().toISOString();
    await tx.execute(
      `INSERT OR IGNORE INTO users
        (user_id, is_active, ghost_trail_enabled, status, created_at, updated_at)
       VALUES (?, 0, 0, 'OFFLINE', ?, ?)`,
      [userId, ts, ts],
    );
    await tx.execute(
      `UPDATE users SET avatar_pending_id = ?, avatar_pending_key = ? WHERE user_id = ?`,
      [avatarId, keyHex, userId],
    );
    tx.emit(`users_changed`, { userId });
  }

  /**
   * The pending avatar `avatarId` was taken back or refused: the row keeps the avatar the
   * profile holds. Keyed by the id, so a late settle of an older pick never clears a newer one.
   */
  async clearPendingAvatar(userId: string, avatarId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE users SET avatar_pending_id = NULL, avatar_pending_key = NULL
       WHERE user_id = ? AND avatar_pending_id = ?`,
      [userId, avatarId],
    );
    if (res.rowsAffected > 0) tx.emit(`users_changed`, { userId });
  }

  /**
   * The pending avatar `avatarId` is stored as `cid`: it becomes the avatar the row holds,
   * with its key, and nothing is pending any more — one statement. False when the row's
   * pending avatar is not `avatarId` (a newer pick, a take-back or a refusal got there
   * first): nothing was written, and the caller's upload is moot.
   */
  async completePendingAvatar(
    userId: string,
    avatarId: string,
    cid: string,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE users
          SET profile_picture_url = ?, avatar_encryption_key = avatar_pending_key,
              avatar_pending_id = NULL, avatar_pending_key = NULL, updated_at = ?
        WHERE user_id = ? AND avatar_pending_id = ?`,
      [cid, new Date().toISOString(), userId, avatarId],
    );
    if (res.rowsAffected === 0) return false;
    tx.emit(`users_changed`, { userId });
    return true;
  }

  /**
   * The owner's tier, as the server wrote it (`nft-reconcile`, on the owner's
   * own topic): the one thing a `preferences.updated` event carries. A peer's
   * tier is the server's word through the gated `user.tiers`, never a
   * column this device copies from an event, so only the SELF row takes it.
   */
  async applyOwnPreferences(userId: string, preferences: string | null, tx: Tx): Promise<boolean> {
    const res = await tx.execute(`UPDATE users SET preferences = ? WHERE user_id = ?`, [
      preferences,
      userId,
    ]);
    if (res.rowsAffected === 0) return false;
    tx.emit(`users_changed`, { userId });
    return true;
  }

  /**
   * Apply a presence update (status + last_seen) from the gateway's ephemeral
   * presence (applyHandlers/ephemeral.ts, presenceSeed) or this device's own
   * update. Bypasses the `applySparseUpdate` monotonic guard because
   * presence events are NOT in the events log — they have no `server_seq`
   * to compare against, and the server already enforces ordering by
   * `last_seen`. Also writes `last_seen` which `applySparseUpdate` doesn't
   * include in its allowed-columns list.
   *
   * Returns `false` (no-op) if no local user row exists.
   */
  async applyPresenceUpdate(
    userId: string,
    status: string,
    lastSeen: string | null,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE users SET status = ?, last_seen = ?, updated_at = ?
        WHERE user_id = ?`,
      [status, lastSeen ?? new Date().toISOString(), new Date().toISOString(), userId],
    );
    if (res.rowsAffected === 0) {
      // No local `users` row for this subject → the presence frame is dropped.
      // Presence now arrives only for DM peers (presence/u/<uid>),
      // whose rows this device holds; this guard was how it stayed scoped on
      // the old namespace-wide topic — and it ALSO dropped a group
      // co-member's presence until their profile row reaches us (a new member's profile is fanned only on the conversation topic, which a
      // non-admin subscribes to only while the chat is open). Log it (debug, not
      // silent) so the row-distribution gap is diagnosable; the durable fix is
      // delivering co-member profiles to member feeds.
      logger.debug("presence.dropped_unknown_user", { userId, status });
      return false;
    }
    // The ONE path every presence write takes — incoming peer frames AND this
    // device's own heartbeat (`updatePresence`). Presence is EPHEMERAL and
    // fires every heartbeat. It must NOT emit
    // `users_changed` — that topic drives the message-list full re-query
    // (useMessages) + the sender rows it bundles, so emitting it on
    // every presence tick re-queried all 50 messages every second (2s query
    // churn, avatar flicker, "real-time feels slow"). Presence has its own topic
    // that only the presence loaders (usePresence, useChatPresence) listen to.
    tx.emit(`presence_changed:global`, { userId });
    return true;
  }

  /**
   * Nothing is known of this user's presence any more: this device stopped
   * listening to them (a block, the DM gone). NULL, never OFFLINE with a time —
   * "offline since now" is a fact this device does not have, and showing it
   * would be presence the relationship no longer carries.
   */
  async forgetPresence(userId: string, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE users SET status = NULL, last_seen = NULL WHERE user_id = ?`, [
      userId,
    ]);
    tx.emit(`presence_changed:global`, { userId });
  }
}

export class UserSettingsRepository {
  constructor(private readonly db: DbHandle) {}

  async findByUserId(userId: string, tx?: Tx): Promise<UserSettingsRow | null> {
    const sql = `SELECT * FROM user_settings WHERE user_id = ?`;
    return tx
      ? tx.get<UserSettingsRow>(sql, [userId])
      : this.db.get<UserSettingsRow>(sql, [userId]);
  }

  /**
   * The settings row through the WRITE connection. A reader woken by
   * `user_settings_changed` asks for the row that change just committed; the
   * read connection lags behind the write stream and would answer
   * with the previous value.
   */
  async findByUserIdFresh(userId: string): Promise<UserSettingsRow | null> {
    return this.db.getFresh<UserSettingsRow>(`SELECT * FROM user_settings WHERE user_id = ?`, [
      userId,
    ]);
  }

  async updateFieldLocal(
    userId: string,
    field: string,
    value: string | number | null,
    tx: Tx,
  ): Promise<void> {
    // Caller responsible for using a known column name
    await tx.execute(
      `INSERT INTO user_settings (user_id, ${field}, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         ${field} = excluded.${field},
         updated_at = excluded.updated_at`,
      [userId, value, new Date().toISOString()],
    );
    tx.emit(`user_settings_changed:${userId}`);
  }

  /**
   * Multi-field upsert in ONE statement + ONE emit. Used by setStealthMode so
   * the master flips all privacy flags atomically — a single
   * `user_settings_changed` fires once → every subscribed row re-reads once →
   * the toggles flip together (no per-field stagger / flicker).
   * Caller is responsible for using known column names.
   */
  async updateFieldsLocal(
    userId: string,
    fields: Record<string, string | number | null>,
    tx: Tx,
  ): Promise<void> {
    // The pair code shown is the one the server holds: it is written only
    // in the server's order (`adoptServerPairCode`, `serverPairCodeChanged`). A code drawn here
    // lives in its rotation's outbox row until the server accepts it.
    if ("invite_code" in fields || "invite_code_seq" in fields || "invite_code_awaited" in fields) {
      throw new Error("user settings: the pair code is written only in the server's order");
    }
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const cols = keys.join(", ");
    const placeholders = keys.map(() => "?").join(", ");
    const setClause = keys.map(k => `${k} = excluded.${k}`).join(", ");
    await tx.execute(
      `INSERT INTO user_settings (user_id, ${cols}, updated_at)
       VALUES (?, ${placeholders}, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         ${setClause},
         updated_at = excluded.updated_at`,
      [userId, ...keys.map(k => fields[k]), new Date().toISOString()],
    );
    tx.emit(`user_settings_changed:${userId}`);
  }

  private async heldPairCode(userId: string, tx: Tx): Promise<HeldPairCode | null> {
    return tx.get<HeldPairCode>(
      `SELECT invite_code, invite_code_seq FROM user_settings WHERE user_id = ?`,
      [userId],
    );
  }

  /**
   * The server's pair code as it stood at `seq` on the settings topic: `code` (null
   * for a clear) taken only over an older known state — a sibling's `profile.keys` mail, or the
   * ack of this device's own write (`pairCodeAck.ts`). One order for every path, the
   * server's: mails may land in any order and any number of rotations behind (a burst on one
   * device), and the newer commit wins. A held code with no seq is no server state and
   * yields. At the seq a change was announced with no value (`serverPairCodeChanged`), its value
   * is taken. The outcome is named for the caller's log: `applied`, `same` (this state is held
   * already) or `older` (a newer one is held; the value is dropped).
   */
  async adoptServerPairCode(
    userId: string,
    code: string | null,
    seq: number,
    tx: Tx,
  ): Promise<PairCodeAdoption> {
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      throw new Error(`pair code: a server seq is a positive integer, got ${seq}`);
    }
    const held = await this.heldPairCode(userId, tx);
    const heldSeq = held?.invite_code_seq ?? null;
    const outcome: PairCodeAdoption["outcome"] =
      heldSeq === null || heldSeq < seq
        ? "applied"
        : heldSeq === seq && (held?.invite_code ?? null) === null && code !== null
          ? "applied"
          : heldSeq === seq
            ? "same"
            : "older";
    if (outcome === "applied") {
      await tx.execute(
        `INSERT INTO user_settings (user_id, invite_code, invite_code_seq, invite_code_awaited)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(user_id) DO UPDATE SET
           invite_code = excluded.invite_code, invite_code_seq = excluded.invite_code_seq,
           invite_code_awaited = 0`,
        [userId, code, seq],
      );
      tx.emit(`user_settings_changed:${userId}`);
    }
    return { outcome, heldSeq };
  }

  /**
   * The server's pair code changed at `seq` and its value is not here: a rotation
   * (`stealth-code.rotated`, `holdsCode` true) whose mail has not arrived, or a clear (a settings
   * row whose `invite_code_set` is 0, `holdsCode` false). A held code older than `seq`, or with no
   * seq at all (held from before migration 0305), is not the server's any more: it is
   * dropped and the seq kept, so the rotation's mail is taken when it lands and an older one never.
   * After a rotation the device knows a code exists that it does not hold yet: `awaited`, which
   * the screen says plainly and which no mail repeats as "no code". That
   * holds on the device that drew it too: its own event may come before its ack, which then takes
   * the code at the same seq. Every outcome is logged by name.
   */
  async serverPairCodeChanged(
    userId: string,
    seq: number,
    holdsCode: boolean,
    tx: Tx,
  ): Promise<void> {
    const held = await this.heldPairCode(userId, tx);
    const heldSeq = held?.invite_code_seq ?? null;
    const outcome: "dropped" | "noted" | "held-newer" =
      heldSeq !== null && heldSeq >= seq ? "held-newer" : held?.invite_code ? "dropped" : "noted";
    logger.info("settings.pair_code_server_changed", {
      seq,
      held_seq: heldSeq,
      outcome,
      awaited: outcome !== "held-newer" && holdsCode,
    });
    if (outcome === "held-newer") return;
    await tx.execute(
      `INSERT INTO user_settings (user_id, invite_code, invite_code_seq, invite_code_awaited)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         invite_code = NULL, invite_code_seq = excluded.invite_code_seq,
         invite_code_awaited = excluded.invite_code_awaited`,
      [userId, seq, holdsCode ? 1 : 0],
    );
    tx.emit(`user_settings_changed:${userId}`);
  }

  async upsertFromSync(row: UserSettingsSyncRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO user_settings
        (user_id, notifications_enabled, invite_only_enabled, invite_code,
         screenshot_block_enabled, touch_reveal_enabled,
         voice_mask_enabled, message_preview,
         typing_indicators_enabled, privacy_level, allow_group_invites,
         theme, dm_background_id, wallet_cloak_enabled,
         updated_at, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         notifications_enabled = excluded.notifications_enabled,
         invite_only_enabled = excluded.invite_only_enabled,
         -- The server holds only the TAG of a pair code: an
         -- event of the settings row carries no code, and must leave the owner's
         -- own copy alone, not blank it.
         invite_code = COALESCE(excluded.invite_code, user_settings.invite_code),
         screenshot_block_enabled = excluded.screenshot_block_enabled,
         touch_reveal_enabled = excluded.touch_reveal_enabled,
         voice_mask_enabled = excluded.voice_mask_enabled,
         message_preview = excluded.message_preview,
         typing_indicators_enabled = excluded.typing_indicators_enabled,
         privacy_level = excluded.privacy_level,
         allow_group_invites = excluded.allow_group_invites,
         theme = excluded.theme,
         dm_background_id = excluded.dm_background_id,
         -- An event from a server that predates Wallet Cloak carries no
         -- such field; it must leave the stored flag alone, not switch it off.
         wallet_cloak_enabled = COALESCE(?, user_settings.wallet_cloak_enabled),
         -- calls_disabled_global is not the server copy: the calls-off record of the account lays
         -- it, and a server copy of this row must never overwrite it.
         updated_at = excluded.updated_at,
         server_seq = excluded.server_seq
       WHERE excluded.server_seq IS NULL
          OR user_settings.server_seq IS NULL
          OR excluded.server_seq > user_settings.server_seq`,
      [
        row.user_id,
        row.notifications_enabled,
        row.invite_only_enabled,
        row.invite_code,
        row.screenshot_block_enabled,
        row.touch_reveal_enabled,
        row.voice_mask_enabled,
        row.message_preview,
        row.typing_indicators_enabled,
        row.privacy_level,
        row.allow_group_invites,
        row.theme,
        row.dm_background_id ?? null,
        row.wallet_cloak_enabled ?? null,
        row.updated_at,
        row.server_seq,
        row.wallet_cloak_enabled ?? null,
      ],
    );
    // The server says whether it holds a code at this row's version: none, and a
    // code accepted before it is one the server dropped. An event of a server that does not say
    // (no `invite_code_set`) moves nothing.
    if (row.invite_code_set === 0 && typeof row.server_seq === "number") {
      await this.serverPairCodeChanged(row.user_id, row.server_seq, false, tx);
    }
    tx.emit(`user_settings_changed:${row.user_id}`);
  }
}
