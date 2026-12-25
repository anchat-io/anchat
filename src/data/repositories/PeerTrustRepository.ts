/**
 * What this device believes about a peer's identity (migration 0032).
 *
 * ONE REPOSITORY, THREE TABLES — and deliberately so. `peer_account_identities`,
 * `peer_rosters` and `peer_verifications` are three facts about the same
 * subject, and every decision that matters reads all three together: is this
 * the key we pinned, is this roster newer than the one we accepted, and did the
 * user ever confirm either. Splitting them across three repositories would
 * scatter an invariant that only holds when they are considered at once.
 *
 * NOTHING HERE DECIDES ANYTHING
 *
 * There is no `status` column and no method that returns one. Whether a peer is
 * verified is DERIVED by comparing the commitment the user confirmed against
 * the commitment the current key material produces — see
 * `derivePeerTrustStatus`. A stored flag would be a second source of truth
 * about the one question this subsystem exists to answer, and a row reading
 * "verified" beside a substituted key is the precise failure the safety number is built to
 * make impossible.
 *
 * The chain rule lives above this layer, in `walkChain` and in the anchor
 * check. This repository moves rows; it does not judge them.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import { isUserPurged } from "./purgedUsers";

interface PeerAccountIdentityRow {
  peer_user_id: string;
  account_public_key: string;
  succession_version: number;
  first_seen_at: string;
  updated_at: string;
  /**
   * H(genesis), base64 — pinned with the key and bound into the safety number. A different genesis for this account is substitution.
   * Null only for a pin made before the peer's roster was ever accepted.
   */
  root_hash: string | null;
  /** The account's recovery key `R_pub`, base64; every link must carry it. */
  recovery_pub: string | null;
}

interface PeerRosterRow {
  peer_user_id: string;
  roster_version: number;
  roster_blob: string;
  account_sig: string;
  /** The link's co-signature; the next link's hash covers it. */
  cosig: string | null;
  expires_at: string;
  fetched_at: string;
  /**
   * The highest version the server has ANNOUNCED for this peer, against which
   * `roster_version` is what we have actually fetched and verified. Ahead means
   * this cache is behind; equal means it is current. Never a trust signal.
   */
  announced_version: number;
}

interface PeerVerificationRow {
  peer_user_id: string;
  sn_value: string;
  /**
   * The peer's account key AT THE MOMENT OF VERIFICATION (migration 0033).
   *
   * What makes `sn_value` evaluable without recomputing it: the safety number
   * changes exactly when this key changes, so comparing keys answers "has the
   * identity changed" for the cost of a string comparison.
   */
  peer_account_public_key: string;
  rc_value: string;
  rc_roster_version: number;
  verified_at: string;
  /**
   * The roster commitment of the device list last seen on the safety page (local 0373): the
   * "new device" notice is not shown again for it. Not a confirmation; NULL when no list has
   * been seen since this verification.
   */
  seen_rc_value: string | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write-handle read — see `ReadVia` and LocalDb.getFresh. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/**
 * An account on the vanish tombstone has no pin and no roster to any reader but the vanish judge. A purge on the SERVER'S word keeps them while a contact record of the
 * account is still open (`purgeUserLocally`): they are what the account's own signed vanish is
 * judged by, and the server's word is never the verdict. Hidden here, they are never shown, never
 * sent to, never read as a key to trust; `erasePeerVanished` (or the boot's re-purge once the
 * contact is closed) deletes them. `t` is the table's name.
 * MUTATION: the filter dropped — a vanished account's kept pin reads as a live peer's.
 */
const NOT_PURGED = (t: string) =>
  `NOT EXISTS (SELECT 1 FROM purged_users p WHERE p.user_id = ${t}.peer_user_id)`;

export class PeerTrustRepository {
  constructor(private readonly db: DbHandle) {}

  // -- the pinned anchor ----------------------------------------------------

  async findAccountIdentity(
    peerUserId: string,
    via?: ReadVia,
  ): Promise<PeerAccountIdentityRow | null> {
    return this.readOne<PeerAccountIdentityRow>(
      `SELECT * FROM peer_account_identities
        WHERE peer_user_id = ? AND ${NOT_PURGED("peer_account_identities")}`,
      [peerUserId],
      via,
    );
  }

