/**
 * The ONE writer of a profile's columns on the local `users` row.
 *
 * Every screen reads the local row; this is the only module that puts a peer's
 * readable name, bio, avatar or flags there, and only from a blob that passed
 * the whole reader rule (`openProfileBlob`). `tests/specs/profile-sync-single-
 * writer.test.ts` fails on any other module in `src/` that writes those columns
 * of another account, so a new writer cannot appear by accident — it was the
 * several writers (a bundle on every handshake, a search cache, a sparse event)
 * that made "whose copy is newer" unanswerable.
 *
 * WHAT A WRITE KEEPS. Three orders, none of them the arrival order:
 *   - a version never goes DOWN (an equal version is the same bytes — the reader
 *     rule's step 4 — so it writes the same row again, harmlessly);
 *   - a row read from the `full` blob is never overwritten by a `card` (the card
 *     is a subset: it would blank the bio and the screenshot flag the full blob
 *     said);
 *   - a purged account is never brought back by a profile.
 *
 * A SIBLING'S LAST READ. `applySiblingSnapshot` writes the name, the verified
 * handle and the avatar another device of this account read (the own-device keyring's
 * snapshot). Two facts, two sets of columns:
 *   - what THIS device opened — `profile_version` / `_tier` / `_digest` / `_epoch`, the bio and
 *     the flags, and so `holdsProfile`: only a blob of the owner writes them, never a snapshot;
 *   - what the row DRAWS — name, verified handle, avatar — whose version is
 *     max(`profile_version`, `profile_snapshot_version`): a newer snapshot moves them and
 *     `profile_snapshot_version`, and nothing else.
 * So over a row that holds no live profile the snapshot is the row's whole profile, named
 * `profile-from-sibling` (it draws a name and never reads as a profile whose flags a screen
 * acts on); over a row that holds one, the live state stays as it is (state NULL, the flags
 * and bio of the blob read, the tier the next blob is judged by) and only the drawn fields
 * move. A live read at or above the snapshot's version clears it.
 *
 * WHAT A FAILURE LEAVES. Nothing but its name. A blob that is refused changes no
 * profile column; only `profile_state` says why a row has no profile — and only
 * while it has none. A row that holds a profile keeps drawing it: the refusal is
 * logged under its own name, and the drawn profile is never marked as broken.
 */
import { isUserPurged } from "@/data/repositories/purgedUsers";
import type { ProfileTier } from "@/data/crypto/v2/profileKeys";
import {
  avatarOfColumns,
  columnsOfContent,
  type ProfileField,
} from "@/core/use-cases/profile/profileContent";
import { checkSnapshot, type ProfileSnapshot } from "@/data/crypto/v2/profileKeyring";
import {
  type ProfileAvatar,
  type ProfileContent,
  type ProfilePlaintext,
} from "@/data/crypto/v2/profileWire";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { PROFILE_INCOGNITO_CHANGED } from "@/core/use-cases/settings";

/** The states a row without a profile can be in. Strings on purpose: they are in the column, the log and the UI. */
export const PROFILE_STATES = [
  "profile-grant-missing",
  "profile-key-stale",
  "profile-not-published",
  "profile-signer-unknown",
  "profile-signed-after-removal",
  "profile-not-the-committed-blob",
  "profile-below-committed-floor",
  "profile-signature-invalid",
  "profile-decrypt-failed",
  "profile-malformed",
  "profile-rolled-back",
  // A fact about THIS build, not about the blob: the update, not a key, is what opens it.
  "profile-unsupported-suite",
  // The row draws what a SIBLING device read (the own-device keyring's snapshot):
  // a name, not a profile this device opened.
  "profile-from-sibling",
  "no_shared_conversation",
] as const;
export type ProfileState = (typeof PROFILE_STATES)[number];

