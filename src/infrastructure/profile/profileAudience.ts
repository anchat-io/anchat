/**
 * WHO MAY READ WHICH OF THIS ACCOUNT'S PROFILE BLOBS (the
 * audience table).
 *
 * The owner's device decides, from what it already holds — no server list
 * exists — which tier of its profile a recipient account is given:
 *
 *   full  accepted current DM, no block either way · co-member of a private
 *         group (a chain projected from signed links, reached through
 *         pair doors: `groupIntroductions.ts`) · the account the owner ASKED to talk to (the request must show
 *         who is asking)
 *   card  co-member of a public (archive) group only · an account the owner
 *         blocked, or that blocked the owner, while a group is still shared
 *   none  everyone else — above all an account that asked the owner and was not
 *         accepted, a pending invitee or a join requester (nothing flows to a
 *         requester until the owner accepts: the answer to a harvest, A7/A8)
 *
 * Two functions, because the table is two facts. `foldAudience` is pure: the
 * facts of every conversation two accounts share, and whether a block lies
 * between them, become one tier. `readAudience` is the SQL that collects those
 * facts from the local database, for every account at once or for one.
 *
 * ONE ANSWER PER ACCOUNT, THE HIGHEST A RELATION GIVES, with one exception that
 * is the point of a block: a block removes every DIRECT relation (a closed DM
 * grants nothing) and caps what a shared group gives at `card`.
 */
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import type { Tx } from "@/infrastructure/db";

/** One conversation two accounts share, as this device's rows say it. */
export interface AudienceFact {
  conversationId: string;
  conversationType: string;
  /** A public (archive) group or one of its rooms: its members are strangers to each other. */
  isPublic: boolean;
  createdBy: string;
  mine: { status: string | null; left: boolean };
  theirs: { status: string | null; left: boolean };
}

/**
 * The admins of the groups this account has asked to join and has not been answered by: the
 * server named them in its answer to the request (`profile_join_admins`). The requester is a
 * PENDING member there, so no shared-conversation fact above reaches them — the request is
 * itself the act that shows who is asking, to them alone and only while it is pending.
 */
const JOIN_ADMINS_SQL = `SELECT j.admin_user_id AS user_id, j.conversation_id AS conversation_id,
         c.is_public AS is_public, c.crypto_model AS crypto_model
    FROM profile_join_admins j
    JOIN conversation_participants me
      ON me.conversation_id = j.conversation_id AND me.user_id = ?
    JOIN conversations c ON c.conversation_id = j.conversation_id
   WHERE me.acceptance_status = 'PENDING' AND me.requested_by = me.user_id AND me.left_at IS NULL
     AND c.deleted_at IS NULL`;

/** Why an account is in the audience — the presence rule reads this, not the tier. */
export interface AudienceEntry {
  userId: string;
  tier: ProfileTier;
  /** An accepted, current DM with no block: where presence already travels. */
  acceptedDirect: boolean;
  /** The owner's own pending request to this account: a user act put it here. */
  askedByOwner: boolean;
  /**
   * A current, accepted co-member of a group or room the owner is in, with no block:
   * its WANT is answered at once, though nothing is mailed to it unasked.
   */
  coMember: boolean;
  blocked: boolean;
}

/**
 * A friend: an accepted DM, or an account the owner asked. Ghost Trail hides the owner from
 * everyone else, but a friend is still told the profile moved
 * (friends must see a new name, avatar or screenshot block live).
 */
export function isFriendEntry(entry: AudienceEntry): boolean {
  return entry.acceptedDirect || entry.askedByOwner;
}

const accepted = (status: string | null): boolean => status === null || status === "ACCEPTED";

