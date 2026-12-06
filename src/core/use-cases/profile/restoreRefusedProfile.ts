/**
 * A publish the server refused for good gives the profile back (the rule: "A value this device lays over the server's comes back with the
 * refusal").
 *
 * An edit writes the local row first and queues `profile.publish` naming the fields it changed.
 * A final refusal — an avatar another owner holds (`avatar_not_owned`), a profile row the server
 * will not take (`taken`), a signer the roster no longer lets speak (`signer_expired`) — means
 * the server never held those values, and they must not stay on the screen as if it did: the
 * person would read a name or a photo nobody else sees, for good. Each named field goes back to
 * what the owner's own profile on the server holds, opened with the owner's own key.
 *
 *   - ONLY THE REFUSED FIELDS go back: the server names what it refused —
 *     `avatar_not_owned` is the photo — and every other field of the row is queued again, in the
 *     restore's transaction, so the person's other edits reach the server and never sit
 *     local-only. A refusal of the request as a whole (a lapsed signer, a blob it will not take)
 *     refuses every field it named.
 *   - A field a LATER publish still carries is left to it: that row holds the newer value and
 *     is judged on its own.
 *   - A profile never published leaves nothing to go back to: the row stays, and the caller
 *     says the change was not saved (`nothing-published`), never invents a value.
 *
 * Not for a rename (`username.set` is its own row, `restoreRefusedUsername`), nor for the
 * child publish of a refused rename (PARENT_FAILED) or a lost root (PROFILE_OWNER_KEY_LOST),
 * which are decided where they happen.
 */
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ProfileContent } from "@/data/crypto/v2/profileWire";
import { logger } from "@/infrastructure/logger";
import type { ProfileField } from "./profileContent";
import {
  PROFILE_PUBLISH_OP,
  queueProfilePublish,
  readProfilePublishPayload,
} from "./publishProfile";

export type RestoreRefusedProfile =
  | { kind: "restored"; fields: ProfileField[]; requeued: ProfileField[] }
  | { kind: "unchanged"; requeued: ProfileField[] }
  | { kind: "nothing-published" }
  | { kind: "not-a-publish" };

export interface RestoreRefusedProfileDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "findById" | "unsettledPayloads" | "enqueue">;
  /** `ProfileSync.readOwnContent`. */
  readOwnContent: () => Promise<ProfileContent | null>;
  /** `profileRows.restoreOwnProfileFields`. */
  restoreOwnFields: (
    tx: Tx,
    userId: string,
    fields: readonly ProfileField[],
    held: ProfileContent,
  ) => Promise<boolean>;
}

/** The fields a refusal is about, by the server's named reason: the rest of the row is not refused. */
export function refusedFieldsOf(
  reason: string | null | undefined,
  fields: readonly ProfileField[],
): ProfileField[] {
  // The photo's file is another owner's, or larger than an avatar may be: the photo.
  if (reason === "avatar_not_owned" || reason === "stored_too_large") {
    return fields.filter(f => f === "avatar");
  }
  return [...fields];
}

export async function restoreRefusedProfile(
  outboxId: string,
  reason: string | null | undefined,
  deps: RestoreRefusedProfileDeps,
): Promise<RestoreRefusedProfile> {
  const row = await deps.outbox.findById(outboxId);
  if (!row || row.op !== PROFILE_PUBLISH_OP || !row.user_id) return { kind: "not-a-publish" };
  const payload = readProfilePublishPayload(row.payload);
  const refusedFields = refusedFieldsOf(reason, payload.fields);
  const others = payload.fields.filter(f => !refusedFields.includes(f));
  if (payload.fields.length === 0) return { kind: "unchanged", requeued: [] }; // a rotation
  const held = await deps.readOwnContent();
  if (held === null) {
    logger.info("profile.publish_refused_nothing_published", { outboxId });
    return { kind: "nothing-published" };
  }
  const userId = row.user_id;
  const restored = await deps.db.runInTransaction(async tx => {
    // Read in the restore's own transaction: a publish queued meanwhile carries a newer value.
    const later = new Set<ProfileField>();
    for (const r of await deps.outbox.unsettledPayloads(PROFILE_PUBLISH_OP, userId, tx)) {
      if (r.outbox_id === outboxId) continue;
      for (const f of readProfilePublishPayload(r.payload).fields) later.add(f);
    }
    const fields = refusedFields.filter(f => !later.has(f));
    const changed = fields.length > 0 && (await deps.restoreOwnFields(tx, userId, fields, held));
    // What the server did not refuse is sent again, without what it did.
    if (others.length > 0) {
      await queueProfilePublish(
        { userId, fields: others, setAt: payload.set_at },
        { outbox: deps.outbox },
        tx,
      );
    }
    return changed ? fields : null;
  });
  if (others.length > 0) logger.info("profile.publish_refused_rest_requeued", { outboxId, others });
  if (!restored) return { kind: "unchanged", requeued: others };
  logger.info("profile.publish_refused_restored", { outboxId, fields: restored });
  return { kind: "restored", fields: restored, requeued: others };
}
