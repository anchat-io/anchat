/**
 * Settings row for keyboard dictation: one
 * setting for the whole app, on this device, OFF by default, because dictated
 * speech can be sent to the keyboard maker's servers.
 *
 * Android: AnChat decides. Off, every field asks the keyboard to hide its
 * microphone (modules/anchat-private-keyboard). iOS has no public API for that,
 * so the row says where the choice is made instead of offering a switch that
 * would change nothing: it says the steps, then opens Settings on AnChat's page
 * through the public API (keyboardSettings.ts — no private URL).
 */

import React, { useCallback } from "react";
import { Linking, Pressable, StyleSheet, Text } from "react-native";
import { showAlert } from "@/shared/alert";
import { SettingsCard } from "@/ui/SettingsCard";
import { useTheme } from "@/ui/theme";
import { setDictationAllowed, useDictationControl } from "@/ui/PrivateTextInput";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizeError } from "@/shared/errorMessages";
import {
  KEYBOARD_SETTINGS_PATH,
  KEYBOARD_SETTINGS_STEPS,
  openKeyboardSettings,
} from "../keyboardSettings";

const LABEL = "Keyboard dictation";

export function KeyboardDictationCard() {
  const control = useDictationControl();
  const { theme } = useTheme();

  // The steps first: iOS opens Settings on AnChat's own page, and the Keyboard
  // page is reached from the first page of Settings (no app can open it).
  const onOpenSettings = useCallback(() => {
    showAlert("Turn off dictation", KEYBOARD_SETTINGS_STEPS, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Open Settings",
        onPress: () => {
          openKeyboardSettings(Linking).catch((err: unknown) => {
            logger.error("keyboard.settings_url_open_failed", err);
            showAlert(
              "Couldn't open Settings",
              `Go to ${KEYBOARD_SETTINGS_PATH} and switch off Enable Dictation.`,
            );
          });
        },
      },
    ]);
  }, []);

  const onToggle = useCallback((next: boolean) => {
    try {
      setDictationAllowed(next);
    } catch (err) {
      // The switch shows the stored value, which did not change: say so, or the
      // owner believes the microphone is gone when it is not.
      logger.error("keyboard.dictation_setting_not_stored", err, { allowed: next });
      showAlert(
        "Couldn't save",
        formatUserError(
          humanizeError(err, {
            message: "Couldn't save that change. Try again.",
            code: "PRIV-004",
            retryable: true,
          }),
        ),
      );
    }
  }, []);

  if (control.by === "system") {
    return (
      <SettingsCard
        icon="mic.slash.fill"
        label={LABEL}
        description="On iPhone, dictation can only be turned off in the system settings"
        infoDescription={`AnChat cannot turn the keyboard's microphone off on iPhone: iOS gives apps no way to. To turn dictation off, go to ${KEYBOARD_SETTINGS_PATH} and switch off Enable Dictation. Dictation is separate from Keyboard suggestions.`}
        rightComponent={
          <Pressable
            onPress={onOpenSettings}
            accessibilityRole="button"
            accessibilityLabel="Open Settings"
            hitSlop={8}
            style={[styles.openButton, { borderColor: theme.colors.primary }]}
          >
            <Text style={[styles.openButtonText, { color: theme.colors.primary }]}>
              Open Settings
            </Text>
          </Pressable>
        }
        compact
      />
    );
  }

  return (
    <SettingsCard
      icon="mic.slash.fill"
      label={LABEL}
      infoDescription="Lets the keyboard's microphone type for you in AnChat. Off by default: what you dictate can be sent to the keyboard maker's servers to be turned into text. The recovery words never offer dictation, whatever this says. Dictation is separate from Keyboard suggestions."
      toggleValue={control.allowed}
      onToggle={onToggle}
      compact
    />
  );
}

const styles = StyleSheet.create({
  openButton: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  openButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