export interface AppliedProfile {
  plaintext: ProfilePlaintext;
  tier: ProfileTier;
  /** The one blob opened: the reader rule's step 4 compares it with a blob of the same tier. */
  digestHex: string;
  /**
   * The pair it was served in (`profilePairDigestHex`): what this device commits to when it
   * removes a device offline (`knownProfileCommitment`).
   */
  pairDigestHex: string;
}

export type ApplyResult =
  /** `advanced`: the version is above every one the row held, read or snapshot (the keyring is owed it). */
  | { kind: "applied"; advanced: boolean }
  /** A purged account: nothing written. */
  | { kind: "purged" }
  /** A full-tier row stays a full-tier row. */
  | { kind: "kept-full" }
  /** The row already holds a higher version (a concurrent apply won). */
  | { kind: "kept-newer" };

/** Whole minutes since the Unix epoch: when a profile was read. */
export const readMinuteOf = (ms: number): number => Math.floor(ms / 60_000);

/**
 * THE ACCOUNT'S GHOST TRAIL, AS THE ACCOUNT HOLDS IT. The presence flags of
 * the doors this account handed, and the profile reconcile, follow the own row's
 * `ghost_trail_enabled` whoever wrote it: the local toggle, another device's toggle arriving in
 * the own profile, a refused publish's restore. Each writer of the own flag that CHANGES it says
 * so in its own transaction (`PROFILE_INCOGNITO_CHANGED`, after the commit). Raised only by the
 * local toggle, a primary that handed doors before its own profile sync landed left them showing
 * presence for their week after the sync wrote "on".
 */
function sayOwnGhostTrailMoved(tx: Tx, before: number | null | undefined, after: number): void {
  if ((before ?? 0) !== after) tx.emit(PROFILE_INCOGNITO_CHANGED);
}

export async function applyPeerProfile(
  tx: Tx,
  userId: string,
  p: AppliedProfile,
  /** `own`: the row is this account's own (ProfileSync reading its own blob). */
  opts: { own?: boolean } = {},
): Promise<ApplyResult> {
  if (await isUserPurged(tx, userId)) return { kind: "purged" };
  const cols = columnsOfContent(p.plaintext);
  const now = new Date().toISOString();
  const existing = await tx.get<{
    profile_version: number | null;
    profile_tier: number | null;
    profile_snapshot_version: number | null;
    ghost_trail_enabled: number | null;
  }>(
    `SELECT profile_version, profile_tier, profile_snapshot_version, ghost_trail_enabled
       FROM users WHERE user_id = ?`,
    [userId],
  );
  if (existing) {
    if (existing.profile_tier === 1 && p.tier === 2) return { kind: "kept-full" };
    if (existing.profile_version !== null && existing.profile_version > p.plaintext.version) {
      return { kind: "kept-newer" };
    }
    // A sibling read a NEWER version than this blob: the server served one older than the
    // account has seen. The newer word stays.
    if (
      existing.profile_snapshot_version !== null &&
      existing.profile_snapshot_version > p.plaintext.version
    ) {
      return { kind: "kept-newer" };
    }
  }
  const known = Math.max(existing?.profile_version ?? 0, existing?.profile_snapshot_version ?? 0);
  await tx.execute(
    `INSERT INTO users
       (user_id, username, display_name, bio, profile_picture_url, avatar_encryption_key,
        ghost_trail_enabled, screenshot_block_enabled, is_active, status, created_at, updated_at,
        profile_epoch, profile_version, profile_tier, profile_digest, profile_state,
        profile_snapshot_version, profile_read_min, profile_pair_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'OFFLINE', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       username = excluded.username,
       display_name = excluded.display_name,
       bio = excluded.bio,
       profile_picture_url = excluded.profile_picture_url,
       avatar_encryption_key = excluded.avatar_encryption_key,
       ghost_trail_enabled = excluded.ghost_trail_enabled,
       screenshot_block_enabled = excluded.screenshot_block_enabled,
       -- A handle is confirmed for one username: a different one is unconfirmed again.
       handle_verified_for = CASE WHEN users.username IS excluded.username
                                  THEN users.handle_verified_for ELSE NULL END,
       updated_at = excluded.updated_at,
       profile_epoch = excluded.profile_epoch,
       profile_version = excluded.profile_version,
       profile_tier = excluded.profile_tier,
       profile_digest = excluded.profile_digest,
       profile_state = NULL,
       profile_snapshot_version = NULL,
       profile_read_min = excluded.profile_read_min,
       profile_pair_digest = excluded.profile_pair_digest`,
    [
      userId,
      cols.username,
      cols.display_name,
      cols.bio,
      cols.profile_picture_url,
      cols.avatar_encryption_key,
      cols.ghost_trail_enabled,
      cols.screenshot_block_enabled,
      now,
      now,
      p.plaintext.epoch,
      p.plaintext.version,
      p.tier,
      p.digestHex,
      readMinuteOf(Date.parse(now)),
      p.pairDigestHex,
    ],
  );
  tx.emit("users_changed", { userId });
  // MUTATION: not said — another device's Ghost Trail reaches this row and no door is re-flagged.
  if (opts.own) sayOwnGhostTrailMoved(tx, existing?.ghost_trail_enabled, cols.ghost_trail_enabled);
  return { kind: "applied", advanced: p.plaintext.version > known };
}

