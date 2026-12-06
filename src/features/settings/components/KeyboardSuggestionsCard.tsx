/**
 * Settings row for "Keyboard suggestions": one
 * setting for the whole app, on this device, both platforms, OFF by default. Off,
 * AnChat asks the keyboard for no autocorrect, no suggestion bar and no learning
 * from what is typed. On, the keyboard works as it normally does and may learn
 * words from what is typed; turning it on says so first. The recovery words ignore
 * it, and on iPhone keyboards from other makers stay refused either way.
 */

import React, { useCallback } from "react";
import { Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import { SettingsCard } from "@/ui/SettingsCard";
import {
  setKeyboardSuggestionsAllowed,
  useKeyboardSuggestionsAllowed,
} from "@/ui/PrivateTextInput";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizeError } from "@/shared/errorMessages";
import { requestSuggestionsChange } from "../keyboardSuggestions";

const INFO_DESCRIPTION =
  "Lets your keyboard correct and suggest words in AnChat. Off by default: AnChat then asks the keyboard to show no suggestions and to learn nothing from what you type. With it on, the keyboard may learn words from what you type, and keep them outside AnChat's protection." +
  (Platform.OS === "ios"
    ? " On iPhone, AnChat cannot prevent that separately. Keyboards from other makers are never allowed in AnChat, on or off."
    : // Gboard ignores Android's "no suggestions" request in ordinary text fields
      // (the Seeker); it does honour "learn nothing".
      " Some keyboards, such as Gboard, still show suggestions from their own built-in dictionary when this is off; they learn nothing from AnChat (Gboard shows its incognito icon).") +
  " Your recovery words stay private either way.";

export function KeyboardSuggestionsCard() {
  const allowed = useKeyboardSuggestionsAllowed();

  const store = useCallback((next: boolean) => {
    try {
      setKeyboardSuggestionsAllowed(next);
    } catch (err) {
      // The switch shows the stored value, which did not change: say so, or the
      // owner believes the keyboard is private (or open) when it is not.
      logger.error("keyboard.suggestions_setting_not_stored", err, { allowed: next });
      showAlert(
        "Couldn't save",
        formatUserError(
          humanizeError(err, {
            message: "Couldn't save that change. Try again.",
            code: "PRIV-005",
            retryable: true,
          }),
        ),
      );
    }
  }, []);

  const onToggle = useCallback(
    (next: boolean) => requestSuggestionsChange(next, { alert: showAlert, store }),
    [store],
  );

  return (
    <SettingsCard
      icon="keyboard"
      label="Keyboard suggestions"
      infoDescription={INFO_DESCRIPTION}
      toggleValue={allowed}
      onToggle={onToggle}
      compact
    />
  );
}
