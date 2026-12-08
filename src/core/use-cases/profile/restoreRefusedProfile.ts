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
 *     `avatar_not_owned` is the photo. Every other field of the row was queued again where the
 *     refusal was closed (`settleEndedPublish`), so the person's other edits reach the server and
 *     never sit local-only. A refusal of the request as a whole (a lapsed signer, a blob it will
 *     not take) refuses every field it named.
 *   - A field a LATER publish still carries is left to it: that row holds the newer value and
 *     is judged on its own.
 *   - A profile never published has nothing to go back to: the close took a refused photo off the
 *     row and queued the rest (`settleEndedPublish`), and the caller says the change was not saved
 *     (`nothing-published`), never invents a value.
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
import { PROFILE_PUBLISH_OP, readProfilePublishPayload } from "./publishProfile";
import { laterCarried, refusedFieldsOf } from "./settleEndedPublish";

export type RestoreRefusedProfile =
  | { kind: "restored"; fields: ProfileField[]; requeued: ProfileField[] }
  | { kind: "unchanged"; requeued: ProfileField[] }
  | { kind: "nothing-published"; requeued: ProfileField[] }
  | { kind: "not-a-publish" };

export interface RestoreRefusedProfileDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "findById" | "unsettledPayloads">;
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

export { refusedFieldsOf };

export async function restoreRefusedProfile(
  outboxId: string,
  reason: string | null | undefined,
  deps: RestoreRefusedProfileDeps,
): Promise<RestoreRefusedProfile> {
  const row = await deps.outbox.findById(outboxId);
  if (!row || row.op !== PROFILE_PUBLISH_OP || !row.user_id) return { kind: "not-a-publish" };
  const payload = readProfilePublishPayload(row.payload);
  const refusedFields = refusedFieldsOf(reason, payload.fields);
  // Queued again, and the rows waiting on it moved, where the refusal was closed
  // (`settleEndedPublish`, in the flusher's transaction): said here, never queued twice.
  const others = payload.fields.filter(f => !refusedFields.includes(f));
  if (payload.fields.length === 0) return { kind: "unchanged", requeued: [] }; // a rotation
  const held = await deps.readOwnContent();
  const userId = row.user_id;
  if (held === null) {
    // Nothing published: nothing to go back to (the close already took a refused photo off).
    logger.info("profile.publish_refused_nothing_published", { outboxId });
    return { kind: "nothing-published", requeued: others };
  }
  const restored = await deps.db.runInTransaction(async tx => {
    const later = await laterCarried(tx, deps, userId, outboxId);
    const fields = refusedFields.filter(f => !later.has(f));
    const changed = fields.length > 0 && (await deps.restoreOwnFields(tx, userId, fields, held));
    return changed ? fields : null;
  });
  if (!restored) return { kind: "unchanged", requeued: others };
  logger.info("profile.publish_refused_restored", { outboxId, fields: restored });
  return { kind: "restored", fields: restored, requeued: others };
}
