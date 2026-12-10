/**
 * The namespace refused this build or this device.
 *
 * AN UPDATE REQUIRED is a whole screen (the owner's design): the server
 * takes nothing from this build, so a banner over screens that no longer send or receive only
 * confused; it also sat over every screen's header. The screen says it in one line, that the
 * chats stay on this phone, and gives the button to the build's own store page:
 * the App Store or Google Play, from the build's configuration (`ENV.STORE_PAGE`). The APK has
 * none (it is updated from where it was installed), and neither does the development app: then
 * the screen says where to update instead of a button. The version, the build and the code
 * close it, for support.
 *
 * A DEVICE NOT VERIFIED stays a banner: it can pass again (a restart, a new attestation), and
 * the app still opens the user's own messages meanwhile. Only its button takes touches.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { useSyncExternalStore } from "react";
import { Image, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Application from "expo-application";

import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import { useTheme } from "@/ui/theme";
import { appRefusalStore, updatePageOf } from "@/state/stores/appRefusal";
import { appRefusalMessage, formatUserError } from "@/shared/errorMessages";

const MARK = require("@/assets/images/splash-icon.png");

function openStorePage(url: string): void {
  beginAppExcursion("browser");
  void Linking.openURL(url).catch(err =>
    logger.error("app_refusal.store_page_failed", err, { url }),
  );
}

export function AppRefusalBanner(): React.JSX.Element | null {
  const refusal = useSyncExternalStore(appRefusalStore.subscribe, appRefusalStore.get);
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  if (!refusal) return null;
  const updatePage = updatePageOf(refusal, ENV.STORE_PAGE);

  if (refusal === "APP_UPDATE_REQUIRED") {
    const { code } = appRefusalMessage(refusal);
    const version = `${Application.nativeApplicationVersion ?? "?"} (${Application.nativeBuildVersion ?? "?"})`;
    return (
      <View
        accessibilityRole="alert"
        style={[
          StyleSheet.absoluteFill,
          styles.screen,
          {
            backgroundColor: theme.colors.background,
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <Image source={MARK} style={styles.mark} accessibilityIgnoresInvertColors />
        <Text style={[styles.title, { color: theme.colors.text }]}>Update AnChat</Text>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
          This version is no longer supported. Update to keep sending and receiving messages.
        </Text>
        <Text style={[styles.safe, { color: theme.colors.primary }]}>
          Your chats stay safe on this phone.
        </Text>
        {updatePage ? (
          <Pressable
            accessibilityRole="link"
            style={[styles.button, { backgroundColor: theme.colors.primary }]}
            onPress={() => openStorePage(updatePage)}
          >
            <Text style={styles.buttonText}>Update AnChat</Text>
          </Pressable>
        ) : (
          <Text style={[styles.where, { color: theme.colors.text }]}>
            Update it from where you installed it.
          </Text>
        )}
        <Text style={[styles.small, { color: theme.colors.textSecondary }]}>
          Version {version} · {code}
        </Text>
      </View>
    );
  }

  return (
    <View
      pointerEvents="box-none"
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
      <View pointerEvents="none">
        <Text style={[styles.text, { color: theme.colors.text }]}>
          {formatUserError(appRefusalMessage(refusal))}
        </Text>
      </View>
      {updatePage && (
        <Pressable
          accessibilityRole="link"
          hitSlop={8}
          style={styles.bannerButton}
          onPress={() => openStorePage(updatePage)}
        >
          <Text style={[styles.bannerButtonText, { color: theme.colors.primary }]}>
            Update AnChat
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    zIndex: 1000,
    elevation: 1000,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 36,
  },
  mark: { width: 88, height: 88, marginBottom: 28 },
  title: { fontSize: 28, fontWeight: "700", marginBottom: 14, textAlign: "center" },
  body: { fontSize: 16, lineHeight: 23, textAlign: "center" },
  safe: { fontSize: 15, marginTop: 18, textAlign: "center" },
  button: {
    alignSelf: "stretch",
    marginTop: 40,
    height: 56,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: { color: "#000", fontSize: 18, fontWeight: "700" },
  where: { fontSize: 15, marginTop: 40, textAlign: "center" },
  small: { fontSize: 13, marginTop: 16, textAlign: "center" },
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
  bannerButton: { alignSelf: "flex-end", marginTop: 6, paddingVertical: 4 },
  bannerButtonText: { fontSize: 14, fontWeight: "600" },
});