export type SnapshotApplyResult =
  | { kind: "applied" }
  /** Same version, read later by the sibling: only the read time moved (the keyring's order). */
  | { kind: "read-later" }
  | { kind: "purged" }
  /** The row holds this version or a newer one, read here or a sibling's. */
  | { kind: "kept-newer" };

/**
 * Write a sibling device's last-read profile of `snapshot.ownerUserId`: the name,
 * the handle (carried only when the sibling had verified it, so it is verified here too), the
 * avatar, and the version it came from. Never over a row that holds this version or a newer one
 * (read live or a snapshot). Over a row with no live profile it is the row's profile, named
 * `profile-from-sibling` (no bio, no flags: `holdsProfile` is false). Over a row that holds a
 * live profile it moves only the drawn fields and `profile_snapshot_version`; the version, tier,
 * digest, epoch, bio, flags and state of the blob this device read stay.
 * MUTATION: the live columns cleared — a contact whose door is closed drops out of member lists
 *   and gets its DMs screenshot-secured for good on the device that read it in full.
 */
export async function applySiblingSnapshot(
  tx: Tx,
  snapshot: ProfileSnapshot,
): Promise<SnapshotApplyResult> {
  const userId = snapshot.ownerUserId;
  if (await isUserPurged(tx, userId)) return { kind: "purged" };
  const existing = await tx.get<{
    profile_version: number | null;
    profile_snapshot_version: number | null;
    profile_read_min: number | null;
  }>(
    `SELECT profile_version, profile_snapshot_version, profile_read_min FROM users WHERE user_id = ?`,
    [userId],
  );
  const known = Math.max(existing?.profile_version ?? 0, existing?.profile_snapshot_version ?? 0);
  if (snapshot.version < known) return { kind: "kept-newer" };
  if (snapshot.version === known) {
    if (existing && snapshot.readMinute > (existing.profile_read_min ?? 0)) {
      await tx.execute(`UPDATE users SET profile_read_min = ? WHERE user_id = ?`, [
        snapshot.readMinute,
        userId,
      ]);
      return { kind: "read-later" };
    }
    return { kind: "kept-newer" };
  }
  const cols = columnsOfSnapshot(snapshot);
  const now = new Date().toISOString();
  if (existing && existing.profile_version !== null) {
    // A live profile is held: only what the snapshot carries moves. A snapshot without a
    // verified handle says nothing of the username, so the blob's claim (and whether it was
    // verified) stays.
    await tx.execute(
      `UPDATE users SET
         display_name = ?,
         profile_picture_url = ?,
         avatar_encryption_key = ?,
         username = COALESCE(?, username),
         handle_verified_for = CASE WHEN ? IS NULL THEN handle_verified_for ELSE ? END,
         profile_snapshot_version = ?,
         profile_read_min = ?,
         updated_at = ?
       WHERE user_id = ?`,
      [
        cols.display_name,
        cols.profile_picture_url,
        cols.avatar_encryption_key,
        cols.username,
        cols.username,
        cols.username,
        snapshot.version,
        snapshot.readMinute,
        now,
        userId,
      ],
    );
    tx.emit("users_changed", { userId });
    return { kind: "applied" };
  }
  await tx.execute(
    `INSERT INTO users
       (user_id, username, display_name, bio, profile_picture_url, avatar_encryption_key,
        handle_verified_for, is_active, status, created_at, updated_at,
        profile_epoch, profile_version, profile_tier, profile_digest, profile_state,
        profile_snapshot_version, profile_read_min)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 1, 'OFFLINE', ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       username = excluded.username,
       display_name = excluded.display_name,
       bio = NULL,
       profile_picture_url = excluded.profile_picture_url,
       avatar_encryption_key = excluded.avatar_encryption_key,
       handle_verified_for = excluded.handle_verified_for,
       updated_at = excluded.updated_at,
       profile_epoch = NULL,
       profile_version = NULL,
       profile_tier = NULL,
       profile_digest = NULL,
       profile_pair_digest = NULL,
       profile_state = excluded.profile_state,
       profile_snapshot_version = excluded.profile_snapshot_version,
       profile_read_min = excluded.profile_read_min`,
    [
      userId,
      cols.username,
      cols.display_name,
      cols.profile_picture_url,
      cols.avatar_encryption_key,
      cols.username,
      now,
      now,
      PROFILE_FROM_SIBLING,
      snapshot.version,
      snapshot.readMinute,
    ],
  );
  tx.emit("users_changed", { userId });
  return { kind: "applied" };
}

