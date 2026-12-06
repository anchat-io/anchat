/**
 * The applier of `call.ring-word` (another device of the account answered or declined a ring,
 * `ownRingWord.ts`), registered beside the contacts' (its row is `dm.control`, planned by the
 * contacts' planner, `contactDelivery.ts`).
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { applyOwnRingWord, type ApplyOwnRingWordDeps } from "@/calling/ownRingWord";
import type { DmRegistrar, OpenedDmEvent } from "./interfaces";
import { controlFields } from "./contactDelivery";

export function registerOwnRingWordDelivery(reg: DmRegistrar, deps: ApplyOwnRingWordDeps): void {
  reg.registerDmEvent("call.ring-word", {
    apply: async (e: OpenedDmEvent, tx: Tx) => {
      const outcome = await applyOwnRingWord({ ...e, body: controlFields(e.body) }, tx, deps);
      if (outcome === "malformed") logger.warn("dm_event.malformed", { type: e.type });
      else if (outcome === "not-own") logger.warn("dm_event.not_permitted", { type: e.type });
      else logger.info("call.ring_word_applied", {});
    },
  });
}
