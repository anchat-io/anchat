/**
 * Where a private group's sender key asks for a co-member's roster: the ONE rule, used by
 * the composition root and held by the end-to-end spec
 * (`tests/specs/private-group-e2e.test.ts`).
 *
 * A key recipient this device holds no roster for is asked for once the send's transaction
 * committed. A co-member this device holds no door from (not a contact, no box opened yet) is
 * reached through the GROUP: its reach pass opens the box the co-member put for this account,
 * proves its door (`door.keys` under the `I_acct` the log records) and so records its roster,
 * which re-hands the key (`PEER_ROSTER_ADVANCED`). The relation road (`relationOf`: a contact's
 * door, the account plane of a public group) answers `none` for such a co-member and names it to
 * nobody: asking it was a dead end on phones (`key_trust_ask_failed … no-relation`
 * on every send, B and C never exchanged a key). What the group does not serve — a contact with
 * a live door, a group this device does not follow — goes by the relation road.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { AfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import type { GroupLogRuntime } from "./GroupLogRuntime";

export interface GroupKeyTrustDeps {
  afterCommit: AfterCommit;
  /**
   * The account's group-log runtime once it is wired (`whenGroupLogWired`), or null when its
   * start failed or the stack is closing. Awaited: a send right after a boot commits before the
   * log is attached, and its ask waits for it rather than taking another road.
   */
  runtime: () => Promise<Pick<GroupLogRuntime, "trustThroughLog"> | null>;
  /** The relation road for one user (`refreshPeerTrustCoalesced`). */
  relationRoad: (userId: string) => Promise<unknown>;
  /** One job beside the caller, its failure said by the runner. */
  run: (label: string, work: () => Promise<void>, onError: (err: unknown) => void) => void;
}

export function groupKeyTrustWanted(
  deps: GroupKeyTrustDeps,
): (conversationId: string, userIds: readonly string[], tx: Tx) => void {
  return (conversationId, userIds, tx) =>
    deps.afterCommit(
      tx,
      async () => {
        // The group decides which co-members it serves; only what it leaves goes by the
        // relation road. Before the log is wired nothing is decided, so the ask waits for it
        // (every first send after a boot asked a co-member's contact door,
        // closed, and logged key_trust_ask_failed; the group's own road was never tried).
        // MUTATION: the relation road taken while unwired — a co-member's ask fails on every boot.
        const runtime = await deps.runtime();
        if (!runtime) {
          // The start failed or the stack is closing: said by name; the next send asks again.
          logger.info("groupCrypto.key_trust_reach_unwired", { conversationId });
          return;
        }
        let rest: readonly string[];
        try {
          rest = await runtime.trustThroughLog(conversationId, userIds);
        } catch (err) {
          // The reach pass failed (a lost answer, a refusal): said by name; the relation road
          // is not tried for co-members it does not serve. The next send asks again.
          logger.warn("groupCrypto.key_trust_reach_failed", {
            conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        for (const userId of rest) {
          deps.run(
            "group.key_trust_ask",
            async () => {
              await deps.relationRoad(userId);
            },
            err =>
              logger.warn("groupCrypto.key_trust_ask_failed", {
                conversationId,
                user: userId,
                error: err instanceof Error ? err.message : String(err),
              }),
          );
        }
      },
      "group.key_trust_ask",
    );
}