/** The state of a row whose profile columns are a sibling's snapshot. */
export const PROFILE_FROM_SIBLING: ProfileState = "profile-from-sibling";

/** The columns a snapshot writes, by the one mapping a blob's content takes (`columnsOfContent`). */
function columnsOfSnapshot(s: ProfileSnapshot): {
  username: string | null;
  display_name: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
} {
  const cols = columnsOfContent({
    username: s.username,
    displayName: s.displayName,
    bio: "",
    avatar: s.avatar,
    ghostTrail: false,
    screenshotBlock: false,
  });
  return {
    username: s.username === "" ? null : cols.username,
    display_name: cols.display_name,
    profile_picture_url: cols.profile_picture_url,
    avatar_encryption_key: cols.avatar_encryption_key,
  };
}

/**
 * This device's last-read profile of every account it holds one of — read live, or a sibling's
 * snapshot — as the own-device keyring carries it. The caller keeps those of owners
 * whose key the keyring carries. The handle is carried only while it is verified; a purged
 * account and this account itself are never carried. The drawn fields' version is
 * max(`profile_version`, `profile_snapshot_version`). A row whose columns do not
 * make a snapshot the keyring would seal — every test `sealKeyring` runs (`checkSnapshot`): a
 * name over the bound, a username that is not one, no version, an avatar that is not one — is
 * logged by name, once per row and reason in this process, and left out: one unfit row never
 * fails the keyring's publish or a rotation's seal.
 * MUTATION: only the avatar checked — a 33-character name throws in `sealKeyring` and no key
 *   reaches a new device again, nor does a device removal's rotation seal.
 */
