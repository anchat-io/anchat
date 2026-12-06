/**
 * SpaceRepository — the device's copy of the server's Spaces.
 *
 * The server is the authority on whether a Space is live, who hosts it, who
 * holds a seat and when it ends; every change reaches every member as a
 * `space.*` event carrying the full state, and lands here through the apply
 * handlers (or from the answer of this device's own space-* call). The LIVE
 * badge, the people in a Space and the time it has left are read from these
 * rows — nothing else on the device says a Space is live.
 *
 * Change-event contract: every mutation emits `spaces_changed:${conversationId}`
 * and `spaces_changed_global` after commit.
 */

import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";

export interface SpaceRow {
  space_id: string;
  conversation_id: string;
  host_user_id: string;
  host_tier: string;
  max_participants: number | null;
  started_at: string;
  ends_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
}

/**
 * One device's seat. `seat_key` names it — derived by the server from the Space
 * and the device, so no member learns another's device ids. The `device_id`
 * column exists for the server's copy only and is never written here.
 */
interface SpaceParticipantRow {
  space_id: string;
  seat_key: string;
  user_id: string;
  joined_at: string;
  last_seen_at: string;
  left_at: string | null;
  hand_raised_at: string | null;
  /** When the hand last changed (server time) — orders a hand heard twice. */
  hand_changed_at: string | null;
  kicked_at: string | null;
  /** On the stage since (server time), or null — held on the seat (0089). */
  on_stage_at: string | null;
  /** When the stage last changed for this seat — orders a change heard twice. */
  stage_changed_at: string | null;
}

/**
 * A moderator's last decision on a person's microphone in a Space (0140): it
 * holds until a moderator lifts it, leaving and joining again included, and the
 * SFU holds it too — this is the device's copy, for what the screen shows.
 */
interface SpaceMuteRow {
  user_id: string;
  muted: 0 | 1;
  /** When it was decided (server time) — orders a decision heard twice. */
  changed_at: string;
  by_user_id: string;
}

/**
 * A moderator's last decision on a person's camera in a Space (0147): like the microphone's it holds until a moderator lifts it,
 * leaving and joining again included, and the SFU holds it too. A table of its
 * own, because it is a fact of its own: a person can be muted and seen, or
 * heard and not seen.
 */
interface SpaceVideoMuteRow {
  user_id: string;
  muted: 0 | 1;
  /** When it was decided (server time) — orders a decision heard twice. */
  changed_at: string;
  by_user_id: string;
}

/** One user holding a seat — the devices of one account folded together. */
export interface SpacePerson {
  user_id: string;
  joined_at: string;
  hand_raised_at: string | null;
  /** On the stage if any seat of theirs is (the host is always, and not listed so). */
  on_stage_at: string | null;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /**
   * The WRITE-handle read, for a value read straight after it was written. It has to be on CompositionRoot's `dbHandle` too: that object is
   * an allowlist and its cast hides an omission.
   */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/**
 * `fresh` reads through the WRITE connection: a reader woken by
 * `spaces_changed` asks what the write it was woken for made of the Space, and
 * the read connection can still answer from before it, or join a read
 * of the same statement already in flight from before the commit. The chat
 * list's LIVE badge stayed on after `space.ended` until the row was rebuilt
 * (Pixel).
 */
export interface SpaceReadOptions {
  fresh?: boolean;
}

/** A Space counts as live until it ends or its time runs out, whichever first. */
export function isSpaceLive(space: SpaceRow, nowIso: string): boolean {
  return space.ended_at === null && (space.ends_at === null || space.ends_at > nowIso);
}

export class SpaceRepository {
  constructor(private readonly db: DbHandle) {}

  async findById(spaceId: string): Promise<SpaceRow | null> {
    return this.db.get<SpaceRow>(`SELECT * FROM spaces WHERE space_id = ? LIMIT 1`, [spaceId]);
  }

