/**
 * SyncEngine apply handlers for Spaces.
 *
 * The server is the authority on a Space: whether it is live, who hosts it,
 * who holds a seat, whose hand is up. Every change reaches every member of the
 * group as a `space.*` event on their feed, carrying the full state a device
 * stores — these handlers write it to the local copy (SpaceRepository), which
 * is the only thing the LIVE badge, the people in a Space and its time left
 * are read from. The call history is local: a Space's row is
 * written by this device's own join (`@/core/use-cases/spaces`), never by an
 * event; `space.ended` only closes the row of a Space this device sat in.
 *
 * Some events also concern a Space this device may be sitting in — it ended,
 * this user was removed from it, muted in it, taken off its stage, or had their
 * camera turned off or allowed. The handler records that as intent
 * (`noteSpaceIntent`); the call on this device reacts after the batch, outside
 * the transaction.
 */

import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import type { SyncEvent } from "@/infrastructure/sync/SyncEngine";
import type { SpaceRepository, SpaceRow } from "@/data/repositories/SpaceRepository";
import type { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import { logger } from "@/infrastructure/logger";

/** What a `space.*` event asks of the call on this device, if it is in that Space. */
export type SpaceIntent =
  | { kind: "ended"; spaceId: string; reason: string | null }
  | { kind: "removed"; spaceId: string; byUserId: string }
  | { kind: "muted"; spaceId: string; byUserId: string }
  | { kind: "unmuted"; spaceId: string; byUserId: string }
  | { kind: "camera_off"; spaceId: string; byUserId: string }
  | { kind: "camera_freed"; spaceId: string; byUserId: string }
  | { kind: "unstaged"; spaceId: string; byUserId: string };

export interface SpaceApplyDeps {
  spaceRepo: SpaceRepository;
  callHistoryRepo: Pick<CallHistoryRepository, "closeActiveLocal">;
  selfUserId: () => string | null;
  /** Intent only: acted on after the batch, never inside the transaction. */
  noteSpaceIntent: (intent: SpaceIntent) => void;
}

/**
 * The server writes every `space.*` event on each member's own feed, and only
 * there. One that arrives anywhere else did not come from it — a topic a peer
 * can publish to is the way that has been tried — and is not applied. (The
 * SyncEngine applies no persistent event from the socket at all; this holds
 * the line for the log too.)
 */
function fromOwnFeed(deps: SpaceApplyDeps, event: Pick<SyncEvent, "topic" | "type">): boolean {
  const self = deps.selfUserId();
  if (self && event?.topic === `user/${self}/feed`) return true;
  // Said, not silent: a Space event on the wrong topic is either a forgery or
  // a wiring mistake, and either way a LIVE badge that never appears.
  logger.warn("space.event_wrong_topic", {
    topic: event?.topic ?? null,
    type: event?.type ?? null,
  });
  return false;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The Space's own state, as `space.started` / `space.ended` carry it. */
function spaceRowOf(data: Record<string, unknown>): SpaceRow | null {
  const spaceId = str(data.space_id);
  const conversationId = str(data.conversation_id);
  const host = str(data.host_user_id);
  const tier = str(data.host_tier);
  const startedAt = str(data.started_at);
  if (!spaceId || !conversationId || !host || !tier || !startedAt) return null;
  return {
    space_id: spaceId,
    conversation_id: conversationId,
    host_user_id: host,
    host_tier: tier,
    max_participants: typeof data.max_participants === "number" ? data.max_participants : null,
    started_at: startedAt,
    ends_at: str(data.ends_at),
    ended_at: str(data.ended_at),
    // `space.started` carries no end reason: absent is "not ended", stored null.
    end_reason: str(data.end_reason),
  };
}

export const applySpaceStarted =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const row = spaceRowOf(data);
    if (!row) return;
    // Vanish tombstone: never re-learn a Space hosted by a purged user.
    if (await isUserPurged(tx, row.host_user_id)) return;
    await deps.spaceRepo.upsertSpace(row, tx);
  };

export const applySpaceEnded =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const row = spaceRowOf(data);
    if (!row || !row.ended_at) return;
    await deps.spaceRepo.markEnded(row, tx);
    // Closes only a row this device's own join wrote and its leave did not close.
    await deps.callHistoryRepo.closeActiveLocal(row.space_id, row.ended_at, "COMPLETED", tx);
    deps.noteSpaceIntent({ kind: "ended", spaceId: row.space_id, reason: row.end_reason });
  };

export const applySpaceParticipantJoined =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const userId = str(data.user_id);
    const seatKey = str(data.seat_key);
    const joinedAt = str(data.joined_at);
    if (!spaceId || !conversationId || !userId || !seatKey || !joinedAt) return;
    await deps.spaceRepo.upsertSeat(
      conversationId,
      {
        space_id: spaceId,
        seat_key: seatKey,
        user_id: userId,
        joined_at: joinedAt,
        // The person's stage, which the seat takes (null = off it).
        on_stage_at: str(data.on_stage_at),
        stage_changed_at: str(data.stage_changed_at),
      },
      tx,
    );
  };

