/**
 * A contact's presence, read through the door they handed us.
 *
 * Presence used to ride a gateway topic gated by the DM relation on the server
 * (`presenceaccess.go`), which is gone with the relation. Now a device asks
 * `door.presence` on a contact's open door: the open chat's peer every 20 s,
 * and at most 8 visible chat-list rows every 60 s. The server answers from the
 * owner's own row (`presence.set`), and only through a door the owner shows
 * presence through. Under Ghost Trail every door is hidden, whatever exception
 * a conversation holds: the server answers `hidden` while the owner's Ghost
 * Trail is on, whatever the door's flag, and the owner's devices flag every
 * door hidden too (`door.presence-flags`, the DoorKeeper). `hidden` is the same
 * answer as no presence at all. Nothing fans out on a status change; a poll
 * costs one small answer.
 *
 * What a reading becomes locally: the peer's `users.status` / `last_seen`, as
 * the header and the list already read them. `hidden` and "no door open" are
 * written as NULL — "nothing known" — never OFFLINE, which would be a fact this
 * device does not have. A failed poll writes nothing and is logged by name; the
 * next tick asks again.
 *
 * Stated: offline is seen within 20-60 s, not 1-2 s.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { isInterruption } from "@/infrastructure/sync/suspension";
import { askContactDoor, type ContactDoorReads } from "./contactDoorRead";
import type { HeldDoor } from "./doorKeeper";

/** C1's door socket pool, as this module calls it: one op on one door. */
export interface DoorCaller {
  call<Res>(door: HeldDoor, op: "door.presence", payload: Record<string, never>): Promise<Res>;
}

export interface PresenceTiming {
  /** 20 s. */
  openChatMs: number;
  /** 60 s. */
  listRowsMs: number;
}

export const PRESENCE_TIMING: PresenceTiming = { openChatMs: 20_000, listRowsMs: 60_000 };
/** At most 8 visible chat-list rows are polled. */
export const MAX_LIST_ROWS = 8;

export type PresenceReading =
  | { kind: "status"; status: "ONLINE" | "OFFLINE"; lastSeenIso: string | null }
  | { kind: "hidden" }
  /** No door of theirs is open to us: nothing to ask. */
  | { kind: "no-door" };

export class PresenceAnswerMalformedError extends Error {
  constructor() {
    super("presence-answer-malformed");
    this.name = "PresenceAnswerMalformedError";
  }
}

export function readPresenceAnswer(res: unknown): PresenceReading {
  const r = res as { status?: unknown; last_seen_min?: unknown } | null;
  if (r?.status === "hidden") return { kind: "hidden" };
  if (r?.status !== "ONLINE" && r?.status !== "OFFLINE") throw new PresenceAnswerMalformedError();
  const min = r.last_seen_min;
  if (
    min !== null &&
    min !== undefined &&
    !(typeof min === "number" && Number.isInteger(min) && min >= 0)
  ) {
    throw new PresenceAnswerMalformedError();
  }
  return {
    kind: "status",
    status: r.status,
    lastSeenIso: typeof min === "number" ? new Date(min * 60_000).toISOString() : null,
  };
}

export interface PresenceByDoorDeps {
  doors: ContactDoorReads;
  caller: DoorCaller;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  timing?: PresenceTiming;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export class PresenceByDoor {
  constructor(private readonly deps: PresenceByDoorDeps) {}

  private get timing(): PresenceTiming {
    return this.deps.timing ?? PRESENCE_TIMING;
  }

  /** Ask once and write what was learned. */
  async pollOnce(peerUserId: string): Promise<PresenceReading> {
    // Presence is read only on a contact door: an intro or QR door is a
    // stranger's way in, and asking presence through it is not ours to do. A
    // door that answers DOOR_CLOSED is marked closed and the next one asked.
    const asked = await askContactDoor(this.deps.doors, peerUserId, door =>
      this.deps.caller.call<unknown>(door, "door.presence", {}),
    );
    const reading: PresenceReading = asked ? readPresenceAnswer(asked.answer) : { kind: "no-door" };
    await this.deps.db.runInTransaction(async tx => {
      const status = reading.kind === "status" ? reading.status : null;
      const lastSeen = reading.kind === "status" ? reading.lastSeenIso : null;
      await tx.execute(`UPDATE users SET status = ?, last_seen = ? WHERE user_id = ?`, [
        status,
        lastSeen,
        peerUserId,
      ]);
      tx.emit("presence_changed:global", { userId: peerUserId });
    });
    return reading;
  }

  private watch(peers: readonly string[], everyMs: number): () => void {
    const setI = this.deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
    const clearI =
      this.deps.clearInterval ??
      ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
    let stopped = false;
    const tick = () => {
      for (const peer of peers) {
        if (stopped) return;
        this.pollOnce(peer).catch((err: unknown) => {
          // Cut off by the app's suspension: said at info, the next tick polls again.
          if (isInterruption(err)) {
            logger.info("presence.door_poll_failed", { interrupted: true });
            return;
          }
          logger.warn("presence.door_poll_failed", {
            error: err instanceof Error ? err.name : String(err),
          });
        });
      }
    };
    tick();
    const handle = setI(tick, everyMs);
    return () => {
      stopped = true;
      clearI(handle);
    };
  }

  /** The open chat's peer, now and every 20 s, until the returned stop. */
  watchOpenChat(peerUserId: string): () => void {
    return this.watch([peerUserId], this.timing.openChatMs);
  }

  /** The visible chat-list rows' peers (the first 8), now and every 60 s. */
  watchListRows(peerUserIds: readonly string[]): () => void {
    return this.watch(peerUserIds.slice(0, MAX_LIST_ROWS), this.timing.listRowsMs);
  }
}
