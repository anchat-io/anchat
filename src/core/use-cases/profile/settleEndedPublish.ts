/**
 * A `profile.publish` that ended for good, settled IN THE TRANSACTION THAT CLOSES IT (the flusher's).
 *
 * Requests of this account wait behind its first publish (`ownPublishToFollow`): a join request,
 * a message request. When that publish ended and the rest of it was queued again only later (by
 * a screen's handler, after the commit), the flusher's next pass had already closed every waiting
 * request PARENT_FAILED — a request nobody received, withdrawn, while the name it waited for went
 * on to publish. So what goes on is decided here, with the close:
 *
 *   - REFUSED for some of its fields (a photo another owner holds, one too large): the fields it
 *     did not refuse are queued again — the same time, the same "only over nothing" — and every
 *     row still waiting on the refused one waits on the new one instead. Built over nothing (the
 *     account had published nothing: its sealed request expected version 0), a refused field
 *     goes back to no value on the row, or the next publish would send it and be refused again.
 *     A refusal of the whole request queues nothing: its waiting rows end with it.
 *   - ENDED BY A LOST ROOT (one was minted on the way out): the fields it named are queued again
 *     under the new root, and its waiting rows move to that row — never a blank profile: a row
 *     with no username queues nothing.
 *
 * What the refused fields go back to when a profile WAS published is the server's, read by the
 * refusal's handler (`restoreRefusedProfile`); nothing here asks the network.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { AVATAR_NONE, type ProfileContent } from "@/data/crypto/v2/profileWire";
import { contentFromColumns, type ProfileColumns, type ProfileField } from "./profileContent";
import {
  PROFILE_PUBLISH_OP,
  carriesTypedFields,
  queueProfilePublish,
  readProfilePublishPayload,
} from "./publishProfile";
import { ownProfileDigest } from "./ownProfileDigest";

export type PublishEnd = { kind: "refused"; reason: string | null } | { kind: "root-lost" };

export interface SettleEndedPublish {
  /** The row queued in its place, or null. */
  outboxId: string | null;
  requeued: ProfileField[];
  /** Rows that waited on the ended publish and wait on the new one now. */
  moved: number;
}

export interface SettleEndedPublishDeps {
  outbox: Pick<OutboxRepository, "enqueue" | "unsettledPayloads" | "reparentWaiting">;
  keys: Pick<ProfileKeyRepository, "getOwn">;
  /** `profileRows.restoreOwnProfileFields`. */
  restoreOwnFields: (
    tx: Tx,
    userId: string,
    fields: readonly ProfileField[],
    held: ProfileContent,
  ) => Promise<boolean>;
}

/** What an account that published nothing holds: no value in any field. */
export const NO_PROFILE: ProfileContent = {
  username: "",
  displayName: "",
  bio: "",
  avatar: { kind: AVATAR_NONE },
  ghostTrail: false,
  screenshotBlock: false,
};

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

const NONE: SettleEndedPublish = { outboxId: null, requeued: [], moved: 0 };

export async function settleEndedPublish(
  tx: Tx,
  row: { outbox_id: string; op: string; user_id?: string | null; payload: string },
  end: PublishEnd,
  deps: SettleEndedPublishDeps,
): Promise<SettleEndedPublish> {
  if (row.op !== PROFILE_PUBLISH_OP || !row.user_id) return NONE;
  const userId = row.user_id;
  // As the row stands in this transaction: the attempt that ended it stored its sealed request
  // (what it was built over) after the flusher read the row.
  // MUTATION: the flusher's copy read — a refused first publish is never known as one.
  const stored = await tx.get<{ payload: string }>(
    `SELECT payload FROM outbox WHERE outbox_id = ?`,
    [row.outbox_id],
  );
  const raw = stored?.payload ?? row.payload;
  const payload = readProfilePublishPayload(raw);
  if (payload.fields.length === 0) return NONE; // a rotation alone
  const local = await tx.get<ProfileColumns>(
    `SELECT username, display_name, bio, profile_picture_url, avatar_encryption_key,
            ghost_trail_enabled, screenshot_block_enabled
       FROM users WHERE user_id = ?`,
    [userId],
  );
  let fields: ProfileField[];
  if (end.kind === "refused") {
    const refused = refusedFieldsOf(end.reason, payload.fields);
    fields = payload.fields.filter(f => !refused.includes(f));
    if (fields.length === 0) return NONE;
    const sealed = (JSON.parse(raw) as { sealed?: { expected_version?: unknown } }).sealed;
    if (sealed?.expected_version === 0) {
      // Nothing published: the refused field is what the server holds of it — nothing.
      // MUTATION: left on the row — the requeue sends the refused photo again, for ever.
      const later = await laterCarried(tx, deps, userId, row.outbox_id);
      const back = refused.filter(f => !later.has(f));
      if (back.length > 0) await deps.restoreOwnFields(tx, userId, back, NO_PROFILE);
    }
  } else {
    fields = payload.fields;
    if (!(await deps.keys.getOwn(userId, tx))) return NONE;
    // MUTATION: the name not required — a recovered phone's empty row is signed as the profile.
    if (!publishable(local)) return NONE;
  }
  const after = await tx.get<ProfileColumns>(
    `SELECT username, display_name, bio, profile_picture_url, avatar_encryption_key,
            ghost_trail_enabled, screenshot_block_enabled
       FROM users WHERE user_id = ?`,
    [userId],
  );
  const { outbox_id } = await queueProfilePublish(
    {
      userId,
      fields,
      setAt: payload.set_at,
      ifUnpublished: payload.if_unpublished,
      localDigest: payload.if_unpublished && after ? ownProfileDigest(after) : undefined,
    },
    { outbox: deps.outbox },
    tx,
  );
  // MUTATION: not moved — the requests that waited on the ended row close PARENT_FAILED, unsent.
  const moved = await deps.outbox.reparentWaiting(row.outbox_id, outbox_id, tx);
  return { outboxId: outbox_id, requeued: fields, moved };
}

function publishable(local: ProfileColumns | null): boolean {
  if (!local || !local.username) return false;
  try {
    contentFromColumns(local);
    return true;
  } catch {
    return false;
  }
}

/**
 * The fields a publish queued after `refusedOutboxId` still carries, in the caller's transaction:
 * that row holds the newer value, and is judged on its own.
 */
export async function laterCarried(
  tx: Tx,
  deps: { outbox: Pick<OutboxRepository, "unsettledPayloads"> },
  userId: string,
  refusedOutboxId: string,
): Promise<Set<ProfileField>> {
  const later = new Set<ProfileField>();
  for (const r of await deps.outbox.unsettledPayloads(PROFILE_PUBLISH_OP, userId, tx)) {
    if (r.outbox_id === refusedOutboxId) continue;
    const queued = readProfilePublishPayload(r.payload);
    // A first publish queued for the person carries nothing they typed.
    if (!carriesTypedFields(queued)) continue;
    for (const f of queued.fields) later.add(f);
  }
  return later;
}
