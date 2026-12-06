/**
 * Settings row for "Link previews": whether this phone
 * makes a preview of a link in a message being written. ON by default.
 *
 * Making one means this phone fetching the linked page while the text is still
 * being typed, before anything is sent, from this phone's own address — the
 * site learns it was linked, even if the message is never sent. Off, nothing is
 * fetched and no preview is sent (`linkPreviewSetting.ts`). One setting for this
 * phone, beside the keyboard's: it is about what this phone contacts.
 */

import React, { useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { SettingsCard } from "@/ui/SettingsCard";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizeError } from "@/shared/errorMessages";
import { useLinkPreviewsEnabled } from "@/features/chats/services/linkPreviewSetting";

const INFO_DESCRIPTION =
  "Shows a preview card for a link in a message you are writing, and sends it with the message. To make it, this phone opens the linked page while you type — before you send — so that site sees your address and that its page was linked, even if you never send the message. Turn this off and AnChat opens no linked page and sends no preview. Previews in messages you receive are made by their sender: AnChat never opens a page for them.";

export function LinkPreviewsCard() {
  const { enabled, setEnabled } = useLinkPreviewsEnabled();

  const onToggle = useCallback(
    (next: boolean) => {
      setEnabled(next).catch((err: unknown) => {
        // The switch shows what is stored: say so, or the person believes the
        // phone stopped (or started) opening linked pages when it did not.
        logger.error("linkPreview.setting_not_stored", err, { enabled: next });
        showAlert(
          "Couldn't save",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't save that change. Try again.",
              code: "PRIV-006",
              retryable: true,
            }),
          ),
        );
      });
    },
    [setEnabled],
  );

  return (
    <SettingsCard
      icon="link"
      label="Link previews"
      infoDescription={INFO_DESCRIPTION}
      toggleValue={enabled === true}
      onToggle={onToggle}
      toggleDisabled={enabled === null}
      compact
    />
  );
}
