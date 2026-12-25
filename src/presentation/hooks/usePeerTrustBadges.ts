/**
 * Verification badges for a list of contacts.
 *
 * ONE QUERY PER TABLE, NOT ONE PER ROW. A contact list asking each row for its
 * own trust state is the shape that makes a list slow, and it gets slower with
 * exactly the users who have the most contacts. The three tables are read in
 * three batched queries and joined in memory.
 *
 * NO CRYPTO ON THIS PATH AT ALL beyond a SHA-256 per verified contact. The
 * status compares the peer's pinned account key against the key the user
 * verified — see `derivePeerTrustStatus` for why that is exact rather than an
 * approximation of comparing safety numbers.
 *
 * ONLY MEANINGFUL BADGES ARE RETURNED. A contact with no verification is
 * absent from the map, and the row draws nothing. That is the common case, and
 * badging it would put a marker on nearly every row — which is how an
 * indicator becomes wallpaper and the one that matters gets skipped. The same
 * argument holds for the conversation banner.
 */

import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  derivePeerTrustStatus,
  peerTrustStaleTopic,
  peerTrustTopic,
  type PeerTrustStatus,
} from "@/data/crypto/v2/peerTrust";
import { refreshPeerTrustCoalesced } from "@/presentation/hooks/peerTrustRefreshGate";
import { logger } from "@/infrastructure/logger";

export type PeerTrustBadge = Extract<
  PeerTrustStatus,
  { kind: "verified" | "account-key-changed" | "roster-changed" }
>["kind"];

const EMPTY: ReadonlyMap<string, PeerTrustBadge> = new Map();

