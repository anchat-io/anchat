/**
 * THE ACCOUNT'S OWN PROFILE IS ON ITS WAY TO THE SERVER, OR IS QUEUED NOW.
 *
 * Signup queues the first publish in the username step's transaction, and nothing else ever
 * queued one again: an account whose first publish never landed — the device that held the row
 * was reinstalled, the publish was refused, the root was lost under it — lived on with no profile
 * on the server, and every admin it asked to join a group saw nobody. One rule, in the caller's
 * transaction, asked when the account's own read answers `not_published` (which the admission and
 * every foreground ask) and before a join request or a message request is queued:
 *
 *   - a publish of the account still on its way (pending, in flight, parked until the next boot)
 *     is THE publish: nothing is queued, and its id is what a request waits behind;
 *   - no root on this device: nothing can be signed here; the root's own restore runs elsewhere;
 *   - a version this device recorded (published or read): the profile exists. Said by the server
 *     as none, it is a server that lost it, which the publisher parks by name and never writes
 *     over — not a profile to make again;
 *   - NEVER A BLANK PROFILE: a local row without a username (a restore that found nothing) is not
 *     published. The account stays in `profile-not-published` with no publish queued: the person
 *     enters a profile, and that edit is the publish;
 *   - otherwise one publish of every field of the local row, queued `if_unpublished` and stamped
 *     with no time: sent, it publishes only while the server holds none, and owes nothing — never
 *     writes over — once a profile is there.
 */
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import { PROFILE_FIELDS, contentFromColumns, type ProfileColumns } from "./profileContent";
import { PROFILE_PUBLISH_OP, queueProfilePublish } from "./publishProfile";
import { ownProfileDigest } from "./ownProfileDigest";

export type OwnProfileReconcile =
  /** A publish was queued now. */
  | { kind: "queued"; outboxId: string }
  /** A publish of the account is already on its way (or parked): this one. */
  | { kind: "pending"; outboxId: string }
  /** This device recorded a version: published, or a server that lost it (never republished here). */
  | { kind: "recorded" }
  | { kind: "no-root" }
  /** The local row holds no username: nothing is published until the person enters one. */
  | { kind: "no-name" }
  /** The local row is not a profile the wire takes (a value out of its bounds): not published. */
  | { kind: "unpublishable" }
  /** A first publish of this very row was refused for good: not asked again until the row changes. */
  | { kind: "refused-before" };

export interface ReconcileOwnProfileDeps {
  outbox: Pick<OutboxRepository, "enqueue" | "latestUnsettledOrParkedOf" | "latestPendingOf">;
  keys: Pick<ProfileKeyRepository, "getOwn">;
}

export async function reconcileOwnProfile(
  tx: Tx,
  userId: string,
  deps: ReconcileOwnProfileDeps,
): Promise<OwnProfileReconcile> {
  const pending = await deps.outbox.latestUnsettledOrParkedOf(PROFILE_PUBLISH_OP, userId, tx);
  // MUTATION: not consulted — every own read queues one more publish while the first waits.
  if (pending) return { kind: "pending", outboxId: pending };
  const own = await deps.keys.getOwn(userId, tx);
  if (!own) return { kind: "no-root" };
  const row = await tx.get<ProfileColumns & { profile_version: number | null }>(
    `SELECT username, display_name, bio, profile_picture_url, avatar_encryption_key,
            ghost_trail_enabled, screenshot_block_enabled, profile_version
       FROM users WHERE user_id = ?`,
    [userId],
  );
  // MUTATION: the recorded version not consulted — a server that lost the row is written over.
  if (own.version > 0 || (row?.profile_version ?? null) !== null) return { kind: "recorded" };
  // MUTATION: the name not required — a restore that found nothing signs a blank profile.
  if (!row || !row.username) return { kind: "no-name" };
  try {
    contentFromColumns(row);
  } catch {
    return { kind: "unpublishable" };
  }
  // A first publish of this same row the server refused for good is not sent again — and its
  // "not changed" said again — on every read: only a change of the profile asks once more.
  // MUTATION: not consulted — a refused first publish is queued, refused and told on every
  //   foreground.
  const digest = ownProfileDigest(row);
  const refused = await tx.get<{ digest: string | null }>(
    `SELECT json_extract(payload, '$.local_digest') AS digest FROM outbox
      WHERE op = ? AND user_id = ? AND status = 'FAILED' AND terminal = 1
        AND json_extract(payload, '$.if_unpublished') = 1
      ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
    [PROFILE_PUBLISH_OP, userId],
  );
  if (refused?.digest === digest) return { kind: "refused-before" };
  const { outbox_id } = await queueProfilePublish(
    { userId, fields: PROFILE_FIELDS, setAt: 0, ifUnpublished: true, localDigest: digest },
    { outbox: deps.outbox },
    tx,
  );
  return { kind: "queued", outboxId: outbox_id };
}

/**
 * The publish a request of this account must follow, or null. A join request and a message
 * request show WHO is asking: sent while the account has no profile on the server, the people it
 * asks read "nobody" — and nothing made them read again once the profile landed. So while the own
 * row holds no profile, the request waits behind the account's publish (`parent_outbox_id`): the
 * one on its way, or the one queued now (`reconcileOwnProfile`). A row that holds a profile asks
 * nothing; a publish that cannot be queued here (no root, no name) holds nothing back.
 */
export async function ownPublishToFollow(
  tx: Tx,
  userId: string,
  deps: ReconcileOwnProfileDeps,
): Promise<string | null> {
  const row = await tx.get<{ profile_version: number | null }>(
    `SELECT profile_version FROM users WHERE user_id = ?`,
    [userId],
  );
  // MUTATION: not asked — a request behind an edit waits for a profile the server already holds.
  if (row && row.profile_version !== null) return null;
  const r = await reconcileOwnProfile(tx, userId, deps);
  if (r.kind === "queued") return r.outboxId;
  if (r.kind !== "pending") return null;
  // Only a publish being sent or due: one parked for want of attempts is sent at the next boot,
  // and a request behind it would wait for that boot. Such a request goes now.
  // MUTATION: the parked row taken — a request waits for the next start of the app.
  return deps.outbox.latestPendingOf(PROFILE_PUBLISH_OP, userId, tx);
}