  /**
   * The pin and the roster as held, an account on the vanish tombstone included: for the judge
   * of that account's signed vanish statement ALONE (`peerVanished.ts`, `rosterAt`), which a
   * purge on the server's word left them for (`NOT_PURGED`). No other reader may use these.
   */
  async findAccountIdentityForVanish(
    peerUserId: string,
    via?: ReadVia,
  ): Promise<PeerAccountIdentityRow | null> {
    return this.readOne<PeerAccountIdentityRow>(
      `SELECT * FROM peer_account_identities WHERE peer_user_id = ?`,
      [peerUserId],
      via,
    );
  }

  /** `findAccountIdentityForVanish`'s roster: the vanish judge's alone. */
  async findRosterForVanish(peerUserId: string, via?: ReadVia): Promise<PeerRosterRow | null> {
    return this.readOne<PeerRosterRow>(
      `SELECT * FROM peer_rosters WHERE peer_user_id = ?`,
      [peerUserId],
      via,
    );
  }

  /** The ordinary read connection unless the caller named another (`ReadVia`). */
  private readOne<T>(sql: string, args: string[], via?: ReadVia): Promise<T | null> {
    if (via === "fresh") return this.db.getFresh<T>(sql, args);
    if (via) return via.get<T>(sql, args);
    return this.db.get<T>(sql, args);
  }