export function usePeerTrustBadges(
  peerUserIds: readonly string[],
): ReadonlyMap<string, PeerTrustBadge> {
  const [badges, setBadges] = useState<ReadonlyMap<string, PeerTrustBadge>>(EMPTY);
  // `load` catches up stale contacts and `refreshOne` ends by calling `load`.
  // The ref is what lets each keep a stable identity instead of recreating the
  // other on every change — the subscriptions below depend on that.
  const refreshOneRef = useRef<((peerUserId: string) => Promise<void>) | null>(null);
  // One catch-up attempt per (contact, announced version). `refreshOne` ends by
  // re-running `load`, so without this a fetch that fails — offline, gateway
  // down — leaves the row still behind and `load` asks again immediately, and
  // again. The key includes the version so a LATER announcement is a new
  // attempt rather than one suppressed by an earlier failure.
  const attemptedRef = useRef(new Set<string>());

  // A stable key, so a list that re-renders with an equal-but-new array does
  // not re-run the queries on every render.
  const idsKey = useMemo(() => [...peerUserIds].sort().join(","), [peerUserIds]);

  const load = useCallback(async () => {
    const ids = idsKey ? idsKey.split(",") : [];
    if (ids.length === 0) {
      setBadges(EMPTY);
      return;
    }
    try {
      const repo = getLocalFirstInfra().peerTrustRepo;
      const [verifications, anchors, rosters] = await Promise.all([
        repo.findVerificationsFor(ids),
        repo.findAccountIdentitiesFor(ids),
        repo.findRostersFor(ids),
      ]);
      // Nobody verified: nothing to draw, and the roster parsing below is
      // skipped entirely.
      if (verifications.length === 0) {
        setBadges(EMPTY);
        return;
      }

      const anchorBy = new Map(anchors.map(a => [a.peer_user_id, a]));
      const rosterBy = new Map(rosters.map(r => [r.peer_user_id, r]));

      // Announcements this device received while nothing was mounted to hear
      // them. The badge below is computed from the roster we HAVE, so a peer
      // whose cache is behind would draw a stale tick until something happened
      // to refresh it — which, before the version was recorded, was "until the
      // user opened that contact". Fetch those now.
      //
      // Still not polling: this fires only for peers the server actually said
      // had moved, only for the rows on screen, and each fetch clears its own
      // trigger by bringing `roster_version` level with `announced_version`.
      const behind = rosters.filter(r => r.announced_version > r.roster_version);

      const next = new Map<string, PeerTrustBadge>();
      for (const v of verifications) {
        const anchor = anchorBy.get(v.peer_user_id);
        const rosterRow = rosterBy.get(v.peer_user_id);
        if (!anchor || !rosterRow) continue;
        const { status } = derivePeerTrustStatus({
          current: {
            peerAccountPublicKey: anchor.account_public_key,
            roster: parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig),
          },
          verified: {
            peerAccountPublicKey: v.peer_account_public_key,
            rcValue: v.rc_value,
            rcRosterVersion: v.rc_roster_version,
            verifiedAt: v.verified_at,
            seenRcValue: v.seen_rc_value ?? null,
          },
        });
        if (
          status.kind === "verified" ||
          status.kind === "account-key-changed" ||
          status.kind === "roster-changed"
        ) {
          next.set(v.peer_user_id, status.kind);
        }
      }
      setBadges(next);

      // After painting, never before: the list shows what is known now and
      // corrects itself when each fetch lands, rather than holding the render
      // for a round trip per stale contact.
      const verified = new Set(verifications.map(v => v.peer_user_id));
      // The other half of the pair with `peerTrust.announced`, and deliberately
      // quiet: only the contacts whose cache this list knows to be behind. A
      // row per contact on every paint is a lot of log for a question that is
      // interesting in one case, and the normal case — nothing behind — is
      // exactly the one worth saying nothing about.
      if (behind.length > 0) {
        logger.info("peerTrust.badges_behind", {
          rows: behind.map(r => ({
            peer: r.peer_user_id,
            have: r.roster_version,
            announced: r.announced_version,
            verified: verified.has(r.peer_user_id),
          })),
        });
      }
      for (const r of behind) {
        const attempt = `${r.peer_user_id}:${r.announced_version}`;
        if (!verified.has(r.peer_user_id) || attemptedRef.current.has(attempt)) continue;
        attemptedRef.current.add(attempt);
        void refreshOneRef.current?.(r.peer_user_id);
      }
    } catch (err) {
      // Reported, not swallowed. A badge is decoration on a list that must
      // still render; the failure is visible in the log rather than blanking
      // the contacts.
      logger.warn("peerTrust.badges_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setBadges(EMPTY);
    }
  }, [idsKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshOne = useCallback(
    async (peerUserId: string) => {
      try {
        // Shared with usePeerTrust — see peerTrustRefreshGate. `load()` below
        // still runs for every caller, so a joined fetch updates this list too.
        await refreshPeerTrustCoalesced(peerUserId);
      } catch (err) {
        // Not served to this account: not a failure, and said as
        // what it is.
        if (err instanceof NoSharedConversationError) {
          logger.info("peerTrust.badge_not_shared", { peerUserId, reason: err.reason });
          await load();
          return;
        }
        // A badge that failed to refresh is a stale badge, not a broken list.
        // Reported so a repeated failure is visible rather than inferred.
        logger.warn("peerTrust.badge_refresh_failed", {
          peerUserId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await load();
    },
    [load],
  );
  refreshOneRef.current = refreshOne;

  // Re-read on any peer's trust change. The topics are per peer, so this
  // subscribes to each id in view rather than to a global firehose.
  const liveInfra = useInfra();
  useEffect(() => {
    if (!idsKey || !liveInfra) return;
    const ids = idsKey.split(",");
    const offs: Array<() => void> = [];
    const emitter = liveInfra.emitter;
    // How many contacts this list is actually watching: a list that subscribed
    // to nothing and one that was never woken look the same on screen.
    logger.info("peerTrust.badges_watching", { peers: ids.length });
    for (const id of ids) {
      offs.push(emitter.on(peerTrustTopic(id), () => void load()));
      // The server said this contact's roster moved. Fetch it, then re-read —
      // this keeps the friends list honest without polling every contact, and
      // it only runs for rows actually on screen.
      offs.push(
        emitter.on(peerTrustStaleTopic(id), () => {
          // A refresh can refuse by name (no relation, no open door, the relations
          // not built yet): said, never an unhandled rejection.
          refreshOne(id).catch(err =>
            logger.warn("peerTrust.badge_refresh_failed", {
              error: err instanceof Error ? err.name : String(err),
            }),
          );
        }),
      );
    }
    return () => offs.forEach(off => off());
  }, [idsKey, load, liveInfra]);

  return badges;
}
