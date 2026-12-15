/**
 * useFriendWallets — recipient candidates for the send-crypto flow.
 *
 * The friend SET and display info come from the local DB (accepted DIRECT
 * chats, `loadFriendRows`); each friend's addresses are the ones that friend's
 * device gave this account: a `wallets.want` deposit asks a
 * contact, the answer replaces the contact's rows of `wallets` and records that
 * it answered (`contactWallets.ts`), and this hook reads both and re-reads on
 * `wallets_changed` and on a friend row landing (`friendWalletsReader.ts`). Every friend carries what its answer was (`walletShare`),
 * which decides whom to ask; the send pickers list those with an address on the
 * send's chain (`friendsOnChain`).
 *
 * Reading is local. Asking is a deposit per contact, so it is bounded where it
 * is decided (`askContactsForWallets`): a contact that answered is never asked
 * again (its owner's device announces a change), an unanswered one at most once
 * a day. The hook asks on mount (a new contact) and on `ask` (the user's pull);
 * `refresh` (a tab focus, a confirmed transfer) only reads.
 */

import { useState, useCallback, useEffect, useRef } from "react";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { askContactsForWallets } from "@/core/use-cases/wallets/contactWallets";
import { doorClockMin, type RecipientStanding } from "@/core/use-cases/wallets/recipientStanding";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { loadFriendWallets, type FriendWalletRow, type WalletShare } from "./friendRows";
import {
  askWhenRelationsWired,
  watchFriendWallets,
  type FriendWalletsWatch,
} from "./friendWalletsReader";
import { peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

/** How a friend is named on a send screen: the confirmed handle, else the name they set. */
export function friendLabel(f: Pick<FriendWallet, "handle" | "displayName">): string {
  return f.handle || f.displayName || "Friend";
}

export interface FriendWallet {
  userId: string;
  username: string;
  /**
   * The friend's `@handle` once the server confirmed it, else
   * "". A claim inside a profile is not a handle, and a payment screen must not
   * label an address with a name its owner merely wrote.
   */
  handle: string;
  displayName: string;
  profilePictureUrl: string | null;
  /** Decryption key for a custom (encrypted) avatar — null for public/none.
   *  The picker passes this to UserAvatar so custom avatars actually render. */
  avatarEncryptionKey: string | null;
  /** True when profilePictureUrl is a user-uploaded custom avatar (drives
   *  UserAvatar's isUserAvatar raw-key decryption path). */
  isCustomAvatar: boolean;
  conversationId: string;
  /**
   * Published addresses keyed by chain_type (SOL, ETH, BTC) — paid friends only.
   * The only addresses a friend carries: a send uses the one on its chain
   * (sendRecipient.ts), never another.
   */
  addresses: Record<string, string>;
  /**
   * What the friend's device answered (`friendRows.WalletShare`). Absent on the
   * share list (`useWalletShareFriends`), which is about YOUR address and never
   * reads theirs.
   */
  walletShare?: WalletShare;
  /**
   * Whether this friend may receive a send now (`recipientStanding.ts`). Absent on the share
   * list, which never sends. Only `confirmed` is offered (`friendsOnChain`).
   */
  standing?: RecipientStanding;
}

interface UseFriendWalletsReturn {
  friends: FriendWallet[];
  loading: boolean;
  error: string | null;
  /** Read what this device holds; asks nobody (a focus, a confirmed transfer). */
  refresh: () => Promise<void>;
  /** The user's pull: ask the contacts that owe an answer (bounded), then read. */
  ask: () => Promise<void>;
}

/** Ask the contacts that owe this device an answer; the answers land as `wallets_changed`. */
async function askContacts(infra: LocalFirstInfra): Promise<void> {
  const outcome = await askContactsForWallets({
    db: infra.db,
    outbox: infra.outboxRepo,
    doors: infra.relations.doors,
  });
  logger.info("friend_wallets.asked", { ...outcome });
}

export function useFriendWallets(userId: string | null): UseFriendWalletsReturn {
  const infra = useInfra();
  const [friends, setFriends] = useState<FriendWallet[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const watch = useRef<FriendWalletsWatch | null>(null);

  // The list, read on mount and again on every fact that changes it (`watchFriendWallets`).
  useEffect(() => {
    if (!userId || !infra) return;
    let lastCounts = "";
    const w = watchFriendWallets({
      emitter: infra.emitter,
      load: fresh => loadFriendWallets(infra.db, userId, { fresh, nowMin: doorClockMin() }),
      publish: rows => {
        const confirmed = rows.filter(r => r.standing === "confirmed").length;
        const counts = `${rows.length}/${confirmed}`;
        // Said when it changes, not on every read.
        if (counts !== lastCounts) {
          lastCounts = counts;
          logger.info("friend_wallets.read", {
            friends: rows.length,
            confirmed,
            unconfirmed: rows.length - confirmed,
          });
        }
        setError(null);
        setFriends(rows.map(toFriendWallet));
      },
      fail: err => {
        logger.error("friend_wallets.read_failed", err);
        setError(err instanceof Error ? err.message : "Failed to read friend wallets");
      },
      settled: () => setLoading(false),
    });
    watch.current = w;
    void w.read(false);
    return () => {
      w.dispose();
      if (watch.current === w) watch.current = null;
    };
  }, [userId, infra]);

  const read = useCallback(async (fresh: boolean) => {
    await watch.current?.read(fresh);
  }, []);

  // Reads only: a tab focus used to ask, a deposit per contact per visit (note 2).
  // Fresh: it answers a sheet opening or a transfer just confirmed.
  const refresh = useCallback(async () => {
    if (!userId) return;
    await read(true);
  }, [userId, read]);

  const ask = useCallback(async () => {
    if (!userId || !infra) return;
    setLoading(true);
    try {
      await askContacts(infra);
    } finally {
      await read(true);
    }
  }, [userId, infra, read]);

  // A contact this device never asked (a new friend) is asked when the wallet
  // opens, once the relations are wired (asked before, it failed relations-not-wired
  // and was never asked again); the use case asks nobody who answered or was asked
  // within the window.
  useEffect(() => {
    if (!userId || !infra) return;
    return askWhenRelationsWired({
      whenRelationsWired: infra.whenRelationsWired,
      ask: () => askContacts(infra),
      failed: (err: unknown) => {
        logger.warn("friend_wallets.ask_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });
  }, [userId, infra]);

  return { friends, loading, error, refresh, ask };
}

function toFriendWallet(fi: FriendWalletRow): FriendWallet {
  const ak = resolveUserAvatarInfo(fi);
  return {
    userId: fi.user_id,
    username: fi.username,
    handle: verifiedHandle(fi) ?? "",
    displayName: peerDisplayName(fi),
    profilePictureUrl: fi.profile_picture_url,
    avatarEncryptionKey: ak.encryptionKey ?? null,
    isCustomAvatar: ak.isCustom,
    conversationId: fi.conversation_id,
    addresses: fi.addresses,
    walletShare: fi.walletShare,
    standing: fi.standing,
  };
}