export async function listOwnSnapshots(tx: Tx, selfUserId: string): Promise<ProfileSnapshot[]> {
  const rows = await tx.getAll<{
    user_id: string;
    username: string | null;
    display_name: string | null;
    profile_picture_url: string | null;
    avatar_encryption_key: string | null;
    handle_verified_for: string | null;
    profile_version: number | null;
    profile_snapshot_version: number | null;
    profile_read_min: number | null;
  }>(
    `SELECT u.user_id, u.username, u.display_name, u.profile_picture_url, u.avatar_encryption_key,
            u.handle_verified_for, u.profile_version, u.profile_snapshot_version, u.profile_read_min
       FROM users u
      WHERE u.user_id IS NOT ?
        AND ((u.profile_version IS NOT NULL AND u.profile_state IS NULL)
             OR (u.profile_snapshot_version IS NOT NULL AND u.profile_state = ?))
        AND NOT EXISTS (SELECT 1 FROM purged_users p WHERE p.user_id = u.user_id)`,
    [selfUserId, PROFILE_FROM_SIBLING],
  );
  const out: ProfileSnapshot[] = [];
  for (const r of rows) {
    let snapshot: ProfileSnapshot;
    try {
      const avatar: ProfileAvatar = avatarOfColumns(r);
      snapshot = {
        ownerUserId: r.user_id,
        version: Math.max(r.profile_version ?? 0, r.profile_snapshot_version ?? 0),
        readMinute: r.profile_read_min ?? 0,
        // The snapshot's "" is "no name": the same fact as the row's NULL, carried as the wire
        // carries it.
        displayName: r.display_name === null ? "" : r.display_name,
        username: r.username !== null && r.handle_verified_for === r.username ? r.username : "",
        avatar,
      };
      checkSnapshot(snapshot);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const said = `${r.user_id}\u0000${reason}`;
      if (!unfitSaid.has(said)) {
        unfitSaid.add(said);
        logger.warn("profile.snapshot_row_unfit", { userId: r.user_id, reason });
      }
      continue;
    }
    out.push(snapshot);
  }
  return out;
}

/** The unfit rows already said in this process (`listOwnSnapshots`): each once, not per publish. */
const unfitSaid = new Set<string>();

/**
 * The handle a LOOKUP verified by construction.
 *
 * A private lookup found the account BECAUSE its intro record opened under the
 * typed name's key, and a device of the account signed it, so
 * the name is that account's username as surely as `verifyHandle` would say. The
 * request screen draws it before any profile exists. `username` is the form the
 * tag was made over (the server lower-cases it), and it is written only where it
 * cannot contradict a profile:
 *  - a row that holds NO profile takes it as its username, verified;
 *  - a row that holds one whose username is the same (any case) keeps its own
 *    spelling and is marked verified;
 *  - any other row is left alone — the blob's claim is not overwritten by a
 *    typed name.
 * A later blob naming ANOTHER username clears `handle_verified_for` in
 * `applyPeerProfile`'s CASE, so nothing here outlives a rename.
 * Returns whether the row changed.
 */
export async function recordLookupHandle(
  tx: Tx,
  userId: string,
  normalizedUsername: string,
): Promise<boolean> {
  const { rowsAffected } = await tx.execute(
    `UPDATE users
        SET username = CASE WHEN profile_version IS NULL THEN ? ELSE username END,
            handle_verified_for = CASE WHEN profile_version IS NULL THEN ? ELSE username END
      WHERE user_id = ?
        AND (profile_version IS NULL OR LOWER(username) = ?)`,
    [normalizedUsername, normalizedUsername, userId, normalizedUsername],
  );
  if (rowsAffected === 0) return false;
  tx.emit("users_changed", { userId });
  return true;
}

/**
 * Say why a row has no profile. Only a row WITHOUT one takes a state: a row that
 * holds a profile — read here, or a sibling's snapshot (`profile-from-sibling`) — keeps drawing it, and the refusal of a newer blob is the log's
 * to say. It never makes a row: an id this device holds no row for (a screen
 * asked about a stranger, whom the server answers as it answers a nonexistent
 * account) gets none — a participant row is what makes a stub (userStub.ts).
 * Returns whether the column changed.
 */
