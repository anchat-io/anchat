/**
 * What the login screen says, once, after this device erased itself because
 * the account removed it. Held in memory only
 * (`removedDeviceNotice`): the erase left nothing on the phone that says an
 * account was here, and this must not be the exception. Dismissed, it is gone;
 * a restart forgets it.
 *
 * It is an overlay: a centred dialog over the whole screen, on the canonical
 * scrim, so it never takes layout space from the screen under it. Only OK (and
 * the Android back button, which means the same) closes it. A tap on the
 * backdrop does not: this is a warning that the recovery phrase may be in
 * someone else's hands, and it must be read, not brushed away by a stray touch.
 */

import React, { useMemo, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { LockAwareModal } from "@/ui/LockAwareModal";
import { ModalScrim } from "@/ui/ModalScrim";

import { removedDeviceNotice } from "@/state/stores/removedDeviceNotice";
import { REMOVED_DEVICE_COPY } from "./removedDeviceCopy";
import { useTheme } from "@/ui/theme";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export function RemovedDeviceNotice() {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const kind = useSyncExternalStore(
    removedDeviceNotice.subscribe,
    removedDeviceNotice.get,
    removedDeviceNotice.get,
  );
  const copy = REMOVED_DEVICE_COPY[kind ?? "removed"];

  return (
    <LockAwareModal
      visible={kind !== null}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={removedDeviceNotice.dismiss}
    >
      <View style={styles.overlay} accessibilityViewIsModal>
        <ModalScrim />
        <View style={styles.card} accessibilityRole="alert">
          <Text style={styles.title}>{copy.title}</Text>
          <Text style={styles.body}>{copy.body}</Text>
          {copy.warning !== null && <Text style={styles.warning}>{copy.warning}</Text>}
          <Pressable
            style={styles.button}
            onPress={removedDeviceNotice.dismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
          >
            <Text style={styles.buttonText}>OK</Text>
          </Pressable>
        </View>
      </View>
    </LockAwareModal>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 24,
    },
    card: {
      width: "100%",
      maxWidth: 420,
      padding: 16,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: theme.colors.error,
      backgroundColor: theme.colors.background,
      alignItems: "center",
    },
    title: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 8,
      textAlign: "center",
    },
    body: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      marginBottom: 12,
      textAlign: "center",
      lineHeight: 22,
    },
    warning: {
      fontSize: 14,
      color: theme.colors.error,
      marginBottom: 16,
      textAlign: "center",
      lineHeight: 20,
    },
    button: {
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 10,
      paddingHorizontal: 32,
      borderRadius: 24,
    },
    buttonText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
  });
