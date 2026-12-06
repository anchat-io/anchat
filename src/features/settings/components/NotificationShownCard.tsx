/**
 * Settings row "Show in notifications" (forensic finding F7): Name (the
 * default: who wrote and where in the title, never a message's text) or Nothing (the app's name and
 * a generic line, for every notification and an incoming call's screen). The phone's one setting,
 * stored natively (`anchat-notify`), because the notification composers read it before any
 * JavaScript runs. What the phone keeps of a notification is what it showed.
 */

import React, { useCallback, useState } from "react";
import { showAlert } from "@/shared/alert";
import { SettingsCard } from "@/ui/SettingsCard";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizeError } from "@/shared/errorMessages";
import { type NotificationShown } from "anchat-notify";
import { readShownSetting, storeShownSetting } from "@/infrastructure/notify/notificationShown";

export const NOTIFICATION_SHOWN_LABELS: Record<NotificationShown, string> = {
  name: "Name",
  nothing: "Nothing",
};

const INFO_DESCRIPTION =
  "What a notification shows of who wrote and where. Name: the person or the group, never what they wrote. Nothing: only “AnChat” and “New message”, on calls too. Your phone keeps what its notifications showed (their history, the lock screen, a paired watch), even after AnChat removes them.";

export function NotificationShownCard() {
  const [shown, setShown] = useState<NotificationShown>(() => readShownSetting("settings_row"));

  const store = useCallback((next: NotificationShown) => {
    try {
      setShown(storeShownSetting(next));
      logger.info("notify.shown_setting_changed", { shown: next });
    } catch (err) {
      // The row shows the stored value, which did not change: said, never a quiet nothing.
      logger.error("notify.shown_setting_not_stored", err, { shown: next });
      showAlert(
        "Couldn't save",
        formatUserError(
          humanizeError(err, {
            message: "Couldn't save that change. Try again.",
            code: "PRIV-007",
            retryable: true,
          }),
        ),
      );
    }
  }, []);

  const onPress = useCallback(() => {
    // The current choice is marked, so the picker says what holds now.
    const choice = (v: NotificationShown) =>
      v === shown ? `✓ ${NOTIFICATION_SHOWN_LABELS[v]}` : NOTIFICATION_SHOWN_LABELS[v];
    showAlert("Show in notifications", INFO_DESCRIPTION, [
      { text: choice("name"), onPress: () => store("name") },
      { text: choice("nothing"), onPress: () => store("nothing") },
      { text: "Cancel", style: "cancel" },
    ]);
  }, [store, shown]);

  return (
    <SettingsCard
      icon="eye.slash"
      label="Show in notifications"
      value={NOTIFICATION_SHOWN_LABELS[shown]}
      infoDescription={INFO_DESCRIPTION}
      showChevron
      onPress={onPress}
      compact
    />
  );
}
