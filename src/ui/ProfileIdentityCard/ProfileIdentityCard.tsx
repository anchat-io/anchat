/**
 * The identity card every profile shares: the avatar beside the
 * name and the handle line, a small
 * status line ("Verified", "Signed membership"), the pills, the bio, a footer, and
 * whatever the screen puts inside (PG-2's join button). The card's edge shines in
 * the accent (the tier colour), neutral without one.
 *
 * The card draws what it is given and decides nothing about a person: a peer's
 * name reaches it through `peerDisplayName` / `knownPeerName`, a handle through
 * `verifiedHandle`, chosen by the screen (`tests/specs/profile-directory-static.test.ts`).
 * Every avatar, name, handle, pill and bio is inside the `PrivacyShield` of its
 * kind, here, so no screen can forget one (`profile-card-privacy.test.ts`). A pill
 * is shielded as an image: its colour can name a tier or a role.
 *
 * With `scroll` (the shared values a parent `Animated.ScrollView` writes, see
 * `useProfileScroll`) the card rises more slowly than the page, shrinks a little
 * and fades, on the UI thread (`profileScroll.ts`), clipped to its own frame so it
 * never slides over the action bar under it. No shadow, ever.
 */

import React, { useCallback, type ReactNode } from "react";
import { StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { PrivacyShield } from "@/features/touchReveal";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { Pressable, reducedFade, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { cardScrollStyle } from "./profileScroll";
import type { ProfileScroll } from "./useProfileScroll";

export interface ProfileCardPill {
  key: string;
  label: string;
  icon?: IconSymbolName;
  /** The pill's colour (a tier, a role); the secondary text colour without one. */
  color?: string;
}

export interface ProfileCardStatusLine {
  icon: IconSymbolName;
  label: string;
  /** The theme's success colour without one. */
  color?: string;
  /** "A tap shows the full sentence". */
  onPress?: () => void;
  accessibilityHint?: string;
}

export interface ProfileIdentityCardProps {
  /** The avatar, drawn by the screen (`UserAvatar`, a group's picture). Shielded here. */
  avatar: ReactNode;
  /** The avatar's diameter, for the shield's cover; 68 by default. */
  avatarSize?: number;
  /** The avatar's corner radius (a group's rounded square); a circle (`avatarSize / 2`) by default. The shield clips to it. */
  avatarRadius?: number;
  /** Opens the avatar (the viewer). */
  onAvatarPress?: () => void;
  /** Drawn on the avatar inside its shield (the LIVE badge of a group with a live Space). */
  avatarBadge?: ReactNode;
  /** The name as the screen resolved it (`peerDisplayName`, a group's name, the own name). */
  name: string;
  /** Beside the name, inside its shield (the verified seal). */
  nameAdornment?: ReactNode;
  /** The handle line as the screen resolved it (`verifiedHandle(user)`, a group's `@slug`); none: no line. */
  handle?: string | null;
  /** A tap on the handle (copy it). Shows the copy mark. */
  onHandlePress?: () => void;
  /** The small line under the handle. */
  statusLine?: ProfileCardStatusLine | null;
  pills?: readonly ProfileCardPill[];
  bio?: string | null;
  /** The footer's start ("Joined March 2026", "24 members · 3 rooms"). Shielded as text. */
  footerStart?: string | null;
  /** The footer's end (the tier's name), in `accentColor`. Shielded as an image: it names a tier. */
  footerEnd?: string | null;
  /** The edge's colour (the tier); neutral when null. */
  accentColor?: string | null;
  /** Inside the card, under the bio (PG-2's join button and its line). */
  children?: ReactNode;
  /** The screen's scroll state (`useProfileScroll`), for the scroll effect; none: the card stays still. */
  scroll?: ProfileScroll;
  testID?: string;
}

const DEFAULT_AVATAR = 68;

export function ProfileIdentityCard({
  avatar,
  avatarSize = DEFAULT_AVATAR,
  avatarRadius,
  onAvatarPress,
  avatarBadge,
  name,
  nameAdornment,
  handle,
  onHandlePress,
  statusLine,
  pills,
  bio,
  footerStart,
  footerEnd,
  accentColor,
  children,
  scroll,
  testID,
}: ProfileIdentityCardProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  // The screen's card height when it scrolls (the compact title reads it), else our own.
  const ownHeight = useSharedValue(0);
  const height = scroll?.cardHeight ?? ownHeight;
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      height.value = e.nativeEvent.layout.height;
    },
    [height],
  );
  const scrollY = scroll?.scrollY;
  const scrollStyle = useAnimatedStyle(() => {
    if (!scrollY) return { opacity: 1, transform: [] };
    const s = cardScrollStyle(scrollY.value, height.value, reduced);
    // Reduced: the fade alone, and as the reduced fade (never a jump).
    return reduced
      ? { opacity: withTiming(s.opacity, reducedFade()), transform: [] }
      : { opacity: s.opacity, transform: s.transform };
  });

  const edge = accentColor ?? theme.colors.border;
  const statusColor = statusLine?.color ?? theme.colors.success;
  const radius = avatarRadius ?? avatarSize / 2;

  const avatarNode = (
    <PrivacyShield kind="avatar" coverBorderRadius={radius} clipChildren>
      <View style={{ width: avatarSize, height: avatarSize }}>
        {avatar}
        {avatarBadge}
      </View>
    </PrivacyShield>
  );

  return (
    // The card lags inside its own frame, clipped there: it never slides down over the
    // action bar laid out under it (a half-faded name between the buttons).
    <View testID={testID} onLayout={onLayout} style={styles.frame}>
      <Animated.View style={scrollStyle}>
        <LinearGradient
          colors={[edge, "transparent", "transparent", edge]}
          locations={[0, 0.4, 0.6, 1]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={styles.edge}
        >
          <View style={[styles.card, { backgroundColor: theme.colors.backgroundSecondary }]}>
            <View style={styles.top}>
              {onAvatarPress ? (
                <Pressable
                  onPress={onAvatarPress}
                  accessibilityRole="imagebutton"
                  accessibilityLabel="Open the picture"
                >
                  {avatarNode}
                </Pressable>
              ) : (
                avatarNode
              )}

              <View style={styles.identity}>
                <PrivacyShield kind="text">
                  <View style={styles.nameRow}>
                    <Text
                      style={[styles.name, { color: theme.colors.text }]}
                      numberOfLines={1}
                      accessibilityRole="header"
                    >
                      {name}
                    </Text>
                    {nameAdornment}
                  </View>
                </PrivacyShield>

                {handle ? (
                  <Pressable
                    feedback="opacity"
                    disabled={!onHandlePress}
                    onPress={onHandlePress}
                    hitSlop={8}
                    accessibilityRole={onHandlePress ? "button" : "text"}
                    accessibilityHint={onHandlePress ? "Copies it" : undefined}
                    style={styles.handleRow}
                  >
                    <PrivacyShield kind="text">
                      <Text
                        style={[styles.handle, { color: theme.colors.textSecondary }]}
                        numberOfLines={1}
                      >
                        {handle}
                      </Text>
                    </PrivacyShield>
                    {onHandlePress ? (
                      <IconSymbol
                        name="doc.on.doc"
                        size={13}
                        color={theme.colors.textSecondary}
                        style={styles.copyMark}
                      />
                    ) : null}
                  </Pressable>
                ) : null}

                {statusLine ? (
                  <Pressable
                    feedback="opacity"
                    disabled={!statusLine.onPress}
                    onPress={statusLine.onPress}
                    accessibilityRole={statusLine.onPress ? "button" : "text"}
                    accessibilityHint={statusLine.accessibilityHint}
                    style={[styles.status, { backgroundColor: `${statusColor}14` }]}
                  >
                    <IconSymbol name={statusLine.icon} size={12} color={statusColor} />
                    <Text style={[styles.statusText, { color: statusColor }]}>
                      {statusLine.label}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {pills && pills.length > 0 ? (
              <View style={styles.pills}>
                {pills.map(pill => {
                  const color = pill.color ?? theme.colors.textSecondary;
                  return (
                    <PrivacyShield key={pill.key} kind="avatar" coverBorderRadius={999}>
                      <View
                        style={[
                          styles.pill,
                          { backgroundColor: `${color}1F`, borderColor: `${color}55` },
                        ]}
                      >
                        {pill.icon ? <IconSymbol name={pill.icon} size={12} color={color} /> : null}
                        <Text style={[styles.pillText, { color: theme.colors.text }]}>
                          {pill.label}
                        </Text>
                      </View>
                    </PrivacyShield>
                  );
                })}
              </View>
            ) : null}

            {bio ? (
              <PrivacyShield kind="text">
                <Text style={[styles.bio, { color: theme.colors.text }]}>{bio}</Text>
              </PrivacyShield>
            ) : null}

            {children ? <View style={styles.inside}>{children}</View> : null}

            {footerStart || footerEnd ? (
              <View style={[styles.footer, { borderTopColor: theme.colors.border }]}>
                {footerStart ? (
                  <PrivacyShield kind="text">
                    <Text style={[styles.footerText, { color: theme.colors.textSecondary }]}>
                      {footerStart}
                    </Text>
                  </PrivacyShield>
                ) : (
                  <View />
                )}
                {footerEnd ? (
                  <PrivacyShield kind="avatar">
                    <Text
                      style={[
                        styles.footerText,
                        styles.footerEnd,
                        { color: accentColor ?? theme.colors.textSecondary },
                      ]}
                    >
                      {footerEnd}
                    </Text>
                  </PrivacyShield>
                ) : null}
              </View>
            ) : null}
          </View>
        </LinearGradient>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    overflow: "hidden",
  },
  // The 1-point gradient ring around the card: the card sits inside it.
  edge: {
    borderRadius: 23,
    padding: 1,
  },
  card: {
    borderRadius: 22,
    padding: 16,
  },
  top: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  identity: {
    flex: 1,
    minWidth: 0,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  name: {
    flexShrink: 1,
    fontSize: 20,
    fontWeight: "700",
  },
  handleRow: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    marginTop: 2,
  },
  handle: {
    fontSize: 14,
  },
  copyMark: {
    marginLeft: 4,
  },
  status: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    marginTop: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  statusText: {
    fontSize: 11,
    fontWeight: "600",
  },
  pills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 12,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  bio: {
    marginTop: 12,
    fontSize: 15,
    lineHeight: 21,
  },
  inside: {
    marginTop: 14,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 14,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderStyle: "dashed",
  },
  footerText: {
    fontSize: 12,
  },
  footerEnd: {
    fontWeight: "700",
  },
});