  /** The group's Space that has not ended — past its time or not (see isSpaceLive). */
  async findOpenByConversation(
    conversationId: string,
    options: SpaceReadOptions = {},
  ): Promise<SpaceRow | null> {
    return this.readOne<SpaceRow>(
      options,
      `SELECT * FROM spaces WHERE conversation_id = ? AND ended_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [conversationId],
    );
  }

  /** Who holds a seat now, one entry per user, in the order they came in. */
  async listPeople(spaceId: string, options: SpaceReadOptions = {}): Promise<SpacePerson[]> {
    return this.readAll<SpacePerson>(
      options,
      `SELECT user_id, MIN(joined_at) AS joined_at, MAX(hand_raised_at) AS hand_raised_at,
              MAX(on_stage_at) AS on_stage_at
       FROM space_participants
       WHERE space_id = ? AND left_at IS NULL
       GROUP BY user_id ORDER BY MIN(joined_at)`,
      [spaceId],
    );
  }

  /** Everyone a moderator's mute holds on now, in the Space. */
  async listMuted(spaceId: string, options: SpaceReadOptions = {}): Promise<string[]> {
    const rows = await this.readAll<{ user_id: string }>(
      options,
      `SELECT user_id FROM space_mutes WHERE space_id = ? AND muted = 1`,
      [spaceId],
    );
    return rows.map(r => r.user_id);
  }

  /** Everyone a moderator's camera-off holds on now, in the Space. */
  async listVideoMuted(spaceId: string, options: SpaceReadOptions = {}): Promise<string[]> {
    const rows = await this.readAll<{ user_id: string }>(
      options,
      `SELECT user_id FROM space_video_mutes WHERE space_id = ? AND muted = 1`,
      [spaceId],
    );
    return rows.map(r => r.user_id);
  }

  /**
   * Whether a moderator's camera-off holds on this person now. Its
   * whole purpose is to observe a decision that was applied a moment ago — the
   * call asks it as the person answers a request for their camera — so it reads
   * through the write connection: the plain read connection lags behind the
   * sync write stream and could answer "no decision" to a camera-off
   * that has just landed.
   */
  async isVideoMuted(spaceId: string, userId: string): Promise<boolean> {
    const row = await this.db.getFresh<{ n: number }>(
      `SELECT 1 AS n FROM space_video_mutes WHERE space_id = ? AND user_id = ? AND muted = 1 LIMIT 1`,
      [spaceId, userId],
    );
    return row !== null;
  }

  async wasKicked(spaceId: string, userId: string): Promise<boolean> {
    const row = await this.db.get<{ n: number }>(
      `SELECT 1 AS n FROM space_participants
       WHERE space_id = ? AND user_id = ? AND kicked_at IS NOT NULL LIMIT 1`,
      [spaceId, userId],
    );
    return row !== null;
  }

  /** `space.started`, or this device's own start answer. */
  async upsertSpace(row: SpaceRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO spaces
         (space_id, conversation_id, host_user_id, host_tier, max_participants,
          started_at, ends_at, ended_at, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_id) DO UPDATE SET
         max_participants = excluded.max_participants,
         ends_at          = excluded.ends_at,
         ended_at         = COALESCE(spaces.ended_at, excluded.ended_at),
         end_reason       = COALESCE(spaces.end_reason, excluded.end_reason)`,
      [
        row.space_id,
        row.conversation_id,
        row.host_user_id,
        row.host_tier,
        row.max_participants,
        row.started_at,
        row.ends_at,
        row.ended_at,
        row.end_reason,
      ],
    );
    this.emit(tx, row.conversation_id);
  }

  /**
   * `space.ended`. Written even when the start never reached this device (a
   * member who was offline for the whole Space learns only that it ended), so
   * a late start cannot resurrect it.
   */
  async markEnded(row: SpaceRow, tx: Tx): Promise<void> {
    await this.upsertSpace(row, tx);
    await tx.execute(
      `UPDATE spaces SET ended_at = ?, end_reason = ?
       WHERE space_id = ? AND ended_at IS NULL`,
      [row.ended_at, row.end_reason, row.space_id],
    );
    await tx.execute(
      `UPDATE space_participants SET left_at = ?, on_stage_at = NULL
       WHERE space_id = ? AND left_at IS NULL`,
      [row.ended_at, row.space_id],
    );
    this.emit(tx, row.conversation_id);
  }

