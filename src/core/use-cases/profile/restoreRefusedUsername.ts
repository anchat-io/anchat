/**
 * A rename the server refused gives the name back: a value this
 * device lays over the server's comes back with the refusal.
 *
 * `updateProfile` writes the new username to the local row before the server has said yes
 * (local-first), and queues `username.set` and, as its child, the publish that carries the name.
 * A final refusal (taken, reserved, a free account renaming) means the server never held the
 * name, and the optimistic one must not stay on the screen — the person would keep reading a
 * handle nobody else can resolve. The name the server DOES hold is:
 *
 *   1. the username inside the owner's own profile on the server, opened with the owner's own
 *      key (`readOwnUsername`) — the truth, also after another device of the account renamed;
 *   2. when no profile was ever published, or this phone cannot read it right now, the name the
 *      rename recorded when it was queued (`held_username`) — said in the log under its own
 *      name, never silently.
 *
 * Only the username returns, and only while the row still shows the refused name. THE OTHER
 * FIELDS OF THE SAME EDIT STILL REACH THE SERVER: the publish that hung off the rename
 * (its child, which would end PARENT_FAILED and leave a new bio or name local-only for good) is
 * replaced, in the restore's transaction, by a publish of its fields less the username, with no
 * parent — the refusal was the name's, not theirs.
 */
import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import {
  PROFILE_PUBLISH_OP,
  USERNAME_SET_OP,
  queueProfilePublish,
  readProfilePublishPayload,
} from "./publishProfile";
import type { ProfileField } from "./profileContent";

export type RestoreRefusedUsername =
  | {
      kind: "restored";
      username: string;
      from: "server-profile" | "queued-record";
      requeued: ProfileField[];
    }
  | { kind: "unchanged"; requeued: ProfileField[] }
  | { kind: "not-a-rename" };

export interface RestoreRefusedUsernameDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "findById" | "undeliveredChildrenOf" | "discardTree" | "enqueue">;
  /** `ProfileSync.readOwnUsername`. */
  readOwnUsername: () => Promise<string | null>;
  /** `profileRows.restoreOwnUsername`. */
  restoreOwnUsername: (
    tx: Parameters<Parameters<LocalDb["runInTransaction"]>[0]>[0],
    userId: string,
    refused: string,
    held: string,
  ) => Promise<boolean>;
}

export async function restoreRefusedUsername(
  outboxId: string,
  deps: RestoreRefusedUsernameDeps,
): Promise<RestoreRefusedUsername> {
  const row = await deps.outbox.findById(outboxId);
  if (!row || row.op !== USERNAME_SET_OP || !row.user_id) return { kind: "not-a-rename" };
  const payload = JSON.parse(row.payload) as { username?: unknown; held_username?: unknown };
  const refused = typeof payload.username === "string" ? payload.username : null;
  if (refused === null) throw new Error(`username.set row ${outboxId} carries no username`);
  const recorded = typeof payload.held_username === "string" ? payload.held_username : null;

  let held: string | null;
  let from: "server-profile" | "queued-record" = "server-profile";
  try {
    held = await deps.readOwnUsername();
  } catch (err) {
    logger.warn("profile.username_restore_from_record", {
      outboxId,
      why: err instanceof Error ? err.name : "unreadable",
    });
    held = null;
  }
  if (held === null) {
    held = recorded;
    from = "queued-record";
  }
  if (held === null) {
    // Neither the server's profile nor the record names a username to go back to: there is
    // nothing true to put on the row, and saying so beats inventing one.
    throw new Error(`username.set row ${outboxId} was refused and no username is held to restore`);
  }
  const userId = row.user_id;
  const { changed, requeued } = await deps.db.runInTransaction(async tx => {
    const restored = await deps.restoreOwnUsername(tx, userId, refused, held as string);
    // The rest of the edit goes on without the name: one publish of every other field its
    // waiting children named, and the children go (they would close PARENT_FAILED unsent).
    const rest = new Set<ProfileField>();
    // The children's own time: the latest of them, never the refusal's.
    let setAt = 0;
    for (const child of await deps.outbox.undeliveredChildrenOf(outboxId, PROFILE_PUBLISH_OP, tx)) {
      const p = readProfilePublishPayload(child.payload);
      for (const f of p.fields) {
        if (f !== "username") rest.add(f);
      }
      setAt = Math.max(setAt, p.set_at);
      await deps.outbox.discardTree(child.outbox_id, tx);
    }
    if (rest.size > 0) {
      await queueProfilePublish({ userId, fields: [...rest], setAt }, { outbox: deps.outbox }, tx);
    }
    return { changed: restored, requeued: [...rest] };
  });
  if (requeued.length > 0)
    logger.info("profile.rename_refused_rest_requeued", { outboxId, requeued });
  if (!changed) return { kind: "unchanged", requeued };
  logger.info("profile.username_restored", { outboxId, from });
  return { kind: "restored", username: held, from, requeued };
}
