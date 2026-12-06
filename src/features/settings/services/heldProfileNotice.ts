/**
 * A profile change saved while the account is suspended is kept on this phone and published at
 * the lift (`profile.publish` and `username.set` are held by `HELD_BY_SUSPENSION`).
 * The hero's line said so, but nothing said it at the moment of saving, so the change looked
 * lost. Every own-profile save asks this once its rows are written.
 *
 * A failed read of the suspension is logged by name and says nothing more: the save itself
 * succeeded, and the hero's line still tells.
 */
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { showAlert } from "@/shared/alert";
import {
  SUSPENDED_PROFILE_SAVED_TEXT,
  SUSPENDED_PROFILE_SAVED_TITLE,
} from "@/features/reports/suspensionText";

export async function tellIfProfileChangeHeld(userId: string): Promise<void> {
  try {
    const held = await getLocalFirstInfra().accountSuspensionRepo.held(userId);
    if (held) showAlert(SUSPENDED_PROFILE_SAVED_TITLE, SUSPENDED_PROFILE_SAVED_TEXT);
  } catch (err) {
    logger.error(
      "profile.held_notice_read_failed",
      err instanceof Error ? err : new Error(String(err)),
    );
  }
}