export async function setProfileState(
  tx: Tx,
  userId: string,
  state: ProfileState,
): Promise<boolean> {
  if (await isUserPurged(tx, userId)) return false;
  const res = await tx.execute(
    `UPDATE users SET profile_state = ?
      WHERE user_id = ? AND profile_version IS NULL AND profile_snapshot_version IS NULL
        AND profile_state IS NOT ?`,
    [state, userId, state],
  );
  if (res.rowsAffected === 0) return false;
  tx.emit("users_changed", { userId });
  return true;
}

/**
 * What the publisher records on the OWNER's own row once a version landed: the
 * version, epoch, tier and digest of the blob, so the next fetch of the same
 * bytes is "unchanged" and a sibling's older blob is a rollback. It does not touch
 * the readable columns: the fields the publish named were written by the owner's own
 * edit, and every other field was laid from the server's content when the publish
 * was built (`layOwnServerFields`), so the row already draws what this version says.
 */
export async function markOwnPublished(
  tx: Tx,
  userId: string,
  published: { epoch: number; version: number; digestHex: string; pairDigestHex: string },
): Promise<void> {
  await tx.execute(
    `UPDATE users SET profile_epoch = ?, profile_version = ?, profile_tier = 1,
                      profile_digest = ?, profile_state = NULL, profile_lost_reason = NULL,
                      profile_pair_digest = ?
      WHERE user_id = ? AND (profile_version IS NULL OR profile_version <= ?)`,
    [
      published.epoch,
      published.version,
      published.digestHex,
      published.pairDigestHex,
      userId,
      published.version,
    ],
  );
}

/**
 * Lay what the SERVER holds of the owner's profile onto the owner's own row, for the fields no
 * publish of this account still carries. The publisher builds
 * every publish on the server's content (a read-modify-write); the fields it does not take from
 * the row are the server's, and the row must draw them too. After a recovery the row is empty
 * (a fresh device), the own sync's apply is deferred while the rotation publish is queued
 * (`profile.own_apply_deferred`), and the landing records the version as this device's — so
 * the next fetch was "unchanged", and the owner's name and photo stayed blank for good. The
 * same holds for a sibling's edit that landed while this device had an edit queued.
 *
 * `free` are the fields no unsettled or parked publish names (the caller reads them in this
 * transaction): a value the person typed and has not published is never overwritten. Only the
 * fields whose columns differ are written, so an ordinary publish (row = server) writes
 * nothing and emits nothing. Returns the fields written.
 */
export async function layOwnServerFields(
  tx: Tx,
  userId: string,
  free: readonly ProfileField[],
  server: ProfileContent,
): Promise<ProfileField[]> {
  if (free.length === 0) return [];
  const row = await tx.get<{
    username: string | null;
    display_name: string | null;
    bio: string | null;
    profile_picture_url: string | null;
    avatar_encryption_key: string | null;
    ghost_trail_enabled: number | null;
    screenshot_block_enabled: number | null;
  }>(
    `SELECT username, display_name, bio, profile_picture_url, avatar_encryption_key,
            ghost_trail_enabled, screenshot_block_enabled
       FROM users WHERE user_id = ?`,
    [userId],
  );
  if (!row) throw new Error(`layOwnServerFields: no local row for ${userId}`);
  const cols = columnsOfContent(server);
  const differs: Record<ProfileField, boolean> = {
    username: textDiffers(row.username, cols.username),
    display_name: textDiffers(row.display_name, cols.display_name),
    bio: textDiffers(row.bio, cols.bio),
    avatar:
      textDiffers(row.profile_picture_url, cols.profile_picture_url) ||
      textDiffers(row.avatar_encryption_key, cols.avatar_encryption_key),
    ghost_trail_enabled: (row.ghost_trail_enabled ?? 0) !== cols.ghost_trail_enabled,
    screenshot_block_enabled: (row.screenshot_block_enabled ?? 0) !== cols.screenshot_block_enabled,
  };
  const fields = free.filter(f => differs[f]);
  if (fields.length === 0) return [];
  await restoreOwnProfileFields(tx, userId, fields, server);
  return fields;
}

