/**
 * The notice on a device added to the account, while its sibling hands the account over. Drawn from `useOwnHandover`, whose states are each a
 * fact the device holds (never a timer):
 *
 *   - "Bringing your chats from <device>…" while the hand-over is owed;
 *   - "Waiting for <device> to come online" when nothing has come and the ask reached it;
 *   - nothing once the own root, the contacts' keys, the groups and the doors have landed.
 *
 * It says plainly what does not come over: the history of direct chats and private groups stays
 * on the old device; only public groups bring their history. It cannot be closed: it goes when
 * the hand-over has landed, and only then.
 */

import React, { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { OWN_HANDOVER_COPY } from "@/shared/ownHandoverCopy";
import type { OwnHandoverState } from "@/shared/ownHandoverState";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export function OwnHandoverNotice({ state }: { state: OwnHandoverState }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  if (state.kind !== "bringing" && state.kind !== "waiting") return null;
  const accent = theme.colors.primary;
  const title =
    state.kind === "waiting"
      ? OWN_HANDOVER_COPY.waiting(state.fromDeviceName)
      : OWN_HANDOVER_COPY.bringing(state.fromDeviceName);
  const detail =
    state.kind === "waiting"
      ? `${OWN_HANDOVER_COPY.waitingHint(state.fromDeviceName)} ${OWN_HANDOVER_COPY.detail}`
      : OWN_HANDOVER_COPY.detail;
  return (
    <View
      style={[styles.card, { backgroundColor: `${accent}1F`, borderColor: `${accent}66` }]}
      accessibilityRole="summary"
      accessibilityLabel={`${title} ${detail}`}
    >
      <View style={[styles.iconCircle, { backgroundColor: `${accent}33` }]}>
        <IconSymbol
          name={state.kind === "waiting" ? "phone.fill" : "arrow.down.circle"}
          size={16}
          color={accent}
        />
      </View>
      <View style={styles.text}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.detail}>{detail}</Text>
      </View>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    // The look of the cards above the Chats list (`ClosableCard`): the same margins, corners
    // and accent tint, without the X — this one goes by itself when the hand-over has landed.
    card: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      marginHorizontal: 12,
      marginVertical: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 12,
      borderWidth: 1,
    },
    iconCircle: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    text: {
      flex: 1,
      minWidth: 0,
    },
    title: {
      fontSize: 14,
      fontWeight: "700",
      marginBottom: 2,
      color: theme.colors.text,
    },
    detail: {
      fontSize: 12,
      lineHeight: 16,
      color: theme.colors.textSecondary,
    },
  });
