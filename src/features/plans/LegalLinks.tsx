/**
 * The Terms of Use and the Privacy Policy, side by side under the Plans screen's
 * purchase area, in every build (App Store 3.1.2(c) asks a subscription screen
 * for both). Their addresses are `@/config/legalLinks`' alone.
 */
import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { LEGAL_LINKS } from "@/config/legalLinks";
import { logger } from "@/infrastructure/logger";
import { useTheme } from "@/ui/theme";

export function LegalLinks() {
  const { theme } = useTheme();
  return (
    <View style={styles.row}>
      {LEGAL_LINKS.map(link => (
        <Pressable
          key={link.url}
          accessibilityRole="link"
          onPress={() => {
            beginAppExcursion("browser");
            void Linking.openURL(link.url).catch(err =>
              logger.error("plans.legal_link_failed", err, { url: link.url }),
            );
          }}
        >
          <Text style={[styles.link, { color: theme.colors.textSecondary }]}>{link.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", justifyContent: "center", gap: 24 },
  link: { fontSize: 13, textDecorationLine: "underline" },
});