  /**
   * `space.participant_joined`, or this device's own join answer. A seat that
   * left is reopened only by a join newer than the leave, so the same join
   * applied twice (the event, then the answer) cannot undo a leave between
   * them; a removed user is never seated.
   *
   * The seat carries the person's stage as the server gave it (a device
   * joining while they are on the stage is on it too). A reopened seat takes
   * it as given; the same join heard again keeps a newer stage change already
   * applied here.
   */
  async upsertSeat(
    conversationId: string,
    seat: Pick<
      SpaceParticipantRow,
      "space_id" | "seat_key" | "user_id" | "joined_at" | "on_stage_at" | "stage_changed_at"
    >,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO space_participants
         (space_id, seat_key, user_id, joined_at, last_seen_at, on_stage_at, stage_changed_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM space_participants
                         WHERE space_id = ? AND user_id = ? AND kicked_at IS NOT NULL)
       ON CONFLICT(space_id, seat_key) DO UPDATE SET
         joined_at = excluded.joined_at,
         left_at   = NULL,
         on_stage_at = CASE
           WHEN space_participants.left_at IS NOT NULL
             OR space_participants.stage_changed_at IS NULL
             OR space_participants.stage_changed_at <= COALESCE(excluded.stage_changed_at, '')
           THEN excluded.on_stage_at ELSE space_participants.on_stage_at END,
         stage_changed_at = CASE
           WHEN space_participants.left_at IS NOT NULL
             OR space_participants.stage_changed_at IS NULL
             OR space_participants.stage_changed_at <= COALESCE(excluded.stage_changed_at, '')
           THEN excluded.stage_changed_at ELSE space_participants.stage_changed_at END
       WHERE space_participants.kicked_at IS NULL
         AND ((space_participants.left_at IS NULL
               AND excluded.joined_at >= space_participants.joined_at)
              OR space_participants.left_at < excluded.joined_at)`,
      [
        seat.space_id,
        seat.seat_key,
        seat.user_id,
        seat.joined_at,
        seat.joined_at,
        seat.on_stage_at,
        seat.stage_changed_at,
        seat.space_id,
        seat.user_id,
      ],
    );
    this.emit(tx, conversationId);
  }

  /**
   * Every seat held when this device joined, from its join answer — the
   * server's copy, seat by seat, as of `readAtIso` (the answer's `read_at`).
   * Events may already have moved past that list by the time it lands, so it
   * only fills in what is older than it: a seat it does not list is left only
   * if that seat joined before the list was read; a seat that left, or whose
   * owner was removed, after the list was read stays so.
   */
  async replaceHeldSeats(
    conversationId: string,
    spaceId: string,
    seats: readonly Pick<
      SpaceParticipantRow,
      | "seat_key"
      | "user_id"
      | "joined_at"
      | "hand_raised_at"
      | "hand_changed_at"
      | "on_stage_at"
      | "stage_changed_at"
    >[],
    readAtIso: string,
    tx: Tx,
  ): Promise<void> {
    const held = seats.map(s => s.seat_key);
    await tx.execute(
      `UPDATE space_participants SET left_at = ?, hand_raised_at = NULL, on_stage_at = NULL
       WHERE space_id = ? AND left_at IS NULL AND joined_at <= ?
         AND seat_key NOT IN (${held.map(() => "?").join(",") || "''"})`,
      [readAtIso, spaceId, readAtIso, ...held],
    );
    for (const seat of seats) {
      await tx.execute(
        `INSERT INTO space_participants
           (space_id, seat_key, user_id, joined_at, last_seen_at, hand_raised_at,
            hand_changed_at, on_stage_at, stage_changed_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM space_participants
                           WHERE space_id = ? AND user_id = ? AND kicked_at IS NOT NULL)
         ON CONFLICT(space_id, seat_key) DO UPDATE SET
           joined_at       = excluded.joined_at,
           left_at         = NULL,
           -- The hand only if the list's is not older than the one already
           -- here: a space.hand event may have landed after the list was read.
           hand_raised_at  = CASE
             WHEN space_participants.hand_changed_at IS NULL
               OR space_participants.hand_changed_at <= COALESCE(excluded.hand_changed_at, '')
             THEN excluded.hand_raised_at ELSE space_participants.hand_raised_at END,
           hand_changed_at = CASE
             WHEN space_participants.hand_changed_at IS NULL
               OR space_participants.hand_changed_at <= COALESCE(excluded.hand_changed_at, '')
             THEN excluded.hand_changed_at ELSE space_participants.hand_changed_at END,
           -- The stage likewise, by when it changed (a space.stage event may
           -- have landed after the list was read).
           on_stage_at     = CASE
             WHEN space_participants.stage_changed_at IS NULL
               OR space_participants.stage_changed_at <= COALESCE(excluded.stage_changed_at, '')
             THEN excluded.on_stage_at ELSE space_participants.on_stage_at END,
           stage_changed_at = CASE
             WHEN space_participants.stage_changed_at IS NULL
               OR space_participants.stage_changed_at <= COALESCE(excluded.stage_changed_at, '')
             THEN excluded.stage_changed_at ELSE space_participants.stage_changed_at END
         WHERE space_participants.kicked_at IS NULL
           AND (space_participants.left_at IS NULL
                OR space_participants.left_at < excluded.joined_at)`,
        [
          spaceId,
          seat.seat_key,
          seat.user_id,
          seat.joined_at,
          seat.joined_at,
          seat.hand_raised_at,
          seat.hand_changed_at,
          seat.on_stage_at,
          seat.stage_changed_at,
          spaceId,
          seat.user_id,
        ],
      );
    }
    this.emit(tx, conversationId);
  }

  /** `space.participant_left`. */
  async markLeft(
    conversationId: string,
    spaceId: string,
    userId: string,
    seatKey: string,
    leftAt: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE space_participants SET left_at = ?, hand_raised_at = NULL, on_stage_at = NULL
       WHERE space_id = ? AND user_id = ? AND seat_key = ? AND left_at IS NULL`,
      [leftAt, spaceId, userId, seatKey],
    );
    this.emit(tx, conversationId);
  }

