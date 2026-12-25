/**
 * The key-change signal, shown where it can actually change a decision.
 *
 * DIRECTLY BELOW THE HEADER
 *
 * It sat above the composer for a while, on the argument that the key-change warning is
 * "verify before sending" and a strip by the input is in view at the moment of
 * sending. In practice it read as part of the composer — one more control in a
 * row of controls — which is the wrong register for a security notice, and it
 * put a warning about WHO YOU ARE TALKING TO at the opposite end of the screen
 * from the name of the person it is about.
 *
 * So it takes the slot every other conversation-level notice takes: floating
 * under the header, on the same material and the same 22pt radius as the room
 * slider and the pinned-message banner, so a reader recognises it as a
 * statement about this conversation rather than about this message.
 *
 * SILENT WHEN NOTHING CHANGED. It renders only for the two key-change states,
 * and never for "unverified" — nagging people who have simply not verified yet
 * is how a security banner becomes wallpaper, and the account number is
 * deliberately stable so that when this DOES appear it means something.
 *
 * DIRECT MESSAGES ONLY. A group's membership is attested by the group-state
 * commitment, which is not built; showing a pairwise number beside a
 * group would suggest a guarantee that does not exist there yet.
 */

import React from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { usePeerTrust } from "@/presentation/hooks/usePeerTrust";
import { safetyBannerKind } from "../safetyBannerKind";

/**
 * What the banner occupies when it is showing, so whatever floats beneath it
 * can move down. Two absolutely-positioned notices cannot discover each other's
 * height at layout time — the screen computes both tops — so the height is a
 * constant here, beside the padding and type that determine it.
 */
export const SAFETY_BANNER_HEIGHT = 52;

interface Props {
  peerUserId: string | null | undefined;
  /** Absolute offset from the top of the screen, computed by the chat screen. */
  top: number;
  onPress: () => void;
}

/**
 * Whether the banner will render anything, for callers that must lay out
 * around it. Shares the one gate below rather than restating it: a second copy
 * of "is there a warning" would drift, and the failure mode is a notice
 * overlapping a pinned message.
 */
export function useSafetyNumberBannerVisible(peerUserId: string | null | undefined): boolean {
  const { trust } = usePeerTrust(peerUserId);
  if (!peerUserId) return false;
  // The same rule the banner draws by: the pinned message below moves exactly when it goes.
  // MUTATION: restated here — a seen device list leaves a gap above the pinned message.
  return safetyBannerKind(trust.status) !== null;
}

/** Matches ChatHeader / PinnedMessageBanner's three-way per-device material. */
function BannerSurface({ children }: { children: React.ReactNode }) {
  if (isLiquidGlassAvailable()) {
    return (
      <GlassView style={styles.surface} glassEffectStyle="regular" isInteractive>
        {children}
      </GlassView>
    );
  }
  if (Platform.OS === "android") {
    return <View style={[styles.surface, styles.surfaceAndroid]}>{children}</View>;
  }
  return (
    <BlurView intensity={80} tint="dark" style={[styles.surface, styles.surfaceBlur]}>
      {children}
    </BlurView>
  );
}

export function SafetyNumberBanner({ peerUserId, top, onPress }: Props) {
  const { theme } = useTheme();
  const { trust } = usePeerTrust(peerUserId);

  if (!peerUserId) return null;

  const kind = safetyBannerKind(trust.status);
  const copy =
    kind === "key-changed"
      ? {
          tint: theme.colors.error,
          title: "Safety number changed",
          body: "Verify before sending anything sensitive.",
        }
      : kind === "new-device"
        ? {
            tint: theme.colors.warning,
            title: "New device on this contact",
            body: "Their identity is unchanged. Tap to confirm.",
          }
        : null;

  if (!copy) return null;

  return (
    <View style={[styles.container, { top }]} pointerEvents="box-none">
      <BannerSurface>
        <Pressable
          style={styles.row}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={`${copy.title}. ${copy.body}`}
        >
          <View style={styles.edgeSlot}>
            <IconSymbol name="shield.fill" size={18} color={copy.tint} />
          </View>
          <View style={styles.body}>
            <Text numberOfLines={1} style={[styles.title, { color: copy.tint }]}>
              {copy.title}
            </Text>
            <Text numberOfLines={1} style={[styles.preview, { color: theme.colors.text }]}>
              {copy.body}
            </Text>
          </View>
          <View style={styles.edgeSlot}>
            <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
          </View>
        </Pressable>
      </BannerSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    // 12 = the same paddingHorizontal the header, room slider and pinned banner
    // use, so every floating element lines up as one column.
    position: "absolute",
    left: 0,
    right: 0,
    // Above the pinned banner's 9: when both are showing they are stacked, not
    // overlapping, but a warning is never the one that loses a z-fight.
    zIndex: 10,
    paddingHorizontal: 12,
  },
  surface: {
    borderRadius: 22,
    overflow: "hidden",
  },
  surfaceAndroid: {
    backgroundColor: "rgba(40, 40, 40, 0.95)",
  },
  surfaceBlur: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  row: {
    flexDirection: "row",
    // The shield at the left edge and the chevron at the right edge, the text centred
    // between them: the banner reads as a row you can open, with its
    // statement in the middle.
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 7,
  },
  edgeSlot: {
    // 48 = the chat header's side buttons (ChatHeader.styles headerGlassButton), and the
    // banner's container keeps the header's 12 of padding: the shield sits under the back
    // arrow and the chevron under the avatar, on the same vertical lines.
    width: 48,
    alignItems: "center",
  },
  body: {
    // Stretched between the icon and the chevron, its text centred, so the two
    // glyphs sit at the edges whatever the text's length.
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 12,
    fontWeight: "700",
    textAlign: "center",
  },
  preview: {
    fontSize: 13,
    marginTop: 1,
    textAlign: "center",
  },
});
