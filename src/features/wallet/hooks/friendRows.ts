/**
 * Friends, as the wallet lists them.
 *
 * ONE query for both wallet lists — the send picker (useFriendWallets, which then
 * asks the server for addresses) and "Share to friend" (useWalletShareFriends,
 * which never needs an address) — so the two can never disagree about who is a
 * friend. Its own module, free of app infrastructure, so it runs on a real
 * database in tests.
 */

import type { LocalDb } from "@/infrastructure/db";
import { canUseWalletChain, type WalletChain } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import {
  recipientStandings,
  type HeldRecipient,
  type RecipientStanding,
} from "@/core/use-cases/wallets/recipientStanding";

export interface FriendRow {
  user_id: string;
  username: string;
  display_name: string;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  /** The username the handle check (verifyHandle) confirmed; the handle is drawn only while it equals `username`. */
  handle_verified_for: string | null;
  conversation_id: string;
}

/** Accepted DIRECT friends, one row each, with the chat between you. */
export async function loadFriendRows(
  db: Pick<LocalDb, "getAll">,
  userId: string,
): Promise<FriendRow[]> {
  const rows = await db.getAll<FriendRow>(
    `SELECT DISTINCT u.user_id, u.username, u.display_name, u.profile_picture_url,
            u.avatar_encryption_key, u.handle_verified_for, c.conversation_id
     FROM users u
     JOIN conversation_participants cp1
       ON cp1.user_id = u.user_id AND cp1.left_at IS NULL
     JOIN conversation_participants cp2
       ON cp2.conversation_id = cp1.conversation_id
      AND cp2.user_id = ? AND cp2.left_at IS NULL
     JOIN conversations c
       ON c.conversation_id = cp1.conversation_id
      AND c.conversation_type = 'DIRECT'
      AND (c.status IS NULL OR c.status = 'ACTIVE')
     WHERE u.user_id != ? AND u.is_active = 1
       AND (cp1.acceptance_status IS NULL OR cp1.acceptance_status = 'ACCEPTED')
       AND (cp2.acceptance_status IS NULL OR cp2.acceptance_status = 'ACCEPTED')
     ORDER BY u.display_name ASC`,
    [userId, userId],
  );
  // DISTINCT cannot collapse a friend you share two DIRECT chats with: the chat
  // id differs. The first one, in display-name order, is the one kept.
  const seen = new Set<string>();
  const friends: FriendRow[] = [];
  for (const r of rows) {
    if (!r.user_id || seen.has(r.user_id)) continue;
    seen.add(r.user_id);
    friends.push(r);
  }
  return friends;
}

/**
 * What a friend's device told this one about its wallet — three facts, never one
 * "no rows" (a list of friends who had answered read as "no
 * friends"):
 *   shared      it answered with addresses (at least one chain)
 *   none        it answered, and shows this account no address (Wallet Cloak,
 *               none held: the owner's reasons are not told, on purpose)
 *   unanswered  it never answered this device (asked, its phone not opened since)
 */
export type WalletShare = "shared" | "none" | "unanswered";

export interface FriendWalletRow extends FriendRow {
  /** Addresses keyed by chain_type (SOL, ETH, BTC), as the friend's answer gave them. */
  addresses: Record<string, string>;
  walletShare: WalletShare;
  /**
   * Whether the held answer may receive a send now (`recipientStanding.ts`): an open door from
   * the friend, in the relation the answer was given in. `unconfirmed` keeps the addresses
   * (a returning friend, a label, the lookalike check) but is never offered as a recipient.
   */
  standing: RecipientStanding;
}

/**
 * EVERY friend (`loadFriendRows`), each with the addresses its answer gave and
 * what that answer was. The send pickers keep those with an address on the
 * send's chain; the answer facts decide whom to ask.
 *
 * `fresh` reads through the write connection (`getAllFresh`): a read that answers
 * a change just committed (`wallets_changed`, a friend row landing, the Send sheet
 * opening) must see it, and the read connection lags the write stream (a friend whose address the device held was missing until a reload).
 */
