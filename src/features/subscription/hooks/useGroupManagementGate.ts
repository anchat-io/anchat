/**
 * useGroupManagementGate — composite hook that decides whether the current
 * user is allowed to perform "modify" actions (rename / avatar / description /
 * members / rooms / settings) on a specific group.
 *
 * Aggregates:
 *   - the user's tier (active or grace, via useSubscription)
 *   - the conversation's public/private flag
 *   - the current member count
 *   - how many private groups the user already owns
 *
 * Admins are paid (FREE→ADMIN promotion is blocked at participant-promote), so
 * the only actor this gate ever soft-locks is a FREE OWNER whose group exceeds
 * the FREE limits (e.g. after a tier downgrade) — read-only until they upgrade.
 *
 * Returns `canManage` so consumers can show locked-state UI and short-circuit
 * action handlers. When false, callers should display `UpgradeRequiredModal`
 * with reason `"group-management"`.
 */

import { useEffect, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { Conversation } from "@/db/types";
import { canManageGroup } from "../gates";
import { useSubscription } from "./useSubscription";
import type { Tier } from "../types";

interface UseGroupManagementGateReturn {
  canManage: boolean;
  /** Snapshot of inputs — useful when callers want to debug or surface in UI. */
  reason: { tier: Tier; isPublic: boolean; memberCount: number; ownedPrivateCount: number };
  loading: boolean;
}

export function useGroupManagementGate(
  conversation: Conversation | null | undefined,
  userId: string | undefined,
): UseGroupManagementGateReturn {
  const { tier, tierKnown, loading: subscriptionLoading } = useSubscription(userId);
  const [memberCount, setMemberCount] = useState(0);
  const [ownedPrivateCount, setOwnedPrivateCount] = useState(0);
  // Start `true` so the very first render reports loading — prevents the
  // banner / locked affordances from flashing for VIP/PREMIUM users while
  // the tier and counts resolve (initial defaults are tier=FREE, counts=0,
  // which makes a public group look "over-limit" until the real data lands).
  const [countsLoading, setCountsLoading] = useState(true);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!userId || !conversation?.conversation_id) {
      setMemberCount(0);
      setOwnedPrivateCount(0);
      setCountsLoading(false);
      return;
    }
    let cancelled = false;
    setCountsLoading(true);
    (async () => {
      try {
        const infra = getLocalFirstInfra();
        const [memberRows, ownedRows] = await Promise.all([
          infra.db.getAll<{ count: number }>(
            // Count only OCCUPIED seats: ACCEPTED + not-left. PENDING invitees
            // who never joined must NOT consume a cap slot, and a re-invited
            // (still-PENDING) user must not double-count — otherwise a FREE
            // group walls out below 5 real members. Mirrors the
            // server's CountAcceptedMembers gate and listActive.
            `SELECT COUNT(*) AS count FROM conversation_participants
             WHERE conversation_id = ? AND left_at IS NULL AND acceptance_status = 'ACCEPTED'`,
            [conversation.conversation_id ?? ""],
          ),
          infra.db.getAll<{ count: number }>(
            // Count ONLY active private GROUPS the user owns. Without the
            // `conversation_type = 'GROUP'` filter, DIRECT conversations
            // (1-on-1 DMs) were counted as "private groups" — every DM
            // pushed FREE users over the PRIVATE_GROUP_LIMIT of 1, falsely
            // showing the locked banner on their very first real private
            // group. `deleted_at IS NULL` also drops tombstoned
            // groups from the cap.
            `SELECT COUNT(*) AS count FROM conversations
             WHERE created_by = ?
               AND conversation_type = 'GROUP'
               AND COALESCE(is_public, 0) = 0
               AND deleted_at IS NULL`,
            [userId],
          ),
        ]);
        if (cancelled || !isMountedRef.current) return;
        setMemberCount(Number(memberRows[0]?.count || 0));
        setOwnedPrivateCount(Number(ownedRows[0]?.count || 0));
      } catch (err) {
        console.warn("[useGroupManagementGate] count query failed:", err);
      } finally {
        if (isMountedRef.current && !cancelled) setCountsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, conversation?.conversation_id]);

  const isPublic = conversation?.is_public === 1;
  const canManage = canManageGroup(tier, {
    group: { is_public: isPublic ? 1 : 0 },
    groupMemberCount: memberCount,
    ownedPrivateGroupCount: ownedPrivateCount,
  });

  // Aggregate: still loading until both subscription tier + count queries resolve, and
  // until the tier is a stated one: the FREE placeholder of an unknown tier must not lock a
  // paying owner's group.
  const loading = subscriptionLoading || (!!userId && !tierKnown) || countsLoading;

  return {
    canManage,
    reason: { tier, isPublic, memberCount, ownedPrivateCount },
    loading,
  };
}
