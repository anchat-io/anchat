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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WalletChain } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { useTierRefreshTick } from "@/features/subscription/hooks/useTierRefreshTick";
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
  // The latest load, and the latest tier re-ask, apart: an older one that settles later is not
  // applied, and a re-ask never leaves a load's "loading" standing.
  const latestLoad = useRef(0);
  const latestTiers = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++latestLoad.current;
    if (!userId) {
      setHeld({ rows: [], tiers: new Map() });
      // A load still in flight for the account that left no longer ends the loading.
      // MUTATION: left standing — the sheet stays on "loading" after a sign-out mid-load.
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const infra = getLocalFirstInfra();
      const rows = await loadFriendRows(infra.db, userId);
      const tiers = await subscriptionService.resolveTiersForUsers(rows);
      if (mine === latestLoad.current) setHeld({ rows, tiers });
    } catch (err) {
      logger.warn("wallet.share_friends_load_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (mine === latestLoad.current) setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The share audience filters by tier: the friends' tiers are asked again when one may have
  // changed or the device starts to act (a read before that knew no other account's tier).
  // Only the tiers, quietly: the friend rows are what they were, and the sheet does not show
  // "loading" for a friend's avatar or presence moving.
  // MUTATION: asked only on focus and pull — opened at launch, the list keeps no paid friend.
  // MUTATION: the whole refresh on the tick — every friend's row change flickers the sheet.
  const friendIds = useMemo(() => held.rows.map(r => r.user_id), [held.rows]);
  const tierTick = useTierRefreshTick(friendIds);
  const rowsNow = useRef(held.rows);
  rowsNow.current = held.rows;
  useEffect(() => {
    if (tierTick === 0) return;
    const rows = rowsNow.current;
    if (rows.length === 0) return;
    const mine = ++latestTiers.current;
    void subscriptionService.resolveTiersForUsers(rows).then(
      tiers => {
        // Applied to the rows it was asked for only: a load that landed meanwhile is newer.
        if (mine === latestTiers.current) setHeld(h => (h.rows === rows ? { rows, tiers } : h));
      },
      err =>
        logger.warn("wallet.share_friends_tiers_failed", {
          err: err instanceof Error ? err.message : String(err),
        }),
    );
  }, [tierTick]);

  const friendsFor = useCallback(
    (chain: WalletChain): FriendWallet[] =>
      shareAudience(held.rows, held.tiers, chain).map(toShareFriend),
    [held],
  );

  // Two facts an empty list must not merge: no friends at all, or none whose
  // tier can use the chain (the picker says which).
  return { friendsFor, hasFriends: held.rows.length > 0, loading, refresh };
}