/** The tier a set of shared conversations gives, or null when they give none. */
export function foldAudience(
  userId: string,
  facts: readonly AudienceFact[],
  blocked: boolean,
): AudienceEntry | null {
  const given: ProfileTier[] = [];
  let acceptedDirect = false;
  let askedByOwner = false;
  let coMember = false;
  const give = (tier: ProfileTier) => given.push(tier);

  for (const f of facts) {
    // The owner is not a member of it: it left, or it is only the recipient of
    // a DM request ("they asked me") or an invitee. Both give nothing until
    // the owner accepts.
    if (f.mine.left || !accepted(f.mine.status)) continue;
    if (f.theirs.left) continue;

    if (f.conversationType === "DIRECT") {
      if (blocked) continue; // a block closes a DM
      if (accepted(f.theirs.status)) {
        give(PROFILE_TIER_FULL);
        acceptedDirect = true;
      } else if (f.theirs.status === "PENDING" && f.createdBy !== userId) {
        // The owner created it and the other side has not accepted: the owner
        // asked them, and the request must show who is asking.
        give(PROFILE_TIER_FULL);
        askedByOwner = true;
      }
      continue;
    }

    // A group or a room: the other side must be a member too. A pending
    // invitee or join requester gets nothing until the owner's group accepts.
    if (!accepted(f.theirs.status)) continue;
    if (blocked) give(PROFILE_TIER_CARD);
    else {
      give(f.isPublic ? PROFILE_TIER_CARD : PROFILE_TIER_FULL);
      coMember = true;
    }
  }

  if (given.length === 0) return null;
  // full (1) outranks card (2): a lower number is the higher tier.
  const tier = given.includes(PROFILE_TIER_FULL) ? PROFILE_TIER_FULL : PROFILE_TIER_CARD;
  return { userId, tier, acceptedDirect, askedByOwner, coMember, blocked };
}

interface FactRow {
  other_user_id: string;
  conversation_id: string;
  conversation_type: string;
  is_public: number;
  crypto_model: string | null;
  created_by: string;
  my_status: string | null;
  my_left: number;
  their_status: string | null;
  their_left: number;
}

/**
 * Every shared conversation of every other account — or of one. A closed
 * conversation (deleted, or not ACTIVE) is no relation.
 */
const FACTS_SQL = `SELECT them.user_id AS other_user_id,
         c.conversation_id AS conversation_id, c.conversation_type AS conversation_type,
         c.is_public AS is_public, c.crypto_model AS crypto_model, c.created_by AS created_by,
         me.acceptance_status AS my_status, (me.left_at IS NOT NULL) AS my_left,
         them.acceptance_status AS their_status, (them.left_at IS NOT NULL) AS their_left
    FROM conversation_participants me
    JOIN conversation_participants them
      ON them.conversation_id = me.conversation_id AND them.user_id != me.user_id
    JOIN conversations c ON c.conversation_id = me.conversation_id
   WHERE me.user_id = ?
     AND c.deleted_at IS NULL
     AND (c.status IS NULL OR c.status = 'ACTIVE'
          -- A DM REQUEST is a conversation in PENDING_ACCEPTANCE until the recipient accepts
          -- (the server writes it so, conversation-create-direct): it is exactly the relation
          -- "I asked them", which shows who is asking. Filtered out as "not ACTIVE" it gave
          -- the audience nothing and the recipient saw "Unknown".
          OR (c.conversation_type = 'DIRECT' AND c.status = 'PENDING_ACCEPTANCE'))`;

const BLOCKS_SQL = `SELECT blocker_user_id, blocked_user_id FROM user_blocks
   WHERE blocker_user_id = ? OR blocked_user_id = ?`;

