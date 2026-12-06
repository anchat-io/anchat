/**
 * ConversationRepository — local-first reads + writes for conversations.
 */

import type { SqlArg, Tx } from "@/infrastructure/db";
import { PROFILE_WANTED } from "./userStub";

type ConversationType = "DIRECT" | "GROUP" | "CHANNEL";
type ConversationStatus = "ACTIVE" | "PENDING_ACCEPTANCE" | "DELETED";

export interface ConversationRow {
  conversation_id: string;
  conversation_type: ConversationType;
  name: string | null;
  description: string | null;
  public_description: string | null;
  avatar_url: string | null;
  avatar_encryption_key: string | null;
  public_avatar_cid: string | null;
  is_public: number;
  /**
   * Which cryptographic bargain this conversation was created under
   * (migration 0050): 'sender-keys' keeps forward secrecy, 'archive' keeps a
   * permanent history every member can read.
   *
   * FIXED AT CREATION AND NEVER UPDATED — including here. It is deliberately
   * absent from the ON CONFLICT clause below: a server that changed it could
   * turn a private group's past into a public archive on every device that
   * synced, and the whole reason this is not derived from `is_public` is that
   * `is_public` can move.
   */
  crypto_model: string;
  slug: string | null;
  join_allowed_tiers: string;
  screenshot_block_enabled: number;
  member_list_hidden: number;
  /** Shared group background id. NULL = app default. */
  background_id: string | null;
  status: ConversationStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  deleted_at: string | null;
  client_status: "PENDING" | "SYNCED" | "FAILED";
  client_unread_count: number;
  server_seq: number | null;
  /** Conversation-axis seq `created_by` was last set at (0130); see updateOwnerLocal. */
  owner_seq: number | null;
  last_seq: number;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class ConversationRepository {
  constructor(private readonly db: DbHandle) {}

  // Pass `tx` when called inside a runInTransaction apply loop that may have
  // written this row earlier in the same batch (e.g. create+delete coalesced on
  // one topic) — top-level reads run on a separate read connection that cannot
  // see uncommitted rows. Outside a transaction, omit it.
  async findById(conversationId: string, tx?: Tx): Promise<ConversationRow | null> {
    return (tx ?? this.db).get<ConversationRow>(
      `SELECT * FROM conversations WHERE conversation_id = ?`,
      [conversationId],
    );
  }

  async listForUser(userId: string): Promise<ConversationRow[]> {
    // Caller joins with conversation_participants externally as needed.
    // For now, return all non-deleted conversations the user is in.
    return this.db.getAll<ConversationRow>(
      `SELECT c.* FROM conversations c
       JOIN conversation_participants p ON p.conversation_id = c.conversation_id
       WHERE p.user_id = ? AND p.left_at IS NULL AND c.deleted_at IS NULL
       ORDER BY c.last_message_at DESC`,
      [userId],
    );
  }

  /**
   * The groups (not rooms, not DMs) this account currently belongs to — the
   * ones whose chains a device revocation has to move. An
   * invitation not yet accepted is not membership this device should act on.
   */
  async listActiveGroupIdsForUser(userId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT c.conversation_id FROM conversations c
       JOIN conversation_participants p ON p.conversation_id = c.conversation_id
       WHERE p.user_id = ? AND p.left_at IS NULL AND c.deleted_at IS NULL
         AND c.conversation_type = 'GROUP'
         AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED')`,
      [userId],
    );
    return rows.map(r => r.conversation_id);
  }

