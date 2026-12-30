/**
 * Drain a contact's one-time prekey pool (the development build only).
 *
 * A test tool: testing the low-pool wake on a phone needs a pool pushed below its
 * low-water mark, and 81 first contacts (or about 21 calls) by hand is not a
 * test. A contact's keys are claimed through the contact's DOOR
 * (`door.keys` with `claim_prekeys`), the way a sender claims before a first
 * seal; the account plane's `prekeys.fetch` answers only a caller sharing a
 * server conversation, which a DM no longer is. So the drain runs from a SECOND
 * test account's app that holds an open door of the contact.
 *
 * What it does not do: open a session, judge a roster, cache a bundle or store
 * anything. Its one dependency is `claim` (`makeDoorPrekeyClaimOnly`, the
 * door read's lowest layer), which answers one fact per claim and keeps nothing.
 * The server spends a key at the CLAIM and owes the wake in that commit
 * (`oh.ClaimOneTimePrekey`, the premise), so a claim nobody follows is
 * precisely the shape being tested.
 *
 * One claim at a time, and the first refusal stops the run: it is shown, never
 * retried (a retry would hide the very limit the run may have found). The
 * door's claim budgets are such a limit: the message pool's per door
 * (`oh.DoorKeyClaimsPerHour`), the call pool's per door into each device's
 * mailbox (`oh.DoorCallKeyClaimsPerHour`), each a rolling hour. A run longer than
 * one stops at `RATE_LIMITED` `door_key_claim_budget` with its `retry_after`, and
 * the next run claims what is left.
 */

import pools from "@/data/crypto/v2/prekeyPools.json";
import { ENV } from "@/config/env";
import { RpcError } from "@/infrastructure/sync/types";
import type { DoorKeyPool } from "@/infrastructure/delivery/deliveryPorts";
import type { DoorClaimOnly } from "../devInfraTypes";

/** Both pools a door serves and claims from (`servedPools` in door-keys). */
export type DrainPool = DoorKeyPool;

/**
 * The claims that leave a FULL pool strictly below its low-water mark, the
 * comparison the server owes the wake on (`oh.PrekeyLowOwed`): target - k <
 * lowWater  <=>  k > target - lowWater. From prekeyPools.json, never a literal.
 */
export function fetchesToCrossLowWater(pool: DrainPool): number {
  const { target, lowWater } = pools[pool];
  return target - lowWater + 1;
}

export type DrainOutcome =
  /** Every requested claim spent a key. */
  | { kind: "done"; claimed: number }
  /** The server had no one-time prekey left to give: the pool is empty. */
  | { kind: "exhausted"; claimed: number }
  /** The server refused a claim; the run stopped there. */
  | {
      kind: "refused";
      claimed: number;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    }
  /** This phone holds no door of the contact it may read through. */
  | { kind: "no-door"; claimed: number }
  /** The device serves no bundle of the pool (the server's `not_published`). */
  | { kind: "not-published"; claimed: number; detail: string }
  | { kind: "cancelled"; claimed: number };

interface DrainInput {
  peerUserId: string;
  deviceId: string;
  pool: DrainPool;
  count: number;
}

interface DrainDeps {
  /** One claim through the contact's door; keeps nothing (`infra.doorPrekeyClaimOnly`). */
  claim: (peerUserId: string, deviceId: string, pool: DrainPool) => Promise<DoorClaimOnly>;
  /** Called after each claim that spent a key. */
  onProgress: (claimed: number, total: number) => void;
  signal?: AbortSignal;
}

export async function drainPrekeys(input: DrainInput, deps: DrainDeps): Promise<DrainOutcome> {
  if (!ENV.IS_DEVELOPMENT_VARIANT) {
    throw new Error("drainPrekeys: a test tool of the development build only");
  }
  if (!Number.isSafeInteger(input.count) || input.count < 1) {
    throw new Error(`drainPrekeys: count must be a positive integer, got ${input.count}`);
  }
  let claimed = 0;
  while (claimed < input.count) {
    if (deps.signal?.aborted) return { kind: "cancelled", claimed };
    let answer: DoorClaimOnly;
    try {
      answer = await deps.claim(input.peerUserId, input.deviceId, input.pool);
    } catch (err) {
      if (err instanceof RpcError) {
        return {
          kind: "refused",
          claimed,
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        };
      }
      throw err;
    }
    switch (answer.kind) {
      case "claimed":
        claimed += 1;
        deps.onProgress(claimed, input.count);
        break;
      case "exhausted":
        return { kind: "exhausted", claimed };
      case "no-open-door":
        return { kind: "no-door", claimed };
      case "not-published":
        return { kind: "not-published", claimed, detail: answer.detail };
    }
  }
  return { kind: "done", claimed };
}
