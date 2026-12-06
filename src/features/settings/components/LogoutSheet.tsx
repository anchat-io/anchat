/**
 * The Log out sheet: today's words, each choice with
 * what it does under it, and Cancel. Its flow is `services/logoutSheet.ts`,
 * held by `useSettingsFlow`: a choice closes the sheet, and acts only once the
 * sheet is gone (`onClosed`). Android back, the scrim and a drag close it with
 * no choice.
 */
import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { IconSymbol } from "@/ui/IconSymbol";
import { Pressable, SheetModal } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { LOGOUT_SHEET_TEXT, type LogoutSheet as LogoutSheetFlow } from "../services/logoutSheet";

interface Props {
  sheet: LogoutSheetFlow & { visible: boolean };
}

export function LogoutSheet({ sheet }: Props) {
  const { theme } = useTheme();
  const error = theme.colors.error;
  return (
    <SheetModal
      visible={sheet.visible}
      onClose={sheet.dismiss}
      onClosed={sheet.closed}
      accessibilityLabel={LOGOUT_SHEET_TEXT.title}
    >
      <View style={styles.content} testID="logout-sheet">
        <Text style={[styles.title, { color: theme.colors.text }]} accessibilityRole="header">
          {LOGOUT_SHEET_TEXT.title}
        </Text>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
          {LOGOUT_SHEET_TEXT.body}
        </Text>

        <Pressable
          feedback="overlay"
          onPress={() => sheet.choose("logout")}
          accessibilityRole="button"
          accessibilityLabel={LOGOUT_SHEET_TEXT.logout}
          accessibilityHint={LOGOUT_SHEET_TEXT.logoutDetail}
          style={[styles.option, { borderColor: theme.colors.border }]}
        >
          <IconSymbol
            name="rectangle.portrait.and.arrow.right"
            size={20}
            color={theme.colors.text}
          />
          <View style={styles.optionText}>
            <Text style={[styles.optionTitle, { color: theme.colors.text }]}>
              {LOGOUT_SHEET_TEXT.logout}
            </Text>
            <Text style={[styles.optionDetail, { color: theme.colors.textSecondary }]}>
              {LOGOUT_SHEET_TEXT.logoutDetail}
            </Text>
          </View>
        </Pressable>

        <Pressable
          feedback="overlay"
          onPress={() => sheet.choose("forget")}
          accessibilityRole="button"
          accessibilityLabel={LOGOUT_SHEET_TEXT.forget}
          accessibilityHint={LOGOUT_SHEET_TEXT.forgetDetail}
          style={[styles.option, { borderColor: `${error}55`, backgroundColor: `${error}14` }]}
        >
          <IconSymbol name="trash" size={20} color={error} />
          <View style={styles.optionText}>
            <Text style={[styles.optionTitle, { color: error }]}>{LOGOUT_SHEET_TEXT.forget}</Text>
            <Text style={[styles.optionDetail, { color: theme.colors.textSecondary }]}>
              {LOGOUT_SHEET_TEXT.forgetDetail}
            </Text>
          </View>
        </Pressable>

        <Pressable
          feedback="opacity"
          onPress={sheet.dismiss}
          accessibilityRole="button"
          style={styles.cancel}
        >
          <Text style={[styles.cancelText, { color: theme.colors.textSecondary }]}>
            {LOGOUT_SHEET_TEXT.cancel}
          </Text>
        </Pressable>
      </View>
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 20,
    paddingTop: 4,
    gap: 10,
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 6,
  },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: 1,
  },
  optionText: {
    flex: 1,
  },
  optionTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  optionDetail: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 2,
  },
  cancel: {
    alignItems: "center",
    paddingVertical: 12,
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "600",
  },
});