  /**
   * The active groups the SERVER holds keys for: `listActiveGroupIdsForUser` less the
   * groups on devices only (`seq_domain = 'author'`, a private group). A question the
   * server answers per group (a share pull) is asked of these alone: a device-only group has
   * no server row, its pull is refused "not a participant", and that refusal reached the
   * membership convergence for a group the account is in (the signed
   * prekey purge).
   */
  async listActiveServerGroupIdsForUser(userId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT c.conversation_id FROM conversations c
       JOIN conversation_participants p ON p.conversation_id = c.conversation_id
       WHERE p.user_id = ? AND p.left_at IS NULL AND c.deleted_at IS NULL
         AND c.conversation_type = 'GROUP' AND c.seq_domain = 'server'
         AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED')`,
      [userId],
    );
    return rows.map(r => r.conversation_id);
  }

  /**
   * The accounts this one shares an accepted, active DM with — the people
   * whose presence it may hear (the server's
   * `oh.PresencePeers` is the authority). Both rows current and accepted — a
   * request still pending is not a DM yet — and no block this device knows of
   * either way: a block drops the topic, an unblock takes it again.
   */
  async listDirectPeerIds(userId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ user_id: string }>(
      `SELECT DISTINCT them.user_id AS user_id
         FROM conversation_participants me
         JOIN conversation_participants them
           ON them.conversation_id = me.conversation_id AND them.user_id != me.user_id
         JOIN conversations c ON c.conversation_id = me.conversation_id
        WHERE me.user_id = ?
          AND c.conversation_type = 'DIRECT'
          AND (c.status IS NULL OR c.status = 'ACTIVE')
          AND c.deleted_at IS NULL
          AND me.left_at IS NULL AND them.left_at IS NULL
          AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
          AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')
          AND NOT EXISTS (SELECT 1 FROM user_blocks b
               WHERE (b.blocker_user_id = me.user_id AND b.blocked_user_id = them.user_id)
                  OR (b.blocker_user_id = them.user_id AND b.blocked_user_id = me.user_id))`,
      [userId],
    );
    return rows.map(r => r.user_id);
  }

  /**
   * The accepted, active DM between two accounts, or null when they share none.
   * A 1:1 ring over doors names no conversation, and the person
   * who can ring this account — and whom it can ring — is a contact: an accepted
   * DIRECT conversation. The call history and the call back name the call by
   * this conversation. No block filter: a block decides
   * whether a call may be placed, not which conversation it belongs to.
   */
  async findDirectBetween(userA: string, userB: string, tx?: Tx): Promise<string | null> {
    const row = await (tx ?? this.db).get<{ conversation_id: string }>(
      `SELECT c.conversation_id FROM conversations c
         JOIN conversation_participants a
           ON a.conversation_id = c.conversation_id AND a.user_id = ?
         JOIN conversation_participants b
           ON b.conversation_id = c.conversation_id AND b.user_id = ?
        WHERE c.conversation_type = 'DIRECT'
          AND (c.status IS NULL OR c.status = 'ACTIVE')
          AND c.deleted_at IS NULL
          AND a.left_at IS NULL AND b.left_at IS NULL
          AND (a.acceptance_status IS NULL OR a.acceptance_status = 'ACCEPTED')
          AND (b.acceptance_status IS NULL OR b.acceptance_status = 'ACCEPTED')
        ORDER BY c.created_at DESC
        LIMIT 1`,
      [userA, userB],
    );
    return row?.conversation_id ?? null;
  }

  async insertLocal(
    row: Omit<
      ConversationRow,
      | "client_status"
      | "server_seq"
      | "owner_seq"
      | "client_unread_count"
      | "last_seq"
      | "deleted_at"
      // Not written by the local create — the conversations schema defaults it
      // to 0 (screenshot protection off). Replicated state arrives via upsertFromSync.
      | "screenshot_block_enabled"
      // Same: defaults to 0 (member list visible); admin toggles it via
      // conversation.update, replicated back through upsertFromSync.
      | "member_list_hidden"
      // Same: NULL until an admin picks a background; replicated
      // back through upsertFromSync like any other group setting.
      | "background_id"
      // DERIVED FOR A GROUP, INHERITED FOR A ROOM — see the value below.
      | "crypto_model"
    > & {
      /**
       * REQUIRED for a CHANNEL, refused for anything else.
       *
       * A room has no bargain of its own: it is one of a group's rooms and
       * keeps the group's promise, which is why `room-create` copies the
       * parent's column server-side. Its own `is_public` is always 0 and means
       * nothing, so deriving from it — which is what this did — created every
       * room of a public group as 'sender-keys' while the server had it as
       * 'archive'. The creator then wrote v5 ciphertext into a conversation the
       * server, and every other member, read as an archive: messages that
       * nobody could open and no log could explain.
       */
      crypto_model?: string;
    },
    tx: Tx,
  ): Promise<void> {
    // A room's model is the parent's, and there is no second place to get it
    // from. Throwing beats guessing: a wrong guess here is unreadable messages
    // discovered days later on someone else's device.
    if (row.conversation_type === "CHANNEL" && !row.crypto_model) {
      throw new Error(
        "insertLocal: a CHANNEL must be given its parent group's crypto_model — " +
          "a room inherits the group's bargain and has no is_public of its own",
      );
    }
    const cryptoModel =
      row.conversation_type === "CHANNEL"
        ? (row.crypto_model as string)
        : row.is_public === 1
          ? "archive"
          : "sender-keys";
    await tx.execute(
      `INSERT INTO conversations (
        conversation_id, conversation_type, name, description, public_description,
        avatar_url, avatar_encryption_key, public_avatar_cid, is_public, crypto_model, slug,
        join_allowed_tiers, status, created_by, created_at, updated_at,
        last_message_at, client_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [
        row.conversation_id,
        row.conversation_type,
        row.name ?? null,
        row.description ?? null,
        row.public_description ?? null,
        row.avatar_url ?? null,
        row.avatar_encryption_key ?? null,
        row.public_avatar_cid ?? null,
        row.is_public,
        // THE SAME RULE THE SERVER APPLIES, and the reason it is repeated here
        // rather than awaited: this device is the creator, so its optimistic row
        // exists before the server's answer, and `upsertFromSync` deliberately
        // refuses to change the model on a row it has already confirmed. Left to
        // the column default, the creator of a public group would be the one
        // device writing the wrong format into its own group.
        //
        // Repeating a rule is a drift risk, so it is bounded on both sides: the
        // server writes the authoritative value, and the guarded update in
        // `upsertFromSync` corrects this guess exactly once — while the row is
        // still PENDING — and never again.
        //
        // A CHANNEL takes the parent's instead: `is_public` is the input that
        // decides a GROUP's bargain, and a room does not have one to decide.
        cryptoModel,
        row.slug ?? null,
        row.join_allowed_tiers ?? "",
        row.status,
        row.created_by,
        row.created_at,
        row.updated_at,
        row.last_message_at ?? null,
      ],
    );
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
    tx.emit(`conversation_meta_changed:${row.conversation_id}`);
  }

  async updateLocal(
    conversationId: string,
    changes: Partial<{
      name: string | null;
      description: string | null;
      public_description: string | null;
      avatar_url: string | null;
      avatar_encryption_key: string | null;
      public_avatar_cid: string | null;
      is_public: number;
      slug: string | null;
      join_allowed_tiers: string;
      screenshot_block_enabled: number;
      member_list_hidden: number;
      background_id: string | null;
      status: ConversationStatus;
      last_message_at: string;
      updated_at: string;
    }>,
    tx: Tx,
  ): Promise<void> {
    const keys = Object.keys(changes);
    if (keys.length === 0) return;
    const sets = keys.map(k => `${k} = ?`).join(", ");
    const args = keys.map(k => (changes as any)[k]);
    args.push(conversationId);
    const result = await tx.execute(
      `UPDATE conversations SET ${sets}, client_status = 'PENDING' WHERE conversation_id = ?`,
      args,
    );
    // Surface no-op updates: if the conversation row hasn't synced down yet
    // (or was wiped), the user's edit silently disappears. Logging beats
    // pretending it landed. The outbox row still ships to the server, which
    // is the source of truth — sync replay will reconcile.
    if (result.rowsAffected === 0) {
      console.warn(
        `[ConversationRepository] updateLocal: no row for ${conversationId}; outbox will still ship the change`,
      );
    }
    tx.emit(`conversation_meta_changed:${conversationId}`);
    tx.emit(`conversations_changed`, { conversationId });
  }

  async markDeletedLocal(conversationId: string, deletedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE conversations SET deleted_at = ?, status = 'DELETED' WHERE conversation_id = ?`,
      [deletedAt, conversationId],
    );
    tx.emit(`conversations_changed`, { conversationId });
    tx.emit(`conversation_meta_changed:${conversationId}`);
  }

  /**
   * Move the ownership authority (created_by) to the new owner. Used by
   * the transferGroupOwnership use case (optimistic), the membership reconcile
   * (the server's word after a refused transfer) and the
   * conversation.owner-changed apply handler. created_by is the single owner
   * signal across the app (isOwner, delete-auth, tier gates, group counts), so
   * updating it hands over all owner powers.
   *
   * `seq` is the hand-over's conversation-axis seq: its copies reach
   * a device on two topics in no order between them, so after A→B and B→C a
   * late A→B must move nothing. With a seq the owner moves only when newer than
   * `owner_seq`, which takes it. NULL (optimistic, reconcile, unstamped copy)
   * moves the owner and keeps `owner_seq`. Returns whether the owner moved.
   */
  async updateOwnerLocal(
    conversationId: string,
    newOwnerUserId: string,
    seq: number | null,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE conversations
          SET created_by = ?,
              owner_seq = CASE WHEN ? IS NULL THEN owner_seq ELSE ? END
        WHERE conversation_id = ?
          AND (? IS NULL OR owner_seq IS NULL OR ? > owner_seq)`,
      [newOwnerUserId, seq, seq, conversationId, seq, seq],
    );
    if (res.rowsAffected === 0) return false;
    tx.emit(`conversations_changed`, { conversationId });
    tx.emit(`conversation_meta_changed:${conversationId}`);
    return true;
  }

  async upsertFromSync(
    row: Partial<ConversationRow> & Pick<ConversationRow, "conversation_id">,
    tx: Tx,
  ): Promise<void> {
    // Does the caller's row carry this key at all? `undefined` is "not said";
    // `null` is a value.
    const said = (key: keyof ConversationRow): number => (row[key] !== undefined ? 1 : 0);
    // Read before the write: whether this event is the one that makes the row
    // (see the end of this method).
    const held = await tx.get<{ c: number }>(
      `SELECT 1 AS c FROM conversations WHERE conversation_id = ?`,
      [row.conversation_id],
    );
    // Use a generic UPSERT — only updates from an event at the row's seq or a newer one
    await tx.execute(
      `INSERT INTO conversations (
        conversation_id, conversation_type, name, description, public_description,
        avatar_url, avatar_encryption_key, public_avatar_cid, is_public, crypto_model, slug,
        join_allowed_tiers, screenshot_block_enabled, member_list_hidden, background_id, status,
        created_by, created_at,
        updated_at, last_message_at, deleted_at, client_status, server_seq, owner_seq, last_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        -- A COLUMN THE EVENT DOES NOT MENTION IS LEFT AS IT IS.
        -- Each flag below is 1 when the caller's row carries the key —
        -- null included, which is a value ("no background") — and 0 when it
        -- does not. Writing the INSERT's default for an unmentioned column
        -- stored "not said" as "off": a snapshot without member_list_hidden
        -- showed a new member the list the owner had hidden, and one without
        -- background_id took the group's background away. The rule
        -- crypto_model already followed, for every member-visible column.
        name = CASE WHEN ? = 1 THEN excluded.name ELSE conversations.name END,
        description = CASE WHEN ? = 1 THEN excluded.description ELSE conversations.description END,
        public_description = CASE WHEN ? = 1 THEN excluded.public_description ELSE conversations.public_description END,
        avatar_url = CASE WHEN ? = 1 THEN excluded.avatar_url ELSE conversations.avatar_url END,
        avatar_encryption_key = CASE WHEN ? = 1 THEN excluded.avatar_encryption_key ELSE conversations.avatar_encryption_key END,
        public_avatar_cid = CASE WHEN ? = 1 THEN excluded.public_avatar_cid ELSE conversations.public_avatar_cid END,
        is_public = CASE WHEN ? = 1 THEN excluded.is_public ELSE conversations.is_public END,
        -- CORRECTED ONCE, THEN FROZEN — AND ONLY WHEN THE SERVER ACTUALLY SAID.
        --
        -- Two conditions, and the first was missing once, on a device. The
        -- creator's optimistic row guessed this from is_public before the
        -- server answered, so a server value must be able to replace the guess
        -- while the row is still PENDING; after it is SYNCED nothing may move
        -- it, because a server able to flip this column would turn a private
        -- group's past into a public archive on every device that synced.
        --
        -- But an event that does not MENTION the model is not an event that
        -- sets it to the default. That distinction is the whole rule this
        -- codebase runs on, and breaking it here cost a test pass: the
        -- create-group event did not carry the column, the caller turned the
        -- absence into 'sender-keys', and it overwrote the creator's correct
        -- 'archive' — so the one device that made a public group was the one
        -- device writing private-group ciphertext into it.
        --
        -- 'unknown' IS ALSO CORRECTABLE, AND THAT COST A SECOND TEST PASS.
        --
        -- A device added to a group later inserts a BRAND-NEW row from the
        -- event that admitted it. That event came from a function built before
        -- the column existed and did not carry it, so the row was born with the
        -- INSERT's answer and immediately frozen as SYNCED: a member of a
        -- public group permanently convinced it was a private one, asking for
        -- sender keys nobody was sending, with three readable messages sitting
        -- on the device and no log line anywhere saying why. So the INSERT now
        -- writes 'unknown' when nothing was said, and any later event that DOES
        -- say corrects it. The correction can only ever run in that direction —
        -- never between two real models, which is the immutability that matters.
        --
        -- The bound parameter below is the raw value the caller passed, and is
        -- null when the caller said nothing.
        crypto_model = CASE
          WHEN ? IS NOT NULL
            AND (conversations.client_status = 'PENDING'
                 OR conversations.crypto_model = 'unknown')
            THEN excluded.crypto_model
          ELSE conversations.crypto_model
        END,
        slug = CASE WHEN ? = 1 THEN excluded.slug ELSE conversations.slug END,
        join_allowed_tiers = CASE WHEN ? = 1 THEN excluded.join_allowed_tiers ELSE conversations.join_allowed_tiers END,
        screenshot_block_enabled = CASE WHEN ? = 1 THEN excluded.screenshot_block_enabled ELSE conversations.screenshot_block_enabled END,
        member_list_hidden = CASE WHEN ? = 1 THEN excluded.member_list_hidden ELSE conversations.member_list_hidden END,
        background_id = CASE WHEN ? = 1 THEN excluded.background_id ELSE conversations.background_id END,
        -- A DELETE IS FINAL ON THIS DEVICE (security review of 1A). No server
        -- path revives a conversation — a new DM gets a new id — but the
        -- delete wrote no seq, so a conversation.updated arriving after it
        -- (feed and conversation topic apply in no fixed order) out-seqs the
        -- stored row and would put a deleted DM or room back (a group's own
        -- apply guard already refused it — this is the one place every
        -- writer passes). Status and deleted_at hold once deleted_at is set.
        status = CASE
          WHEN conversations.deleted_at IS NOT NULL THEN conversations.status
          WHEN ? = 1 THEN excluded.status
          ELSE conversations.status
        END,
        updated_at = excluded.updated_at,
        last_message_at = COALESCE(excluded.last_message_at, conversations.last_message_at),
        deleted_at = CASE
          WHEN conversations.deleted_at IS NOT NULL THEN conversations.deleted_at
          WHEN ? = 1 THEN excluded.deleted_at
          ELSE conversations.deleted_at
        END,
        server_seq = excluded.server_seq,
        last_seq = MAX(conversations.last_seq, excluded.last_seq),
        client_status = 'SYNCED'
      -- AN EVENT AT THE ROW'S OWN SEQ IS APPLIED AGAIN.
      -- It is the server's state at that seq, so applying it twice
      -- writes the same row: the guards above read no seq and hold at an equal
      -- one as at a higher (a delete stays final, the crypto model is
      -- corrected under the same condition), and this
      -- device's own edits still on their way are laid back over it by
      -- reapplyPendingUpdates below. What a strict compare lost: a rename sent
      -- offline, another admin's rename applied here first with the pending
      -- one put back over it, then the pending one refused — and every later
      -- delivery of that event, and the refusal's restore, came at the seq the
      -- row already stood at, so the phone showed its refused name for good.
      WHERE excluded.server_seq IS NULL
         OR conversations.server_seq IS NULL
         OR excluded.server_seq >= conversations.server_seq`,
      [
        row.conversation_id,
        row.conversation_type ?? "DIRECT",
        row.name ?? null,
        row.description ?? null,
        row.public_description ?? null,
        row.avatar_url ?? null,
        row.avatar_encryption_key ?? null,
        row.public_avatar_cid ?? null,
        row.is_public ?? 0,
        // 'unknown' — NOT the concealing default, which is what this was.
        //
        // The column is NOT NULL, so a brand-new row needs some value, and the
        // instinct is to write the safe one. But "this conversation conceals
        // its past" and "nobody has told us what this conversation is" are two
        // different facts, and writing the first for the second makes the
        // mistake unrecoverable: the row is SYNCED from that moment and the
        // guard above would never let a correction through. A third value costs
        // nothing, keeps them apart, and is what makes the repair possible.
        //
        // Nothing acts on 'unknown'. A send refuses and a reconcile refuses,
        // both loudly — see `GroupMessageCryptoAdapter`. Guessing which reader
        // to run would put the guess back where it was, one layer up.
        row.crypto_model ?? "unknown",
        row.slug ?? null,
        row.join_allowed_tiers ?? "",
        row.screenshot_block_enabled ?? 0,
        row.member_list_hidden ?? 0,
        row.background_id ?? null,
        row.status ?? "ACTIVE",
        row.created_by ?? "",
        row.created_at ?? new Date().toISOString(),
        row.updated_at ?? new Date().toISOString(),
        row.last_message_at ?? null,
        row.deleted_at ?? null,
        row.server_seq ?? null,
        // owner_seq, on INSERT only: created_by is the owner as of
        // this event's commit. ON CONFLICT never writes created_by, nor this.
        row.created_by ? (row.server_seq ?? null) : null,
        row.last_seq ?? 0,
        // The ON CONFLICT clause's own parameters, in the order they appear in
        // it: whether the caller's row MENTIONS each column (see the clause),
        // and — for the crypto model's CASE — the RAW value, so "the server did
        // not mention the model" stays distinguishable from "the server set it
        // to the default".
        said("name"),
        said("description"),
        said("public_description"),
        said("avatar_url"),
        said("avatar_encryption_key"),
        said("public_avatar_cid"),
        said("is_public"),
        row.crypto_model ?? null,
        said("slug"),
        said("join_allowed_tiers"),
        said("screenshot_block_enabled"),
        said("member_list_hidden"),
        said("background_id"),
        said("status"),
        said("deleted_at"),
      ],
    );
    await this.reapplyPendingUpdates(row.conversation_id, tx);
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
    tx.emit(`conversation_meta_changed:${row.conversation_id}`);
    // THE ROW THAT COMPLETES A RELATION ASKS AGAIN. A
    // member is an account this device may ask the server about only once it
    // holds BOTH rows: the participant row and this one, which says the
    // conversation is the server's (not a DM). The feed and the conversation's
    // topic apply in no fixed order, so a participant row can land first; the
    // profile pass it woke then read "no relation" and asked nothing, and
    // nothing woke it again. The event that makes this row does.
    if (!held) {
      const waiting = await tx.get<{ c: number }>(
        `SELECT 1 AS c
           FROM conversation_participants p
           JOIN conversations c ON c.conversation_id = p.conversation_id
          WHERE p.conversation_id = ? AND c.conversation_type != 'DIRECT'
          LIMIT 1`,
        [row.conversation_id],
      );
      if (waiting) tx.emit(PROFILE_WANTED);
    }
  }

  /**
   * This device's own edits of the conversation still on their way, laid back
   * over the server's row just written.
   *
   * The row's `server_seq` is the version this device has APPLIED from the
   * server, and nothing else moves it: an own edit's ack used to raise it to
   * the edit's seq (`markUpdateSynced`), which hid every other admin's change
   * committed below that seq and not yet applied here — its event, and then
   * the own echo carrying it, both lost the row's compare, and the device
   * showed the group's old name for good.
   *
   * What the ack was guarding is kept here instead: two quick edits of this
   * device, the second still in the outbox when the first's echo arrives. The
   * echo is the server's row as of the first edit and is applied, version and
   * all; the second edit's columns are then written back over it, because
   * they are this device's newer word, which the server will order after the
   * first (the outbox sends them in order) and announce in its own echo. Only
   * writes that may still land: waiting, in flight, or parked to be sent again
   * at boot (`FAILED`, `terminal = 0`) — never one the server refused, whose
   * value it does not hold. Read in `tx`, on the write connection: the
   * outbox row was committed by the edit's own transaction.
   */
  private async reapplyPendingUpdates(conversationId: string, tx: Tx): Promise<void> {
    const pending = await tx.getAll<{ payload: string }>(
      `SELECT payload FROM outbox
        WHERE op = 'conversation.update' AND conversation_id = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        ORDER BY enqueued_at, rowid`,
      [conversationId],
    );
    for (const { payload } of pending) {
      const changes = (JSON.parse(payload) as { changes?: Record<string, unknown> }).changes ?? {};
      const keys = PENDING_UPDATE_COLUMNS.filter(c => c in changes);
      if (keys.length === 0) continue;
      const sets = keys.map(k => `${k} = ?`).join(", ");
      await tx.execute(
        `UPDATE conversations SET ${sets}, client_status = 'PENDING' WHERE conversation_id = ?`,
        [...keys.map(k => changes[k] as SqlArg), conversationId],
      );
    }
  }
}

/**
 * The columns an own `conversation.update` writes locally (`updateLocal`'s
 * shape), laid back over a synced row while the edit is on its way. A fixed
 * list, so no key a payload holds becomes SQL.
 */
const PENDING_UPDATE_COLUMNS = [
  "name",
  "description",
  "public_description",
  "avatar_url",
  "avatar_encryption_key",
  "public_avatar_cid",
  "is_public",
  "slug",
  "join_allowed_tiers",
  "screenshot_block_enabled",
  "member_list_hidden",
  "background_id",
] as const;
