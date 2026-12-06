/**
 * useWalletShareFriends — the friends you can send YOUR address to, from the
 * Receive sheet's "Share to friend".
 *
 * Sharing your address needs nothing of theirs, so this list must not come from
 * useFriendWallets, which is built from friends' addresses. It used to be — and
 * once Wallet Cloak exists, a friend who cloaked themselves would vanish from the
 * list where you share YOUR address with them.
 *
 * Same friend set as useFriendWallets (accepted DIRECT chats, from the local
 * database). Who is listed depends on the chain whose address is shared
 * (`shareAudience`): the friends whose tier can use it, resolved the
 * same way the tier badges are. No addresses: the picker shows the confirmed
 * @handle instead.
 */

import { useCallback, useEffect, useState } from "react";
import type { WalletChain } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { logger } from "@/infrastructure/logger";
import type { FriendWallet } from "./useFriendWallets";
import { loadFriendRows, shareAudience, type FriendRow } from "./friendRows";
import { peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";

function toShareFriend(r: FriendRow): FriendWallet {
  const ak = resolveUserAvatarInfo(r);
  return {
    userId: r.user_id,
    username: r.username,
    handle: verifiedHandle(r) ?? "",
    displayName: peerDisplayName(r),
    profilePictureUrl: r.profile_picture_url,
    avatarEncryptionKey: ak.encryptionKey ?? null,
    isCustomAvatar: ak.isCustom,
    conversationId: r.conversation_id,
    addresses: {},
  };
}

/**
 * The Receive sheet's "Share to friend" list. Use it wherever you send YOUR OWN
 * address — never for picking a recipient's address, which is useFriendWallets.
 * Refresh it with the send list (focus, pull) so the two stay in step.
 * `friendsFor(chain)` is the list for an address of that chain.
 */
export function useWalletShareFriends(userId: string | null) {
  const [held, setHeld] = useState<{ rows: FriendRow[]; tiers: ReadonlyMap<string, Tier> }>({
    rows: [],
    tiers: new Map(),
  });
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!userId) {
      setHeld({ rows: [], tiers: new Map() });
      return;
    }
    setLoading(true);
    try {
      const infra = getLocalFirstInfra();
      const rows = await loadFriendRows(infra.db, userId);
      const tiers = await subscriptionService.resolveTiersForUsers(rows);
      setHeld({ rows, tiers });
    } catch (err) {
      logger.warn("wallet.share_friends_load_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const friendsFor = useCallback(
    (chain: WalletChain): FriendWallet[] =>
      shareAudience(held.rows, held.tiers, chain).map(toShareFriend),
    [held],
  );

  // Two facts an empty list must not merge: no friends at all, or none whose
  // tier can use the chain (the picker says which).
  return { friendsFor, hasFriends: held.rows.length > 0, loading, refresh };
}
