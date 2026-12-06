/**
 * The appliers of a file's fetch-cap want and answer (`capsWant.ts`),
 * registered beside the contacts' (their rows are `dm.control`, planned by the
 * contacts' planner, `contactDelivery.ts`).
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { applyCaps, applyCapsWant } from "@/core/use-cases/attachments/capsWant";
import type { DmRegistrar, OpenedControlFields, OpenedDmEvent } from "./interfaces";
import { controlFields } from "./contactDelivery";

export interface AttachmentCapsDeliveryDeps {
  selfUserId: string;
  attachmentRepo: Pick<AttachmentRepository, "setFetchCaps">;
}

const withFields = (e: OpenedDmEvent): OpenedControlFields => ({
  ...e,
  body: controlFields(e.body),
});

export function registerAttachmentCapsDelivery(
  reg: DmRegistrar,
  deps: AttachmentCapsDeliveryDeps,
): void {
  reg.registerDmEvent("attachment.caps-want", {
    apply: async (e: OpenedDmEvent, tx: Tx) => {
      const outcome = await applyCapsWant(withFields(e), tx, deps);
      if (outcome === "malformed") logger.warn("dm_event.malformed", { type: e.type });
      else if (outcome !== "wanted") {
        logger.warn("dm_event.not_permitted", { type: e.type, why: outcome });
      } else logger.info("attachment.caps_wanted", {});
    },
  });
  reg.registerDmEvent("attachment.caps", {
    apply: async (e: OpenedDmEvent, tx: Tx) => {
      const outcome = await applyCaps(withFields(e), tx, deps);
      if (outcome === "malformed") logger.warn("dm_event.malformed", { type: e.type });
      else if (outcome === "not-the-author") {
        logger.warn("dm_event.not_permitted", { type: e.type, why: outcome });
      } else logger.info("attachment.caps_stored", {});
    },
  });
}
