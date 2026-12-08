/**
 * Space use cases.
 *
 * A Space is server-authoritative: the space-* functions decide whether it may
 * start, whether there is a seat, who may moderate. These are interactive
 * calls — the answer decides what the screen shows (TIER_GATE, SPACE_LIVE,
 * SPACE_FULL, KICKED, SPACE_ENDED) — so they are direct RPCs, as `call.start`
 * and `call.answer` are, not outbox writes: a Space joined minutes later
 * because a queued write finally flushed would be the wrong outcome.
 *
 * What an answer carries is written to the local copy at once, so the screen
 * that asked reads it from the local DB like everything else. The same state
 * also reaches every member, this device included, as `space.*` events; the
 * repository's writes are idempotent, so whichever lands second changes
 * nothing.
 */

import type { Tx } from "@/infrastructure/db";
import { RpcError, spentNothing, type RpcClient } from "@/infrastructure/sync/types";
import type { SpaceRepository, SpaceRow } from "@/data/repositories/SpaceRepository";
import type { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { logger } from "@/infrastructure/logger";

export interface SpaceDeps {
  rpc: Pick<RpcClient, "invoke">;
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  spaceRepo: SpaceRepository;
  callHistoryRepo: CallHistoryRepository;
}

/** The deps out of the composition root's infra. */
export function spaceDepsOf(infra: {
  rpc: SpaceDeps["rpc"];
  db: SpaceDeps["db"];
  spaceRepo: SpaceRepository;
  callHistoryRepo: CallHistoryRepository;
}): SpaceDeps {
  return {
    rpc: infra.rpc,
    db: infra.db,
    spaceRepo: infra.spaceRepo,
    callHistoryRepo: infra.callHistoryRepo,
  };
}

const INTERACTIVE_TIMEOUT_MS = 15_000;

/** A Space row as the server sends it (`SpaceRow` in oramahost/spaces.go). */
interface WireSpace {
  space_id: string;
  conversation_id: string;
  host_user_id: string;
  host_tier: string;
  max_participants: number | null;
  started_at: string;
  ends_at: string | null;
  ended_at: string | null;
  end_reason?: string | null;
}

interface WireSeat {
  seat_key: string;
  user_id: string;
  joined_at: string;
  hand_raised_at: string | null;
  hand_changed_at: string | null;
  on_stage_at: string | null;
  stage_changed_at: string | null;
}

/**
 * A moderator's decision on a microphone (space_mutes) or a camera
 * (space_video_mutes), as the server sends it: the same shape, two
 * lists.
 */
interface WireMute {
  user_id: string;
  muted: number;
  changed_at: string;
  by_user_id: string;
}

function toRow(w: WireSpace): SpaceRow {
  return {
    space_id: w.space_id,
    conversation_id: w.conversation_id,
    host_user_id: w.host_user_id,
    host_tier: w.host_tier,
    max_participants: w.max_participants ?? null,
    started_at: w.started_at,
    ends_at: w.ends_at ?? null,
    ended_at: w.ended_at ?? null,
    end_reason: w.end_reason ?? null,
  };
}

/**
 * The Space as this device holds it, and this device's own history row of it
 * (the call history is local to the device the call was on). The row
 * is written here, by the device that hosts or joins, from the moment it sat
 * down; the call's end on this device (CallHistoryService.saveCallToHistory: a
 * leave, a removal, a teardown) or the Space's end (`space.ended`) closes it.
 * A member who never joined has no row. A Space joined again keeps its first row.
 */
async function storeSpace(row: SpaceRow, tx: Tx, deps: SpaceDeps): Promise<void> {
  await deps.spaceRepo.upsertSpace(row, tx);
  await deps.callHistoryRepo.insertLocal(
    {
      call_id: row.space_id,
      conversation_id: row.conversation_id,
      call_type: "SPACE",
      initiator_user_id: row.host_user_id,
      participants: JSON.stringify([row.host_user_id]),
      started_at: new Date().toISOString(),
      ended_at: null,
      duration_seconds: null,
      status: "ACTIVE",
    },
    // Unseen by design, not by a default: a Space is never MISSED, so the
    // missed-call badge never counts its row whatever its seen_at.
    null,
    tx,
  );
}

/**
 * `space.start` failed and the Space may exist all the same: the
 * request was sent and its answer never came back (a TIMEOUT, or the socket
 * closing under it). Nothing in the failure says whether the server made the
 * Space, so whoever abandons the start owes it an `endAbandonedSpace`. Carries
 * the failure's own code, message and details, so it is read like the failure.
 */
export class SpaceStartUnsettledError extends RpcError {
  constructor(readonly last: RpcError) {
    super({
      code: last.code,
      message: last.message,
      retryable: last.retryable,
      details: last.details,
    });
    this.name = "SpaceStartUnsettledError";
  }
}

/**
 * The request reached the wire and no answer came: TIMEOUT (or INTERRUPTED, its deadline
 * passed while the app was suspended), or the socket closed under it.
 */
function sentAnswerUnknown(err: unknown): boolean {
  return (
    err instanceof RpcError &&
    !spentNothing(err, 0) &&
    (err.code === "TIMEOUT" || err.code === "INTERRUPTED" || err.code === "NOT_CONNECTED")
  );
}

/**
 * Start a Space in a group. `spaceId` is a fresh UUID the caller chose — it is
 * also the SFU room — and a retry with the same id answers the same Space.
 * Throws RpcError: TIER_GATE, AUTH_FORBIDDEN, SPACE_LIVE (details.space_id
 * names the live one, details.host_user_id its host), or a transport code.
 *
 * A request lost with its socket (`NOT_CONNECTED`, whether it never
 * left the device or its answer was lost) is asked again ONCE under the same
 * idempotency key, before the caller shows an error: the server answers the
 * Space the first one made, or makes it. The transport holds a request that is
 * made while the socket is down until it opens (WsRpcClient's queue), so the
 * second ask goes out when the socket is back. Anything else — a refusal, a
 * timeout, a second loss — is the caller's to show.
 *
 * A failure that leaves the outcome open — the last request that reached the
 * wire got no answer, or the last one never left but an earlier one did — is
 * thrown as `SpaceStartUnsettledError`: the first ask of a lost pair landed on
 * the server while the second never got out, and the Space
 * stood with nobody to host it. A failure the server answered, or one where
 * nothing was ever sent, is thrown as it is: no Space was made.
 */
export async function startSpace(
  input: { spaceId: string; conversationId: string },
  deps: SpaceDeps,
): Promise<SpaceRow> {
  // True while the latest word on the wire is "sent, no answer". An answer from
  // the server settles it either way; a request that never left changes nothing.
  let mayHaveLanded = false;
  const ask = async () => {
    try {
      return await deps.rpc.invoke<Record<string, unknown>, { space: WireSpace }>(
        "space.start",
        { space_id: input.spaceId, conversation_id: input.conversationId },
        { idempotencyKey: `${input.spaceId}:start`, timeoutMs: INTERACTIVE_TIMEOUT_MS },
      );
    } catch (err) {
      if (sentAnswerUnknown(err)) mayHaveLanded = true;
      else if (err instanceof RpcError && !spentNothing(err, 0)) mayHaveLanded = false;
      throw err;
    }
  };
  let out: { space: WireSpace };
  try {
    try {
      out = await ask();
    } catch (err) {
      // `retryable` is false for a client that was stopped: nothing to wait for.
      if (!(err instanceof RpcError) || err.code !== "NOT_CONNECTED" || !err.retryable) throw err;
      logger.warn("space.start_lost_asked_again", {
        spaceId: input.spaceId,
        answerLost: err.details?.answerLost === true,
      });
      out = await ask();
    }
  } catch (err) {
    if (mayHaveLanded && err instanceof RpcError) throw new SpaceStartUnsettledError(err);
    throw err;
  }
  const row = toRow(out.space);
  await deps.db.runInTransaction(tx => storeSpace(row, tx, deps));
  return row;
}

/**
 * The id of the live Space `space.start` refused for, when THIS account hosts
 * it; null for any other failure, or a live Space hosted by
 * someone else. The host who starts again while their own Space is live — the
 * first start landed and its answer was lost, or it is up on their other
 * device — joins it instead of being told the group already has one. A
 * refusal that says the host is this account and not which Space is a server
 * that broke its contract: thrown, not read as "someone else's".
 */
export function ownLiveSpaceOf(err: unknown, userId: string): string | null {
  if (!(err instanceof RpcError) || err.code !== "SPACE_LIVE") return null;
  const details = err.details;
  if (!details || details.host_user_id !== userId) return null;
  const spaceId = details.space_id;
  if (typeof spaceId !== "string" || spaceId === "") {
    throw new Error("space.start refused for this account's own live Space without naming it");
  }
  return spaceId;
}

/**
 * End a Space a start may have made and nobody will host: the
 * start was abandoned — the call ended — while it was in flight, or after it
 * answered and before the host was seated. `false` when the server has no such
 * Space (the start never landed): nothing to end, said by the caller. Any
 * other failure is thrown; space-reap ends a Space that stays empty.
 */
export async function endAbandonedSpace(
  input: { spaceId: string },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<boolean> {
  try {
    await endSpace(input, deps);
    return true;
  } catch (err) {
    if (err instanceof RpcError && err.code === "NOT_FOUND") return false;
    throw err;
  }
}

interface JoinedSpace {
  space: SpaceRow;
  /** This device's seat, as every member sees it. */
  seatKey: string;
}

/**
 * Take a seat for this device. Throws RpcError: SPACE_FULL, KICKED,
 * SPACE_ENDED, TOO_MANY_DEVICES, RATE_LIMITED (rejoined within 2 s of
 * leaving), AUTH_FORBIDDEN, a DEVICE_* code, or a transport code.
 */
export async function joinSpace(
  input: { spaceId: string; deviceId: string },
  deps: SpaceDeps,
): Promise<JoinedSpace> {
  const out = await deps.rpc.invoke<
    Record<string, unknown>,
    {
      space: WireSpace;
      seat_key: string;
      seats: WireSeat[] | null;
      seats_ok: boolean;
      read_at: string;
      mutes: WireMute[] | null;
      mutes_ok: boolean;
      video_mutes: WireMute[] | null;
      video_mutes_ok: boolean;
    }
  >(
    "space.join",
    { space_id: input.spaceId, device_id: input.deviceId },
    { timeoutMs: INTERACTIVE_TIMEOUT_MS },
  );
  const row = toRow(out.space);
  await deps.db.runInTransaction(async tx => {
    await storeSpace(row, tx, deps);
    if (out.seats_ok && out.seats) {
      await deps.spaceRepo.replaceHeldSeats(
        row.conversation_id,
        row.space_id,
        out.seats,
        out.read_at,
        tx,
      );
    } else {
      // The seat is ours; the list of who else is there failed to read on the
      // server. Nothing is written in its place — the `space.*` events fill it.
      logger.warn("space.join_seats_unread", { spaceId: row.space_id });
    }
    if (out.mutes_ok && out.mutes) {
      // Every moderator's decision on record: a person muted before this
      // device joined shows muted. Newer decisions already here stay.
      for (const m of out.mutes) {
        await deps.spaceRepo.setMute(
          row.conversation_id,
          row.space_id,
          {
            user_id: m.user_id,
            muted: m.muted === 1 ? 1 : 0,
            changed_at: m.changed_at,
            by_user_id: m.by_user_id,
          },
          tx,
        );
      }
    } else {
      logger.warn("space.join_mutes_unread", { spaceId: row.space_id });
    }
    if (out.video_mutes_ok && out.video_mutes) {
      // Every camera decision on record, apart from the microphone's: a person
      // whose camera was turned off before this device joined is drawn locked
      // from the first frame. Newer decisions already here stay.
      for (const m of out.video_mutes) {
        await deps.spaceRepo.setVideoMute(
          row.conversation_id,
          row.space_id,
          {
            user_id: m.user_id,
            muted: m.muted === 1 ? 1 : 0,
            changed_at: m.changed_at,
            by_user_id: m.by_user_id,
          },
          tx,
        );
      }
    } else {
      logger.warn("space.join_video_mutes_unread", { spaceId: row.space_id });
    }
  });
  return { space: row, seatKey: out.seat_key };
}

/**
 * This device is still in the room — every 30 s while it is. `false` when the
 * seat is gone (freed for silence, removed, out of the group, or the Space
 * ended): the device leaves the room.
 */
export async function heartbeatSpace(
  input: { spaceId: string; deviceId: string },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<boolean> {
  const out = await deps.rpc.invoke<Record<string, unknown>, { seated: boolean }>(
    "space.heartbeat",
    { space_id: input.spaceId, device_id: input.deviceId },
    { timeoutMs: 10_000 },
  );
  return out.seated === true;
}

/** Free this device's seat. The Space goes on. */
export async function leaveSpace(
  input: { spaceId: string; deviceId: string },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.leave",
    { space_id: input.spaceId, device_id: input.deviceId },
    { timeoutMs: 10_000 },
  );
}

/** End the Space for everyone (its host, or an OWNER/ADMIN of the group). */
export async function endSpace(input: { spaceId: string }, deps: Pick<SpaceDeps, "rpc">) {
  await deps.rpc.invoke(
    "space.end",
    { space_id: input.spaceId },
    { idempotencyKey: `${input.spaceId}:end`, timeoutMs: 10_000 },
  );
}

/** Raise or lower this device's hand. Throws RATE_LIMITED faster than every 2 s. */
export async function setHand(
  input: { spaceId: string; deviceId: string; raised: boolean },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.hand",
    { space_id: input.spaceId, device_id: input.deviceId, raised: input.raised },
    { timeoutMs: 10_000 },
  );
}

/**
 * Mute a participant, or lift the mute (moderators; only the host for the
 * host). It holds at the SFU until a moderator lifts it, and lifting it gives
 * back only what the Space allows — a listener stays unheard. Throws
 * RATE_LIMITED within a second of that person's last change.
 */
export async function muteInSpace(
  input: { spaceId: string; targetUserId: string; muted: boolean },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.mute",
    {
      space_id: input.spaceId,
      target_user_id: input.targetUserId,
      kind: "mic",
      muted: input.muted,
    },
    { timeoutMs: 10_000 },
  );
}

