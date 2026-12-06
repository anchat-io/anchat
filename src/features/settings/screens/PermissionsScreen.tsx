/**
 * Permissions Screen: what AnChat may do on this phone, one row per
 * permission, each with where it stands and the one thing to do about it: ask
 * (when the OS has not been asked yet) or go to the OS settings.
 */

import React, { useCallback, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme, type Theme } from "@/ui/theme";
import { CardWrapper, InnerGlassHeader } from "@/ui";
import { logger } from "@/infrastructure/logger";
import {
  PERMISSION_COPY,
  PERMISSION_KINDS,
  openPermissionSettings,
  request,
  usePermissionStatus,
  type PermissionKind,
  type PermissionStatus,
} from "@/infrastructure/permissions";

// Clears the absolute InnerGlassHeader (top:0) so the first card doesn't render
// under it; mirrors the other settings screens.
const HEADER_CLEARANCE = 72;

const STATUS_WORDS = {
  granted: "Allowed",
  undetermined: "Not asked yet",
  denied: "Turned off",
} as const;

type RowAction = "allow" | "open_settings";

/** Never asked → ask; anything else is the OS settings' to change. */
function actionFor(status: PermissionStatus): RowAction | null {
  if (status.state === "unavailable") return null;
  return status.state === "undetermined" ? "allow" : "open_settings";
}

function PermissionRow({ kind, theme }: { kind: PermissionKind; theme: Theme }) {
  const status = usePermissionStatus(kind);
  const [busy, setBusy] = useState(false);
  const styles = useMemo(() => createStyles(theme), [theme]);
  const copy = PERMISSION_COPY[kind];

  const act = useCallback(
    (action: RowAction) => {
      const run = action === "allow" ? request(kind) : openPermissionSettings(kind);
      setBusy(true);
      run
        .catch(err => logger.error("permissionsScreen.action_failed", { kind, err: String(err) }))
        .finally(() => setBusy(false));
    },
    [kind],
  );

  // A permission this platform does not have is not a row.
  if (status?.state === "unavailable") return null;
  const action = status ? actionFor(status) : null;
  const word = status ? STATUS_WORDS[status.state] : "";

  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={styles.label}>{copy.label}</Text>
        <Text style={styles.why}>{copy.why}</Text>
        <Text style={styles.status}>{word}</Text>
      </View>
      {action ? (
        <TouchableOpacity
          style={styles.button}
          onPress={() => act(action)}
          disabled={busy}
          activeOpacity={0.8}
        >
          <Text style={styles.buttonText}>
            {action === "allow" ? copy.allowLabel : "Open Settings"}
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export default function PermissionsScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader
          title="Permissions"
          onBackPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/(tabs)");
            }
          }}
        />
        <ScrollView
          contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
          showsVerticalScrollIndicator={false}
        >
          <CardWrapper style={styles.card}>
            {PERMISSION_KINDS.map(kind => (
              <PermissionRow key={kind} kind={kind} theme={theme} />
            ))}
          </CardWrapper>
        </ScrollView>
      </View>
    </>
  );
}

const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    content: { paddingHorizontal: 16, paddingBottom: 100 },
    card: { padding: 4 },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 14,
    },
    rowText: { flex: 1 },
    label: { fontSize: 16, fontWeight: "600", color: theme.colors.text },
    why: { fontSize: 13, lineHeight: 18, marginTop: 2, color: theme.colors.textSecondary },
    status: { fontSize: 13, marginTop: 4, color: theme.colors.textSecondary },
    button: {
      borderRadius: 10,
      paddingVertical: 9,
      paddingHorizontal: 14,
      backgroundColor: theme.colors.primary,
    },
    // Dark text on the coloured surface: never white on a coloured fill.
    buttonText: { fontSize: 14, fontWeight: "600", color: theme.colors.background },
  });
