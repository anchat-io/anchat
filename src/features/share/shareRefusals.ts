/**
 * What the person is told when a share could not be added whole.
 * Every refusal is a typed fact (`ShareRefusal`); the words are errorMessages.ts's
 * alone, and each reuses the message the pickers already show for the same fact
 * (a file over its tier's cap, a file that is gone or empty), so the same thing
 * reads the same wherever it is hit.
 */

import { AttachmentUnreadableError } from "@/shared/attachmentErrors";
import {
  fileTooLargeForTier,
  formatUserError,
  humanizeUploadError,
  shareTooManyFiles,
} from "@/shared/errorMessages";
import type { ShareRefusal } from "./takeSharedFiles";

/** One line per cause, in the order they were found. */
export function shareRefusalTexts(refusals: readonly ShareRefusal[]): string[] {
  return refusals.map(refusal => {
    switch (refusal.kind) {
      case "too_many":
        return formatUserError(shareTooManyFiles(refusal.count, refusal.limit));
      case "too_large":
        return formatUserError(fileTooLargeForTier(refusal.capBytes));
      case "unreadable":
        return formatUserError(humanizeUploadError(new AttachmentUnreadableError(refusal.why)));
    }
  });
}