export async function loadFriendWallets(
  db: Pick<LocalDb, "get" | "getAll" | "getFresh" | "getAllFresh">,
  userId: string,
  opts: { fresh?: boolean; nowMin: number },
): Promise<FriendWalletRow[]> {
  // MUTATION: `db` whatever `fresh` says — the read after a commit misses its row.
  const reader: Pick<LocalDb, "get" | "getAll"> = opts.fresh
    ? { get: db.getFresh.bind(db), getAll: db.getAllFresh.bind(db) }
    : db;
  return readFriendWallets(reader, userId, opts.nowMin);
}

async function readFriendWallets(
  db: Pick<LocalDb, "get" | "getAll">,
  userId: string,
  nowMin: number,
): Promise<FriendWalletRow[]> {
  const friends = await loadFriendRows(db, userId);
  if (friends.length === 0) return [];
  const ids = friends.map(f => f.user_id);
  const marks = ids.map(() => "?").join(", ");
  const rows = await db.getAll<{ user_id: string; chain_type: string; wallet_address: string }>(
    `SELECT user_id, chain_type, wallet_address FROM wallets
      WHERE user_id IN (${marks}) AND deleted_at IS NULL`,
    ids,
  );
  const answered = new Set(
    (
      await db.getAll<{ peer_user_id: string }>(
        `SELECT peer_user_id FROM wallet_asks
          WHERE peer_user_id IN (${marks}) AND answered_ms IS NOT NULL`,
        ids,
      )
    ).map(r => r.peer_user_id),
  );
  const addressesOf = new Map<string, Record<string, string>>();
  for (const r of rows) {
    const held = addressesOf.get(r.user_id) ?? {};
    held[r.chain_type] = r.wallet_address;
    addressesOf.set(r.user_id, held);
  }
  // Only a friend that holds an address can be a recipient: the others are not read.
  const holders = ids.filter(id => addressesOf.has(id));
  const standings = await recipientStandings(db, holders, nowMin);
  // MUTATION: built from the wallet rows (the old loop) — a friend with none is dropped.
  return friends.map(f => {
    const addresses = addressesOf.get(f.user_id) ?? {};
    const walletShare: WalletShare =
      Object.keys(addresses).length > 0
        ? "shared"
        : answered.has(f.user_id)
          ? "none"
          : "unanswered";
    const standing = standings.get(f.user_id) ?? "unconfirmed";
    return { ...f, addresses, walletShare, standing };
  });
}

/**
 * One friend's held answer as a send would use it now: its standing and addresses, read through
 * `via` (the write connection at confirm time, so an announce just stored is seen).
 */
export async function readHeldRecipient(
  via: Pick<LocalDb, "get" | "getAll">,
  peerUserId: string,
  nowMin: number,
): Promise<HeldRecipient> {
  const rows = await via.getAll<{ chain_type: string; wallet_address: string }>(
    `SELECT chain_type, wallet_address FROM wallets WHERE user_id = ? AND deleted_at IS NULL`,
    [peerUserId],
  );
  const addresses: Record<string, string> = {};
  for (const r of rows) addresses[r.chain_type] = r.wallet_address;
  const standing = (await recipientStandings(via, [peerUserId], nowMin)).get(peerUserId);
  return { standing: standing ?? "unconfirmed", addresses };
}

/**
 * The friends an address of `chain` is shared with:
 * those whose tier can use that chain (`canUseWalletChain`), so a Solana
 * address goes to Free friends too and an Ethereum, Base or Bitcoin address to
 * paid ones only. An unresolved tier counts as FREE.
 */
export function shareAudience<T extends { user_id: string }>(
  rows: readonly T[],
  tiers: ReadonlyMap<string, Tier>,
  chain: WalletChain,
): T[] {
  // MUTATION: `(tiers.get(r.user_id) ?? "FREE") !== "FREE"` (the old paid-only rule) — a Free friend vanishes from the Solana share.
  return rows.filter(r => canUseWalletChain(tiers.get(r.user_id) ?? "FREE", chain));
}