/**
 * Turn a participant's camera off, or lift that decision (moderators;
 * never the host's camera, which is the host's own). Like a mute it holds at the
 * SFU until a moderator lifts it — leaving and joining again does not lift it
 * — and lifting it gives back only what the Space allows: the camera is then
 * the person's to turn on, and a listener's stays unseen. Throws RATE_LIMITED
 * within a second of that person's last camera change.
 */
export async function muteCameraInSpace(
  input: { spaceId: string; targetUserId: string; muted: boolean },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.mute",
    {
      space_id: input.spaceId,
      target_user_id: input.targetUserId,
      kind: "camera",
      muted: input.muted,
    },
    { timeoutMs: 10_000 },
  );
}

/**
 * Bring a participant up to the stage, or take them down (moderators). Throws
 * STAGE_FULL when 3 people besides the host are already on it, RATE_LIMITED
 * within a second of that person's last change.
 */
export async function setStage(
  input: { spaceId: string; targetUserId: string; onStage: boolean },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.stage",
    { space_id: input.spaceId, target_user_id: input.targetUserId, on_stage: input.onStage },
    { timeoutMs: 10_000 },
  );
}

/** Remove a participant for the rest of the Space (moderators). */
export async function removeFromSpace(
  input: { spaceId: string; targetUserId: string },
  deps: Pick<SpaceDeps, "rpc">,
): Promise<void> {
  await deps.rpc.invoke(
    "space.kick",
    { space_id: input.spaceId, target_user_id: input.targetUserId },
    { idempotencyKey: `${input.spaceId}:kick:${input.targetUserId}`, timeoutMs: 10_000 },
  );
}