/** Two text columns differ; "" is no value, as NULL is (`columnsOfContent`). */
function textDiffers(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a || null) !== (b || null);
}

/**
 * Give the OWNER's row back the readable username the server holds, after the server refused
 * the rename that had put another one there: a value this device
 * lays over the server's comes back with the refusal. Only the username,
 * and only while the row still shows the refused name: a person who already typed a newer one
 * has a newer row of their own, and every other edit stays. Returns whether the row changed.
 */
export async function restoreOwnUsername(
  tx: Tx,
  userId: string,
  refused: string,
  held: string,
): Promise<boolean> {
  const res = await tx.execute(
    `UPDATE users SET username = ?, updated_at = ? WHERE user_id = ? AND username IS ?`,
    [held, new Date().toISOString(), userId, refused],
  );
  if (res.rowsAffected === 0) return false;
  tx.emit("users_changed", { userId });
  return true;
}

/**
 * Give the OWNER's row back the values the server holds for the named fields, after the server
 * refused for good the publish that carried them (the rule: "A value this
 * device lays over the server's comes back with the refusal"). Only those fields: every other
 * edit stays, and a field a later publish still carries is not among them (the caller leaves
 * it to that publish). Returns whether the row changed.
 */
export async function restoreOwnProfileFields(
  tx: Tx,
  userId: string,
  fields: readonly ProfileField[],
  held: ProfileContent,
): Promise<boolean> {
  const cols = columnsOfContent(held);
  const at = new Date().toISOString();
  const ghostBefore = fields.includes("ghost_trail_enabled")
    ? (
        await tx.get<{ ghost_trail_enabled: number | null }>(
          `SELECT ghost_trail_enabled FROM users WHERE user_id = ?`,
          [userId],
        )
      )?.ghost_trail_enabled
    : undefined;
  // One fixed statement per field (the SQL is known from the code), all in the caller's transaction.
  const STATEMENTS: Record<ProfileField, { sql: string; args: Array<string | number | null> }> = {
    username: {
      sql: `UPDATE users SET username = ?, updated_at = ? WHERE user_id = ?`,
      args: [cols.username],
    },
    display_name: {
      sql: `UPDATE users SET display_name = ?, updated_at = ? WHERE user_id = ?`,
      args: [cols.display_name],
    },
    bio: { sql: `UPDATE users SET bio = ?, updated_at = ? WHERE user_id = ?`, args: [cols.bio] },
    avatar: {
      sql: `UPDATE users SET profile_picture_url = ?, avatar_encryption_key = ?, updated_at = ? WHERE user_id = ?`,
      args: [cols.profile_picture_url, cols.avatar_encryption_key],
    },
    ghost_trail_enabled: {
      sql: `UPDATE users SET ghost_trail_enabled = ?, updated_at = ? WHERE user_id = ?`,
      args: [cols.ghost_trail_enabled],
    },
    screenshot_block_enabled: {
      sql: `UPDATE users SET screenshot_block_enabled = ?, updated_at = ? WHERE user_id = ?`,
      args: [cols.screenshot_block_enabled],
    },
  };
  let changed = false;
  for (const f of fields) {
    const { sql, args } = STATEMENTS[f];
    const res = await tx.execute(sql, [...args, at, userId]);
    if (res.rowsAffected > 0) changed = true;
  }
  if (changed) tx.emit("users_changed", { userId });
  // The own row's Ghost Trail laid from the server (a sibling's toggle, a refusal's restore).
  // MUTATION: not said — the doors handed under the old value keep its presence flag.
  if (fields.includes("ghost_trail_enabled")) {
    sayOwnGhostTrailMoved(tx, ghostBefore, cols.ghost_trail_enabled);
  }
  return changed;
}