  /**
   * Pin an anchor the first time it is seen.
   *
   * `INSERT OR IGNORE`, never an upsert. A row that already exists is the
   * pin — overwriting it would erase the very thing a later comparison is
   * supposed to notice. A DIFFERENT key arriving for a pinned peer is handled
   * by the caller as an identity change, not written here.
   */
  async pinAccountIdentity(row: PeerAccountIdentityRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR IGNORE INTO peer_account_identities
         (peer_user_id, account_public_key, succession_version, first_seen_at, updated_at,
          root_hash, recovery_pub)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        row.peer_user_id,
        row.account_public_key,
        row.succession_version,
        row.first_seen_at,
        row.updated_at,
        row.root_hash,
        row.recovery_pub,
      ],
    );
  }

  /**
   * Pin the chain root beside an account key already pinned without one.
   *
   * Only ever FILLS a missing root: a root, once pinned, is the thing a later
   * genesis is compared against, and overwriting it would erase the very
   * evidence of substitution the pin exists to catch.
   */
  async pinChainRoot(
    peerUserId: string,
    rootHash: string,
    recoveryPub: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE peer_account_identities
          SET root_hash = ?, recovery_pub = ?
        WHERE peer_user_id = ? AND root_hash IS NULL AND ${NOT_PURGED("peer_account_identities")}`,
      [rootHash, recoveryPub, peerUserId],
    );
  }

  // -- the accepted roster --------------------------------------------------

  async findRoster(peerUserId: string, via?: ReadVia): Promise<PeerRosterRow | null> {
    return this.readOne<PeerRosterRow>(
      `SELECT * FROM peer_rosters WHERE peer_user_id = ? AND ${NOT_PURGED("peer_rosters")}`,
      [peerUserId],
      via,
    );
  }

  /**
   * Record a roster this device has accepted.
   *
   * The `roster_version < ?` guard makes the write itself monotonic. The
   * caller has already walked the chain (`walkChain`), which accepts nothing at
   * or below the cached version — this guard is the second lock on the same door, and it is
   * here because the read the caller compared against and this write are not
   * one atomic step.
   *
   * `announced_version` is not a parameter and is never written here: what the
   * server SAID is a different fact from what this device verified, and an
   * accept that also moved the announcement could mark a stale cache current.
   * The two columns are compared, so accepting version N is what makes a row
   * announced at N current again — no assignment required.
   */
  async acceptRoster(row: Omit<PeerRosterRow, "announced_version">, tx: Tx): Promise<boolean> {
    // True only when THIS write landed — a concurrent refresh may have stored
    // a newer version first, and what follows an acceptance (dropping sessions
    // with devices it no longer lists) must follow only a real one.
    //
    // An account on the vanish tombstone stores no roster, and with it no held
    // version: the purge deleted both, and neither is
    // learnt again.
    if (await isUserPurged(tx, row.peer_user_id)) return false;
    const result = await tx.execute(
      `INSERT INTO peer_rosters
         (peer_user_id, roster_version, roster_blob, account_sig, cosig, expires_at, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(peer_user_id) DO UPDATE SET
         roster_version = excluded.roster_version,
         roster_blob    = excluded.roster_blob,
         account_sig    = excluded.account_sig,
         cosig          = excluded.cosig,
         expires_at     = excluded.expires_at,
         fetched_at     = excluded.fetched_at
       WHERE peer_rosters.roster_version < excluded.roster_version`,
      [
        row.peer_user_id,
        row.roster_version,
        row.roster_blob,
        row.account_sig,
        row.cosig,
        row.expires_at,
        row.fetched_at,
      ],
    );
    if (result.rowsAffected === 0) return false;
    // When this device first held this version: what a retry for a
    // message sent before or after it is judged against.
    await tx.execute(
      `INSERT OR IGNORE INTO roster_held_versions (user_id, roster_version, held_from)
       VALUES (?, ?, ?)`,
      [row.peer_user_id, row.roster_version, row.fetched_at],
    );
    return true;
  }

  /**
   * Record that the server says this peer published a newer roster.
   *
   * Written by the `roster.changed` apply handler so the announcement survives
   * having no screen open to hear it. `MAX` rather than an assignment: events
   * are at-least-once and can arrive out of order, and an older announcement
   * must not walk the number back.
   *
   * Nothing happens if this device has never fetched the peer's roster — there
   * is no cache to be behind, and nothing is badged for a peer with no
   * verification anyway.
   */
  async announceRosterVersion(peerUserId: string, rosterVersion: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE peer_rosters
          SET announced_version = MAX(announced_version, ?)
        WHERE peer_user_id = ?`,
      [rosterVersion, peerUserId],
    );
  }

  // -- what the user attested ----------------------------------------------

  async findVerification(peerUserId: string, via?: ReadVia): Promise<PeerVerificationRow | null> {
    return this.readOne<PeerVerificationRow>(
      `SELECT * FROM peer_verifications WHERE peer_user_id = ?`,
      [peerUserId],
      via,
    );
  }

  /**
   * The device list with commitment `rcValue` was seen on the safety page. Only the mark moves:
   * the verification stays what the user confirmed.
   */
  async markRosterSeen(peerUserId: string, rcValue: string, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE peer_verifications SET seen_rc_value = ? WHERE peer_user_id = ?`, [
      rcValue,
      peerUserId,
    ]);
  }

  /**
   * Record an out-of-band verification.
   *
   * A plain replace: re-verifying after a key or roster change is exactly how
   * the user clears the warning, so the newest attestation always wins.
   * Unlike the anchor pin there is nothing here worth preserving — the old
   * attestation was about material that no longer exists.
   */
  async recordVerification(row: Omit<PeerVerificationRow, "seen_rc_value">, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO peer_verifications
         (peer_user_id, sn_value, peer_account_public_key, rc_value, rc_roster_version, verified_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(peer_user_id) DO UPDATE SET
         sn_value               = excluded.sn_value,
         peer_account_public_key = excluded.peer_account_public_key,
         rc_value               = excluded.rc_value,
         rc_roster_version      = excluded.rc_roster_version,
         verified_at            = excluded.verified_at,
         seen_rc_value          = NULL`,
      [
        row.peer_user_id,
        row.sn_value,
        row.peer_account_public_key,
        row.rc_value,
        row.rc_roster_version,
        row.verified_at,
      ],
    );
  }

  /**
   * Forget a verification.
   *
   * Used when the user explicitly un-verifies a contact. It is a DELETE rather
   * than a state change because "not verified" and "verified against something
   * that has since changed" are different situations and the UI says different
   * things about them; collapsing them into one row with a flag would lose that.
   */
  async clearVerification(peerUserId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM peer_verifications WHERE peer_user_id = ?`, [peerUserId]);
  }

  /**
   * Verifications for a set of peers, in one query.
   *
   * The list view needs a badge per row, and a query per row is how a contact
   * list becomes slow. Peers with no verification simply do not come back —
   * which is also the common case, and the case that needs no badge at all.
   */
  async findVerificationsFor(peerUserIds: readonly string[]): Promise<PeerVerificationRow[]> {
    if (peerUserIds.length === 0) return [];
    const placeholders = peerUserIds.map(() => "?").join(", ");
    return this.db.getAll<PeerVerificationRow>(
      `SELECT * FROM peer_verifications WHERE peer_user_id IN (${placeholders})`,
      [...peerUserIds],
    );
  }

  /**
   * The same through a transaction: the group chain's applier warms the keys its rules ask for
   * (a vanish proof) inside the transaction that applies the link, where a bare read would
   * queue behind it.
   */
  async findAccountIdentitiesVia(
    peerUserIds: readonly string[],
    tx: Tx,
  ): Promise<PeerAccountIdentityRow[]> {
    if (peerUserIds.length === 0) return [];
    const placeholders = peerUserIds.map(() => "?").join(", ");
    return tx.getAll<PeerAccountIdentityRow>(
      `SELECT * FROM peer_account_identities
        WHERE peer_user_id IN (${placeholders}) AND ${NOT_PURGED("peer_account_identities")}`,
      [...peerUserIds],
    );
  }

  /** Anchors for a set of peers, in one query. Pairs with the above. */
  async findAccountIdentitiesFor(
    peerUserIds: readonly string[],
  ): Promise<PeerAccountIdentityRow[]> {
    if (peerUserIds.length === 0) return [];
    const placeholders = peerUserIds.map(() => "?").join(", ");
    return this.db.getAll<PeerAccountIdentityRow>(
      `SELECT * FROM peer_account_identities
        WHERE peer_user_id IN (${placeholders}) AND ${NOT_PURGED("peer_account_identities")}`,
      [...peerUserIds],
    );
  }

  /** Accepted rosters for a set of peers, in one query. Pairs with the above. */
  async findRostersFor(peerUserIds: readonly string[]): Promise<PeerRosterRow[]> {
    if (peerUserIds.length === 0) return [];
    const placeholders = peerUserIds.map(() => "?").join(", ");
    return this.db.getAll<PeerRosterRow>(
      `SELECT * FROM peer_rosters
        WHERE peer_user_id IN (${placeholders}) AND ${NOT_PURGED("peer_rosters")}`,
      [...peerUserIds],
    );
  }

  /**
   * The user's verification of a peer ends; the key this device pinned for
   * them does not. Used when a DM is deleted — the relationship is over, so a
   * "Verified" from it must not greet a contact re-added later.
   *
   * THE PIN SURVIVES ON PURPOSE. A DM delete is
   * something the gateway can announce, and this used to wipe the pinned
   * account key with it: a malicious gateway could fake the delete, then serve
   * a key of its own for the "new" contact, and it would be pinned as a first
   * sight — no key-change warning, ever. Kept, a re-added contact whose key is
   * the one we knew opens silently, and one whose key is NOT is shown as
   * changed, which is exactly what it is. Only an account that is really gone
   * (`forgetPeer`, on a purge) loses its pin.
   *
   * Announced after the commit (`peer_trust_forgotten`): the contact is over,
   * and one re-added later is refreshed from scratch
   * (`SenderTrustRefresher.forget`) — against the pin above.
   */
  async endVerification(peerUserId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM peer_verifications WHERE peer_user_id = ?`, [peerUserId]);
    tx.emit("peer_trust_forgotten", { userId: peerUserId });
  }
}