interface ReadDb {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/**
 * The audience of `selfUserId`, one entry per account that is given anything.
 * Pass `only` to read one account's. Inside a transaction pass its `tx`.
 */
export async function readAudience(
  db: ReadDb | Tx,
  selfUserId: string,
  only?: readonly string[],
): Promise<Map<string, AudienceEntry>> {
  const rows = await db.getAll<FactRow>(FACTS_SQL, [selfUserId]);
  const blocks = await db.getAll<{ blocker_user_id: string; blocked_user_id: string }>(BLOCKS_SQL, [
    selfUserId,
    selfUserId,
  ]);
  const blockedWith = new Set<string>();
  for (const b of blocks) {
    blockedWith.add(b.blocker_user_id === selfUserId ? b.blocked_user_id : b.blocker_user_id);
  }
  const wanted = only ? new Set(only) : null;
  const byUser = new Map<string, AudienceFact[]>();
  for (const r of rows) {
    if (wanted && !wanted.has(r.other_user_id)) continue;
    const list = byUser.get(r.other_user_id) ?? [];
    list.push({
      conversationId: r.conversation_id,
      conversationType: r.conversation_type,
      isPublic: r.is_public === 1 || r.crypto_model === "archive",
      createdBy: r.created_by,
      mine: { status: r.my_status, left: r.my_left === 1 },
      theirs: { status: r.their_status, left: r.their_left === 1 },
    });
    byUser.set(r.other_user_id, list);
  }
  const out = new Map<string, AudienceEntry>();
  for (const [userId, facts] of byUser) {
    const entry = foldAudience(userId, facts, blockedWith.has(userId));
    if (entry) out.set(userId, entry);
  }
  // The admins a pending join request asked: a card for a public group, the full
  // profile for a private one. A block between the two gives them nothing; and an admin who is
  // also a contact keeps the higher tier of the two relations.
  const asked = await db.getAll<{
    user_id: string;
    conversation_id: string;
    is_public: number;
    crypto_model: string | null;
  }>(JOIN_ADMINS_SQL, [selfUserId]);
  for (const a of asked) {
    if (wanted && !wanted.has(a.user_id)) continue;
    if (blockedWith.has(a.user_id)) continue;
    const tier =
      a.is_public === 1 || a.crypto_model === "archive" ? PROFILE_TIER_CARD : PROFILE_TIER_FULL;
    const held = out.get(a.user_id);
    out.set(a.user_id, {
      userId: a.user_id,
      tier: held && held.tier < tier ? held.tier : tier,
      acceptedDirect: held?.acceptedDirect ?? false,
      // The request was the act that shows who is asking: the grant goes out unasked.
      askedByOwner: true,
      coMember: held?.coMember ?? false,
      blocked: false,
    });
  }
  return out;
}

/**
 * Whether a block lies between this account and ANY current co-member of one
 * conversation, in either direction this device's rows know of: the same block
 * facts `readAudience` folds (`BLOCKS_SQL`), asked of one group. A private
 * group's slot is one sealed object for every member, so one such co-member
 * decides the tier the whole slot carries (`ProfileDistribution.slotProfile`).
 *
 * A participant that has not left counts, accepted or not: an invitee that is
 * not a reader yet lowers nothing it could read, and one that became a reader a
 * moment ago is already counted.
 */
export async function blockInsideConversation(
  db: ReadDb | Tx,
  selfUserId: string,
  conversationId: string,
): Promise<boolean> {
  const rows = await db.getAll<{ user_id: string }>(
    `SELECT p.user_id AS user_id
       FROM conversation_participants p
       JOIN user_blocks b
         ON (b.blocker_user_id = ? AND b.blocked_user_id = p.user_id)
         OR (b.blocked_user_id = ? AND b.blocker_user_id = p.user_id)
      WHERE p.conversation_id = ? AND p.user_id != ? AND p.left_at IS NULL
      LIMIT 1`,
    [selfUserId, selfUserId, conversationId, selfUserId],
  );
  return rows.length > 0;
}

/** Whether the owner has blocked this account (the owner's act: the eager rotation's reason). */
export async function blockedByOwner(
  db: ReadDb | Tx,
  selfUserId: string,
): Promise<ReadonlySet<string>> {
  const rows = await db.getAll<{ blocked_user_id: string }>(
    `SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ?`,
    [selfUserId],
  );
  return new Set(rows.map(r => r.blocked_user_id));
}