  /**
   * `space.hand` — raised (an ISO time) or lowered (null), as of `changedAt`.
   * A change older than the one already here (a join answer's list landed
   * first) is not applied.
   */
  async setHand(
    conversationId: string,
    spaceId: string,
    userId: string,
    seatKey: string,
    raisedAt: string | null,
    changedAt: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE space_participants SET hand_raised_at = ?, hand_changed_at = ?
       WHERE space_id = ? AND user_id = ? AND seat_key = ? AND left_at IS NULL
         AND (hand_changed_at IS NULL OR hand_changed_at <= ?)`,
      [raisedAt, changedAt, spaceId, userId, seatKey, changedAt],
    );
    this.emit(tx, conversationId);
  }

  /**
   * `space.muted`, or one decision of a join answer's list: the newer decision
   * wins, so the same one heard twice — or an older one landing after — changes
   * nothing. `true` when it was applied.
   */
  async setMute(
    conversationId: string,
    spaceId: string,
    mute: SpaceMuteRow,
    tx: Tx,
  ): Promise<boolean> {
    // Nothing is stored for a conversation erased from this device.
    if (await isConversationClosed(tx, conversationId)) return false;
    const res = await tx.execute(
      `INSERT INTO space_mutes (space_id, user_id, muted, changed_at, by_user_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_id, user_id) DO UPDATE
         SET muted = excluded.muted, changed_at = excluded.changed_at,
             by_user_id = excluded.by_user_id
         WHERE excluded.changed_at > space_mutes.changed_at`,
      [spaceId, mute.user_id, mute.muted, mute.changed_at, mute.by_user_id],
    );
    if (res.rowsAffected === 0) return false;
    this.emit(tx, conversationId);
    return true;
  }

  /**
   * `space.video_muted`, or one camera decision of a join answer's list: the
   * newer decision wins, so the same one heard twice — or an older one landing
   * after — changes nothing. `true` when it was applied.
   */
  async setVideoMute(
    conversationId: string,
    spaceId: string,
    mute: SpaceVideoMuteRow,
    tx: Tx,
  ): Promise<boolean> {
    // Nothing is stored for a conversation erased from this device.
    if (await isConversationClosed(tx, conversationId)) return false;
    const res = await tx.execute(
      `INSERT INTO space_video_mutes (space_id, user_id, muted, changed_at, by_user_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_id, user_id) DO UPDATE
         SET muted = excluded.muted, changed_at = excluded.changed_at,
             by_user_id = excluded.by_user_id
         WHERE excluded.changed_at > space_video_mutes.changed_at`,
      [spaceId, mute.user_id, mute.muted, mute.changed_at, mute.by_user_id],
    );
    if (res.rowsAffected === 0) return false;
    this.emit(tx, conversationId);
    return true;
  }

  /**
   * `space.kicked` — every seat of the user, and they stay out. A device that
   * never saw them join still records the removal, on a seat of its own naming
   * (`removed:<user>`), so a late `participant_joined` cannot seat them.
   */
  async markKicked(
    conversationId: string,
    spaceId: string,
    userId: string,
    kickedAt: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO space_participants
         (space_id, seat_key, user_id, joined_at, last_seen_at, left_at, kicked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_id, seat_key) DO NOTHING`,
      [spaceId, `removed:${userId}`, userId, kickedAt, kickedAt, kickedAt, kickedAt],
    );
    await tx.execute(
      `UPDATE space_participants
       SET left_at = COALESCE(left_at, ?), kicked_at = ?, hand_raised_at = NULL,
           on_stage_at = NULL
       WHERE space_id = ? AND user_id = ?`,
      [kickedAt, kickedAt, spaceId, userId],
    );
    this.emit(tx, conversationId);
  }

  /**
   * `space.stage` — the user brought up (an ISO time) or taken down (null), as
   * of `changedAt`, on every seat they hold. A change older than the one
   * already here (a join answer's list landed first) is not applied; `true`
   * when it was.
   */
  async setStage(
    conversationId: string,
    spaceId: string,
    userId: string,
    onStageAt: string | null,
    changedAt: string,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE space_participants SET on_stage_at = ?, stage_changed_at = ?
       WHERE space_id = ? AND user_id = ? AND left_at IS NULL
         AND (stage_changed_at IS NULL OR stage_changed_at <= ?)`,
      [onStageAt, changedAt, spaceId, userId, changedAt],
    );
    if (onStageAt !== null) {
      // Brought up, their raised hand has been answered: down, as the server
      // does in the same change — unless a newer hand change is already here.
      await tx.execute(
        `UPDATE space_participants SET hand_raised_at = NULL, hand_changed_at = ?
         WHERE space_id = ? AND user_id = ? AND left_at IS NULL
           AND (hand_changed_at IS NULL OR hand_changed_at <= ?)`,
        [changedAt, spaceId, userId, changedAt],
      );
    }
    this.emit(tx, conversationId);
    return res.rowsAffected > 0;
  }

  private readOne<T>(
    options: SpaceReadOptions,
    sql: string,
    args: readonly unknown[],
  ): Promise<T | null> {
    return options.fresh ? this.db.getFresh<T>(sql, args) : this.db.get<T>(sql, args);
  }

  private readAll<T>(
    options: SpaceReadOptions,
    sql: string,
    args: readonly unknown[],
  ): Promise<T[]> {
    return options.fresh ? this.db.getAllFresh<T>(sql, args) : this.db.getAll<T>(sql, args);
  }

  private emit(tx: Tx, conversationId: string): void {
    tx.emit(`spaces_changed:${conversationId}`, { conversationId });
    tx.emit("spaces_changed_global", { conversationId });
  }
}
