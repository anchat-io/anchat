/**
 * Queue a publish of the OWN profile.
 *
 * LOCAL-FIRST. An edit has already written the local `users` row, in the
 * caller's transaction; this adds ONE outbox row `profile.publish` to that same
 * transaction and returns. The row carries the NAMES of the fields that changed
 * — never a ciphertext, never a value: the flusher does a read-modify-write when
 * it sends (`ProfilePublisher`), reading what the server holds, replacing the
 * named fields with the local row's values AT THAT MOMENT, and signing. So a
 * retry rebuilds from the latest state, two of the owner's devices editing
 * different fields converge, and a flag is read from the local row when the row
 * flushes — the retry of either half of a flag toggle lands on the same value.
 *
 * The key (`profile_own`) is minted once, at signup (`mintOwnProfileRoot`).
 */
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { generateProfileRootKey, PROFILE_EPOCH_FIRST } from "@/data/crypto/v2/profileKeys";
import type { Tx } from "@/infrastructure/db";
import { generateUUID } from "@/shared/uuid";
import { PROFILE_FIELDS, isProfileField, type ProfileField } from "./profileContent";

export const PROFILE_PUBLISH_OP = "profile.publish";
/** The rename: the server tags the name; the profile then carries it as the readable handle. */
export const USERNAME_SET_OP = "username.set";

/** The outbox row's payload before the flusher seals it. */
export interface ProfilePublishPayload {
  user_id: string;
  /** The fields to take from the local row when the row is sent. */
  fields: ProfileField[];
  /**
   * Start a new key epoch with this publish (a block or a device
   * revocation). A new epoch is also started when the account's own key is
   * marked dirty (a holder left, lazily).
   */
  rotate: boolean;
  /**
   * The epoch a rotation request means to LEAVE ("rotate away from e"), null for a publish
   * that asks for none. Every device of the account that sees a device leave queues one; the first to land moves the epoch, and a row whose epoch the server has
   * already left is moot (`rotation-superseded`) — one advance, not one per device.
   */
  rotate_from: number | null;
  /**
   * When the person set the named fields (ms). The publish keeps a field only while
   * no other device of the account set it later (the profile's `setAt`, format 2); 0 for a row
   * queued before this existed, which any timed edit outranks.
   */
  set_at: number;
  /**
   * The account's FIRST publish, queued for the person rather than by them (`reconcileOwnProfile`):
   * it publishes the local row only while the server holds no profile of the account, and owes
   * nothing once one is there — a sibling's, or a publish that landed meanwhile — which it never
   * writes over. Its fields carry no value the person typed.
   */
  if_unpublished: boolean;
}

export function readProfilePublishPayload(raw: string): ProfilePublishPayload {
  const p = JSON.parse(raw) as Record<string, unknown>;
  const fields = p.fields;
  if (
    typeof p.user_id !== "string" ||
    p.user_id === "" ||
    !Array.isArray(fields) ||
    !fields.every(isProfileField) ||
    typeof p.rotate !== "boolean"
  ) {
    throw new Error("profile.publish payload is not {user_id, fields, rotate}");
  }
  // A rotation names the epoch it leaves; a row of the shape before that is refused by name.
  const rotateFrom = p.rotate_from;
  if (
    p.rotate ? !Number.isSafeInteger(rotateFrom) || (rotateFrom as number) < 1 : rotateFrom != null
  ) {
    throw new Error("profile.publish payload: a rotation names the epoch it leaves (rotate_from)");
  }
  return {
    user_id: p.user_id,
    fields: fields as ProfileField[],
    rotate: p.rotate,
    rotate_from: p.rotate ? (rotateFrom as number) : null,
    set_at: Number.isSafeInteger(p.set_at) && (p.set_at as number) > 0 ? (p.set_at as number) : 0,
    if_unpublished: p.if_unpublished === true,
  };
}

/**
 * Whether a queued publish carries values the person typed: every one but the first publish
 * queued for them (`if_unpublished`), which takes the row as it stands and holds nothing back.
 */
export function carriesTypedFields(p: ProfilePublishPayload): boolean {
  return !p.if_unpublished;
}

export interface QueueProfilePublishDeps {
  outbox: Pick<OutboxRepository, "enqueue">;
  /** The clock the named fields are stamped with (the callers' own); Date.now when not given. */
  now?: () => Date | number;
}

function stampOf(now: (() => Date | number) | undefined): number {
  const t = now ? now() : Date.now();
  return t instanceof Date ? t.getTime() : t;
}

export async function queueProfilePublish(
  input: {
    userId: string;
    fields: readonly ProfileField[];
    /** A rotation: the epoch it means to leave. */
    rotateFrom?: number;
    /** The row this one waits for: a rename must land before the profile that names it. */
    parentOutboxId?: string;
    /**
     * When the person set these fields, for a row queued again on their behalf (a refused
     * publish's rest): the original edits' time, never the moment of the
     * refusal, which would outrank a later edit on another device.
     */
    setAt?: number;
    /** Publish only while the server holds no profile of the account (`if_unpublished`). */
    ifUnpublished?: boolean;
    /**
     * For a first publish queued for the person: the digest of the local row it was made of
     * (`ownProfileDigest`), so a refusal of it is not asked again over the same row.
     */
    localDigest?: string;
  },
  deps: QueueProfilePublishDeps,
  tx: Tx,
): Promise<{ outbox_id: string }> {
  const fields = PROFILE_FIELDS.filter(f => input.fields.includes(f));
  const rotate = input.rotateFrom !== undefined;
  if (fields.length === 0 && !rotate) {
    throw new Error("queueProfilePublish: a publish names a field or a rotation");
  }
  const payload: ProfilePublishPayload = {
    user_id: input.userId,
    fields,
    rotate,
    rotate_from: rotate ? (input.rotateFrom as number) : null,
    set_at: input.setAt ?? stampOf(deps.now),
    if_unpublished: input.ifUnpublished === true,
  };
  return deps.outbox.enqueue(tx, {
    op: PROFILE_PUBLISH_OP,
    // Unique per act: two edits in the same instant are two rows, never one.
    idempotency_key: `${input.userId}:profile:${generateUUID()}`,
    payload: {
      ...(payload as unknown as Record<string, unknown>),
      ...(input.localDigest !== undefined ? { local_digest: input.localDigest } : {}),
    },
    parent_outbox_id: input.parentOutboxId,
  });
}

/**
 * Mint this account's profile root `K_p` at epoch 1 (signup). Idempotent: a
 * device that already holds a root keeps it — the root is never replaced except
 * by a rotation, which the publisher does when it lands.
 */
export async function mintOwnProfileRoot(
  userId: string,
  deps: { keys: Pick<ProfileKeyRepository, "getOwn" | "saveOwn"> },
  tx: Tx,
): Promise<{ minted: boolean }> {
  if (await deps.keys.getOwn(userId, tx)) return { minted: false };
  await deps.keys.saveOwn(
    {
      userId,
      epoch: PROFILE_EPOCH_FIRST,
      root: generateProfileRootKey(),
      version: 0,
      dirty: false,
    },
    tx,
  );
  return { minted: true };
}
