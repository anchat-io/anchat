/**
 * This device is listed by its account and has lapsed — for now.
 *
 * WHY A BANNER, NOT A SCREEN
 *
 * The state is not final. A primary that went unused revives in the next
 * present session once every other device has lapsed too; a companion is
 * recorded lapsed — and gets the full screen — by its own next present pass.
 * Either way the way out runs through `OwnDeviceMaintenance`, which runs only
 * while nothing covers the app. A covering screen here would keep this phone
 * inactive for good. So the app stays usable, says why nothing is sent, and
 * the writes wait in the outbox instead of failing one by one.
 */

import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "@/ui/theme";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { inactiveCopy } from "@/features/settings/services/ownDeviceText";

export function InactiveDeviceBanner(): React.JSX.Element | null {
  const standing = useThisDeviceStanding();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  if (standing?.kind !== "inactive") return null;
  return (
    <View
      pointerEvents="none"
      accessibilityRole="alert"
      style={[
        styles.banner,
        {
          top: insets.top,
          backgroundColor: theme.colors.background,
          borderColor: theme.colors.error,
        },
      ]}
    >
      <Text style={[styles.text, { color: theme.colors.text }]}>
        {inactiveCopy(standing.role, standing.othersValid)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    position: "absolute",
    left: 12,
    right: 12,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  text: { fontSize: 13, lineHeight: 18 },
});