export const applySpaceParticipantLeft =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const userId = str(data.user_id);
    const seatKey = str(data.seat_key);
    const leftAt = str(data.left_at);
    if (!spaceId || !conversationId || !userId || !seatKey || !leftAt) return;
    await deps.spaceRepo.markLeft(conversationId, spaceId, userId, seatKey, leftAt, tx);
  };

export const applySpaceHand =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const userId = str(data.user_id);
    const seatKey = str(data.seat_key);
    const changedAt = str(data.hand_changed_at);
    if (!spaceId || !conversationId || !userId || !seatKey || !changedAt) return;
    // hand_raised_at null = lowered; the event always carries the key.
    await deps.spaceRepo.setHand(
      conversationId,
      spaceId,
      userId,
      seatKey,
      str(data.hand_raised_at),
      changedAt,
      tx,
    );
  };

export const applySpaceMuted =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const target = str(data.target_user_id);
    const by = str(data.by_user_id);
    const changedAt = str(data.changed_at);
    if (!spaceId || !conversationId || !target || !by || !changedAt) return;
    if (typeof data.muted !== "boolean") return;
    const applied = await deps.spaceRepo.setMute(
      conversationId,
      spaceId,
      { user_id: target, muted: data.muted ? 1 : 0, changed_at: changedAt, by_user_id: by },
      tx,
    );
    // Only a decision that landed: one heard again, or older than what is
    // here, must not close (or announce) the microphone again.
    if (applied && target === deps.selfUserId()) {
      deps.noteSpaceIntent({ kind: data.muted ? "muted" : "unmuted", spaceId, byUserId: by });
    }
  };

/**
 * `space.video_muted`: a moderator turned this person's camera off,
 * or lifted that. Its own event, its own table: the microphone's decision is
 * `space.muted`, and neither stands in for the other.
 */
export const applySpaceVideoMuted =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const target = str(data.target_user_id);
    const by = str(data.by_user_id);
    const changedAt = str(data.changed_at);
    if (!spaceId || !conversationId || !target || !by || !changedAt) return;
    if (typeof data.muted !== "boolean") return;
    const applied = await deps.spaceRepo.setVideoMute(
      conversationId,
      spaceId,
      { user_id: target, muted: data.muted ? 1 : 0, changed_at: changedAt, by_user_id: by },
      tx,
    );
    // Only a decision that landed: one heard again, or older than what is
    // here, must not close (or announce) the camera again.
    if (applied && target === deps.selfUserId()) {
      deps.noteSpaceIntent({
        kind: data.muted ? "camera_off" : "camera_freed",
        spaceId,
        byUserId: by,
      });
    }
  };

export const applySpaceStage =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const userId = str(data.user_id);
    const changedAt = str(data.stage_changed_at);
    const by = str(data.by_user_id);
    if (!spaceId || !conversationId || !userId || !changedAt || !by) return;
    // on_stage_at null = taken down; the event always carries the key.
    const onStageAt = str(data.on_stage_at);
    const changed = await deps.spaceRepo.setStage(
      conversationId,
      spaceId,
      userId,
      onStageAt,
      changedAt,
      tx,
    );
    // Only a change that landed: a stale "down" replayed after a newer "up"
    // must not close the microphone of someone who is on the stage.
    if (changed && onStageAt === null && userId === deps.selfUserId()) {
      deps.noteSpaceIntent({ kind: "unstaged", spaceId, byUserId: by });
    }
  };

export const applySpaceKicked =
  (deps: SpaceApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!fromOwnFeed(deps, event)) return;
    const spaceId = str(data.space_id);
    const conversationId = str(data.conversation_id);
    const target = str(data.target_user_id);
    const by = str(data.by_user_id);
    const kickedAt = str(data.kicked_at);
    if (!spaceId || !conversationId || !target || !by || !kickedAt) return;
    await deps.spaceRepo.markKicked(conversationId, spaceId, target, kickedAt, tx);
    if (target === deps.selfUserId()) {
      deps.noteSpaceIntent({ kind: "removed", spaceId, byUserId: by });
    }
  };

/** Register every Space apply handler on a SyncEngine. */
export function registerSpaceApplyHandlers(engine: SyncEngine, deps: SpaceApplyDeps): void {
  engine.registerHandler("space.started", applySpaceStarted(deps));
  engine.registerHandler("space.ended", applySpaceEnded(deps));
  engine.registerHandler("space.participant_joined", applySpaceParticipantJoined(deps));
  engine.registerHandler("space.participant_left", applySpaceParticipantLeft(deps));
  engine.registerHandler("space.hand", applySpaceHand(deps));
  engine.registerHandler("space.muted", applySpaceMuted(deps));
  engine.registerHandler("space.video_muted", applySpaceVideoMuted(deps));
  engine.registerHandler("space.kicked", applySpaceKicked(deps));
  engine.registerHandler("space.stage", applySpaceStage(deps));
}
