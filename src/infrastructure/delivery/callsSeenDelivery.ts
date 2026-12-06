/**
 * The applier of `calls.seen` (an own device saw the account's missed calls,
 * `missedCallsSeen.ts`), registered beside the contacts' (its row is `dm.control`, planned by
 * the contacts' planner, `contactDelivery.ts`).
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { applyMissedCallsSeen, type ApplyMissedCallsSeenDeps } from "@/calling/missedCallsSeen";
import type { DmRegistrar, OpenedDmEvent } from "./interfaces";
import { controlFields } from "./contactDelivery";

export function registerCallsSeenDelivery(reg: DmRegistrar, deps: ApplyMissedCallsSeenDeps): void {
  reg.registerDmEvent("calls.seen", {
    apply: async (e: OpenedDmEvent, tx: Tx) => {
      const outcome = await applyMissedCallsSeen({ ...e, body: controlFields(e.body) }, tx, deps);
      if (outcome === "malformed") logger.warn("dm_event.malformed", { type: e.type });
      else if (outcome === "not-own") logger.warn("dm_event.not_permitted", { type: e.type });
      else logger.info("call.missed_seen_elsewhere", { outcome });
    },
  });
}