/**
 * Everything about one peer — pin, roster and verification. For an account
 * that no longer exists (a vanish purge) and for nothing else: a peer who is
 * merely no longer a contact keeps the pin (`endVerification`).
 *
 * Announced like `endVerification`: what was concluded from the roster goes
 * with it (`SenderTrustRefresher.forget`).
 */
export async function forgetPeer(peerUserId: string, tx: Tx): Promise<void> {
  await tx.execute(`DELETE FROM peer_verifications WHERE peer_user_id = ?`, [peerUserId]);
  await tx.execute(`DELETE FROM peer_rosters WHERE peer_user_id = ?`, [peerUserId]);
  await tx.execute(`DELETE FROM peer_account_identities WHERE peer_user_id = ?`, [peerUserId]);
  // The chain's memory of revoked ids goes with the chain it was drawn from.
  await tx.execute(`DELETE FROM roster_revoked_ids WHERE user_id = ?`, [peerUserId]);
  tx.emit("peer_trust_forgotten", { userId: peerUserId });
}

/**
 * A purge on the server's word, of an account whose contact record is still open: the verification ends — nothing says "Verified" of it any more — and the pin and the
 * roster stay, hidden from every reader but the vanish judge (`NOT_PURGED`), for the account's
 * own signed vanish to be judged by. `forgetPeer` deletes them once that erase runs, or the
 * contact closes (the boot's re-purge).
 * MUTATION: `forgetPeer` here — the verified notice that follows is unverifiable for good.
 */
export async function hidePurgedPeer(peerUserId: string, tx: Tx): Promise<void> {
  await tx.execute(`DELETE FROM peer_verifications WHERE peer_user_id = ?`, [peerUserId]);
  tx.emit("peer_trust_forgotten", { userId: peerUserId });
}
