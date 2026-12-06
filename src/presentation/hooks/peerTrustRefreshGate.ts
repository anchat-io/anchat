/**
 * One roster read per burst, per contact — on the road the contact's relation
 * names (`keysByRelation.ts`).
 *
 * A `roster.changed` for a contact emits `peerTrustStaleTopic(peer)`, and every
 * screen showing that contact reacts by refreshing. Two things make that fan out
 * badly:
 *
 *  - A catch-up page applies its whole batch in ONE transaction, so N events for
 *    the same peer produce N emits in a single post-commit flush.
 *  - `usePeerTrust` and `usePeerTrustBadges` both subscribe, so each emit is two
 *    refreshes.
 *
 * Seventeen replayed events cost ~30 `roster.fetch` calls for one contact at
 * ~1.4s each, every one of them answering `roster: "unchanged"` — measured on
 * device, and visible as a four-second first paint.
 *
 * The emitter's own replay coalescing does not cover this: it opens only for a
 * page of at least `REPLAY_COALESCE_THRESHOLD` events (the burst above was 17),
 * and it exists to stop the UI flashing through history, not to bound network
 * calls. Relying on it here would make correctness depend on a page size.
 *
 * So the fetch is gated where the fetch is. Callers that arrive while one is in
 * flight join it and receive the same verdict; a signal that arrives DURING a
 * fetch schedules exactly one more run afterwards, because that fetch may have
 * been issued before the change it is meant to observe. Each caller still does
 * its OWN local re-read after — the gate coalesces the network round-trip, never
 * the caller's view of the result.
 */
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { committedReadRelationOf } from "@/infrastructure/delivery/planeOf";
import { RelationsNotWiredError } from "@/infrastructure/delivery/relationsRuntime";
import { rosterRefreshByRelation } from "@/infrastructure/delivery/keysByRelation";
import {
  refreshPeerTrust,
  type RefreshPeerTrustResult,
} from "@/core/use-cases/peerTrust/refreshPeerTrust";

const inFlight = new Map<string, Promise<RefreshPeerTrustResult>>();
const rerun = new Set<string>();

async function runRefresh(peerUserId: string): Promise<RefreshPeerTrustResult> {
  const infra = getLocalFirstInfra();
  // By the peer's relation: a group co-member's chain from
  // `roster.chain`, a contact's through its door, an unrelated account's not
  // asked at all. Every screen and sender that refreshes a peer comes through
  // this gate, so none of them names a contact or a stranger to the server.
  // The relation is read from what is committed: a refresh is often asked by the very commit
  // that made the relation, and "no relation" is final for whoever asked.
  const refresh = rosterRefreshByRelation({
    selfUserId: infra.selfUserId(),
    readRelationOf: committedReadRelationOf,
    account: id =>
      refreshPeerTrust(
        { peerUserId: id, nowIso: new Date().toISOString() },
        {
          db: infra.db,
          rpc: infra.rpc,
          peerTrust: infra.peerTrustRepo,
          sessions: infra.ratchetSessionRepo,
          revokedIds: infra.rosterRevokedIdRepo,
          clock: infra.serverClock,
        },
      ),
    // The relations are built when the device is admitted; a contact's roster
    // read before then waits for them (a screen opens before the build ends)
    // instead of throwing out of the gate. Ended without them, it fails by name.
    // MUTATION: `infra.relations` read at once — it throws
    // `RelationsNotWiredError` before the build, into every subscriber.
    door: async id => {
      if (!(await infra.whenRelationsWired())) throw new RelationsNotWiredError();
      return infra.relations.rosterViaDoor(id);
    },
  });
  const result = await refresh(peerUserId);
  // Every outcome is recorded, including the ones that stored nothing. A
  // substituted anchor or an equivocating gateway is precisely the event this
  // subsystem exists to make visible, and it must be visible in the log as well
  // as on screen. One line per FETCH now, not one per subscriber.
  logger.info("peerTrust.refresh", { peerUserId, ...result });
  return result;
}

/** Refresh one contact's trust state, coalescing concurrent requests. */
export function refreshPeerTrustCoalesced(peerUserId: string): Promise<RefreshPeerTrustResult> {
  const existing = inFlight.get(peerUserId);
  if (existing) {
    rerun.add(peerUserId);
    return existing;
  }
  const run = (async () => {
    try {
      let result: RefreshPeerTrustResult;
      do {
        // Cleared BEFORE the call, so a signal arriving during it is seen.
        rerun.delete(peerUserId);
        result = await runRefresh(peerUserId);
      } while (rerun.has(peerUserId));
      return result;
    } finally {
      // Both cleared together: a throw must not leave the peer permanently
      // gated, and it must not leave a stale re-run armed for the next burst.
      inFlight.delete(peerUserId);
      rerun.delete(peerUserId);
    }
  })();
  inFlight.set(peerUserId, run);
  return run;
}

/** Test seam: drop all gate state between cases. */
export function __resetPeerTrustRefreshGate(): void {
  inFlight.clear();
  rerun.clear();
}
