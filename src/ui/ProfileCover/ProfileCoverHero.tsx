/**
 * The top of a person's profile as a cover (the friend profile and the own one
 * on Settings): the
 * person's OWN avatar picture, enlarged and blurred, as a cover that fades into the
 * page (no new picture, no upload; with none, a gradient of the avatar's colours);
 * the avatar in a ring of the tier's colour on the cover's lower edge, on the left;
 * then, left-aligned, the name, "@handle · Tier", the bio, a small line, and
 * whatever the screen puts under it (its buttons, a profile state).
 *
 * The hero draws what it is given and decides nothing about a person: the name and
 * the handle come resolved by the screen (`peerDisplayName`, `verifiedHandle`, the
 * own row). Every picture (the cover IS the face), name, handle, tier and bio is
 * inside the `PrivacyShield` of its kind, here, so no screen can forget one
 * (`profile-card-privacy.test.ts`). The tier's name and the ring's colour name a
 * tier: the name is shielded as an image, and the screen hands a neutral accent
 * while Touch Reveal is on.
 *
 * A group's profile draws its picture the same way, as a rounded square
 * (`avatarShape="rounded"`), the ring and its shield following the corner.
 *
 * With `scroll` (`useProfileScroll`) the cover stretches on a pull and darkens and
 * lags on the way up (`coverScroll.ts`, UI thread), and the hero writes its height
 * into `scroll.cardHeight`, which the compact title in the bar reads. No shadow.
 */

import React, { useCallback, type ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { PrivacyShield } from "@/features/touchReveal";
import { IconSymbol } from "@/ui/IconSymbol";
import { Pressable, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import UserAvatar from "@/ui/UserAvatar/UserAvatar";
import type { ProfileScroll } from "@/ui/ProfileIdentityCard/useProfileScroll";
import { avatarCollapseStyle } from "@/ui/ProfileIdentityCard/titleAvatarScroll";
import { coverDim, coverTransform } from "./coverScroll";

/** What the avatar and the cover are drawn from: the props `UserAvatar` takes. */
export interface ProfileCoverSource {
  avatarUrl?: string | null;
  /** The name the initials and the placeholder colours come from. */
  displayName?: string;
  userId?: string;
  encryptionKey?: string;
  isUserAvatar?: boolean;
  /** The own picture chosen and not uploaded yet. */
  pendingFileUri?: string | null;
  /** A group's picture (its colours come from the name). */
  isGroupAvatar?: boolean;
}

export interface ProfileCoverHeroProps {
  source: ProfileCoverSource;
  /** The cover's height, from the top of the screen (the bar sits on it). */
  coverHeight: number;
  /** The avatar's diameter, ring excluded; `HERO_AVATAR_SIZE` by default. */
  avatarSize?: number;
  /**
   * "circle" (a person) or "rounded" (a group, `UserAvatar` variant "rounded", as groups
   * are drawn everywhere): the ring, its inset and the shield follow the avatar's corner.
   */
  avatarShape?: "circle" | "rounded";
  /**
   * The cover in this colour (the own profile's tier) instead of the
   * blurred picture; none: the picture.
   */
  coverColor?: string | null;
  /**
   * Without `coverColor`: the blurred picture (true, the friend profile) or the
   * page's plain black (false: the own profile of a Free account).
   */
  coverPicture?: boolean;
  /**
   * "start" (the friend profile), "center", or "avatar-center" (the own
   * profile in Settings: the avatar centred, the identity under it from the left).
   */
  align?: "start" | "center" | "avatar-center";
  /**
   * The avatar gathers itself into the bar's title as the page scrolls: over [0, to] it shrinks toward its top-left corner, and over [from, to]
   * it fades, while the title's own small avatar comes in. Reduced motion: it only
   * fades, at half way.
   */
  avatarCollapse?: { from: number; to: number; toSize: number };
  /**
   * The name and the lines under it stay while the avatar goes up into the bar (
   * the group info): only the avatar leaves. The friend profile lets them fold away with it.
   */
  keepIdentity?: boolean;
  /** Opens the avatar (the viewer). */
  onAvatarPress?: () => void;
  /** Drawn over the avatar inside its shield (the upload's spinner). */
  avatarOverlay?: ReactNode;
  /** The name as the screen resolved it. */
  name: string;
  /** Beside the name, inside its shield (the verified seal). */
  nameAdornment?: ReactNode;
  /** The handle as the screen resolved it (`verifiedHandle(user)`, the own handle); none: no handle. */
  handle?: string | null;
  /** A tap on the handle (copy it). Shows the copy mark. */
  onHandlePress?: () => void;
  /**
   * Under the name and the handle, before the bio (a group's @handle, its link and its
   * pills, each shielded by the screen that draws them).
   */
  underName?: ReactNode;
  /** A slot under the bio and meta (a group's badges: the bio reads before them). */
  underBio?: ReactNode;
  /** The tier's name after the handle, in `accentColor`; none for Free. */
  tierLabel?: string | null;
  /** The ring's and the tier name's colour; neutral when null. */
  accentColor?: string | null;
  bio?: string | null;
  /** The small line under the bio ("Joined March 2026"). Shielded as text. */
  meta?: string | null;
  /** Under the identity (the buttons, a profile state). */
  children?: ReactNode;
  scroll?: ProfileScroll;
  testID?: string;
}

/** The avatar on the cover's edge (96). */
export const HERO_AVATAR_SIZE = 96;
/** How much of the avatar (with its ring) sits on the cover. */
export const HERO_AVATAR_OVERLAP = 56;
/** The ring around the avatar, and the gap of page colour inside it. */
const RING = 3;
/** The avatar's whole height with its ring, at the default size. */
export const HERO_AVATAR_EXTENT = HERO_AVATAR_SIZE + RING * 4;
/** The own avatar in Settings: larger, centred. */
export const OWN_HERO_AVATAR_SIZE = 128;
/** The own avatar's whole height with its ring. */
export const OWN_HERO_AVATAR_EXTENT = OWN_HERO_AVATAR_SIZE + RING * 4;
/** The corner of a "rounded" avatar (`UserAvatar` variant "rounded"). */
export const HERO_ROUNDED_RADIUS = 10;
/** Above the cover, off screen at rest: what a pull down uncovers is still the cover. */
const PULL_ROOM = 400;
/** How much wider than the screen the blurred picture is (its blurred edge stays off it). */
const BLEED = 60;

/**
 * One layer of the identity as the page scrolls (Settings only): it
 * drifts up a little faster than the page, eases down in size and fades, a layer
 * with a `lead` a beat before the name, so the hero folds away in layers rather
 * than as one block. Reduced motion: it only fades.
 */
function identityLayer(scrollY: number, to: number, lead: number, reduced: boolean) {
  "worklet";
  const span = to * 1.2 * (1 - lead);
  const y = scrollY < 0 ? 0 : scrollY;
  const t = span <= 0 ? 1 : Math.min(1, y / span);
  const eased = t * t * (3 - 2 * t);
  if (reduced) return { opacity: 1 - eased };
  return {
    opacity: 1 - eased,
    transform: [{ translateY: -0.3 * y * (1 - 0.5 * eased) }, { scale: 1 - 0.1 * eased }],
  };
}

export function ProfileCoverHero({
  source,
  coverHeight,
  avatarSize = HERO_AVATAR_SIZE,
  avatarShape = "circle",
  align = "start",
  avatarCollapse,
  keepIdentity = false,
  coverColor = null,
  coverPicture = true,
  onAvatarPress,
  avatarOverlay,
  name,
  nameAdornment,
  handle,
  onHandlePress,
  underName,
  underBio,
  tierLabel,
  accentColor,
  bio,
  meta,
  children,
  scroll,
  testID,
}: ProfileCoverHeroProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const { width } = useWindowDimensions();
  const side = Math.max(width, coverHeight) + BLEED;

  const cardHeight = scroll?.cardHeight;
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      if (cardHeight) cardHeight.value = e.nativeEvent.layout.height;
    },
    [cardHeight],
  );
  const scrollY = scroll?.scrollY;
  const pictureStyle = useAnimatedStyle(() => ({
    transform: scrollY ? coverTransform(scrollY.value, side, reduced) : [],
  }));
  const collapseStyle = useAnimatedStyle(() => {
    if (!avatarCollapse || !scrollY) return {};
    const { from, to, toSize } = avatarCollapse;
    return avatarCollapseStyle(scrollY.value, from, to, avatarSize + RING * 4, toSize, reduced);
  });
  // The identity under the avatar follows it out: see `identityLayer`.
  const collapseTo = avatarCollapse && !keepIdentity ? avatarCollapse.to : 0;
  const nameLayerStyle = useAnimatedStyle(() =>
    collapseTo > 0 && scrollY ? identityLayer(scrollY.value, collapseTo, 0, reduced) : {},
  );
  const restLayerStyle = useAnimatedStyle(() =>
    collapseTo > 0 && scrollY ? identityLayer(scrollY.value, collapseTo, 0.3, reduced) : {},
  );
  const dimStyle = useAnimatedStyle(() => ({
    opacity: scrollY ? coverDim(scrollY.value, coverHeight) : 0,
  }));

  const ringSize = avatarSize + RING * 4;
  // Concentric corners: the avatar's, then the gap's (+ RING), then the ring's (+ 2 RING).
  const rounded = avatarShape === "rounded";
  const ringRadius = rounded ? HERO_ROUNDED_RADIUS + RING * 2 : ringSize / 2;
  const insetRadius = rounded ? HERO_ROUNDED_RADIUS + RING : (avatarSize + RING * 2) / 2;
  const centered = align === "center";
  const avatarCentered = centered || align === "avatar-center";
  const avatarNode = (
    <PrivacyShield kind="avatar" coverBorderRadius={ringRadius} clipChildren>
      <View style={{ width: ringSize, height: ringSize }}>
        {accentColor ? (
          <LinearGradient
            colors={[accentColor, `${accentColor}4D`, accentColor]}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={[styles.ring, { borderRadius: ringRadius }]}
          />
        ) : (
          <View
            style={[
              styles.ring,
              { borderRadius: ringRadius, backgroundColor: theme.colors.border },
            ]}
          />
        )}
        <View
          style={[
            styles.avatarInset,
            {
              margin: RING,
              padding: RING,
              borderRadius: insetRadius,
              backgroundColor: theme.colors.background,
            },
          ]}
        >
          <View style={{ width: avatarSize, height: avatarSize }}>
            <UserAvatar
              avatarUrl={source.avatarUrl}
              displayName={source.displayName}
              userId={source.userId}
              encryptionKey={source.encryptionKey}
              isUserAvatar={source.isUserAvatar}
              pendingFileUri={source.pendingFileUri}
              isGroupAvatar={source.isGroupAvatar}
              variant={rounded ? "rounded" : "circular"}
              size={avatarSize}
            />
            {avatarOverlay}
          </View>
        </View>
      </View>
    </PrivacyShield>
  );

  const avatarShown = (
    <Animated.View style={[styles.collapseOrigin, collapseStyle]}>{avatarNode}</Animated.View>
  );

  return (
    <View testID={testID} onLayout={onLayout}>
      {/* The cover: the avatar's own picture, blurred; it runs on up out of sight
          so a pull down never uncovers the page behind it. */}
      <View
        style={[styles.cover, { height: coverHeight + PULL_ROOM, marginTop: -PULL_ROOM }]}
        pointerEvents="none"
      >
        {coverColor ? (
          // A soft wash of the tier's colour behind and over the avatar (25 % at the
          // top), easing out to nothing over the whole cover, so it never shows a
          // seam (smooth, not strong). The same 25 % above, where a
          // pull down uncovers it. It names no one: the ring and tier name are shielded.
          <>
            <View
              style={[styles.solidTop, { height: PULL_ROOM, backgroundColor: `${coverColor}40` }]}
            />
            <LinearGradient
              colors={[
                `${coverColor}40`,
                `${coverColor}30`,
                `${coverColor}1C`,
                `${coverColor}0A`,
                `${coverColor}00`,
              ]}
              locations={[0, 0.3, 0.6, 0.85, 1]}
              style={[styles.fade, { height: coverHeight }]}
            />
          </>
        ) : !coverPicture ? null : (
          <PrivacyShield kind="avatar" coverBorderRadius={0} clipChildren style={styles.fill}>
            <Animated.View
              style={[
                styles.picture,
                {
                  width: side,
                  height: side,
                  left: (width - side) / 2,
                  top: PULL_ROOM + coverHeight / 2 - side / 2,
                },
                pictureStyle,
              ]}
            >
              <UserAvatar
                avatarUrl={source.avatarUrl}
                displayName={source.displayName}
                userId={source.userId}
                encryptionKey={source.encryptionKey}
                isUserAvatar={source.isUserAvatar}
                pendingFileUri={source.pendingFileUri}
                isGroupAvatar={source.isGroupAvatar}
                size={side}
                backdrop
              />
            </Animated.View>
          </PrivacyShield>
        )}
        {/* Into the page at the bottom. */}
        {coverColor ? null : (
          <LinearGradient
            colors={["transparent", "rgba(0,0,0,0.25)", theme.colors.background]}
            locations={[0, 0.5, 1]}
            style={[styles.fade, { height: coverHeight }]}
          />
        )}
        <Animated.View style={[styles.fill, styles.dim, dimStyle]} />
      </View>

      <View style={[styles.body, { marginTop: -HERO_AVATAR_OVERLAP }]}>
        {onAvatarPress ? (
          <Pressable
            onPress={onAvatarPress}
            accessibilityRole="imagebutton"
            accessibilityLabel="Open the picture"
            style={[styles.avatarPress, avatarCentered && styles.centerSelf]}
          >
            {avatarShown}
          </Pressable>
        ) : (
          <View style={[styles.avatarPress, avatarCentered && styles.centerSelf]}>
            {avatarShown}
          </View>
        )}

        <Animated.View style={nameLayerStyle}>
          <PrivacyShield kind="text">
            <View style={[styles.nameRow, centered && styles.centerRow]}>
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
        </Animated.View>

        <Animated.View style={restLayerStyle}>
          {handle || tierLabel ? (
            <View style={[styles.handleRow, centered && styles.centerRow]}>
              {handle ? (
                <Pressable
                  feedback="opacity"
                  disabled={!onHandlePress}
                  onPress={onHandlePress}
                  hitSlop={8}
                  accessibilityRole={onHandlePress ? "button" : "text"}
                  accessibilityHint={onHandlePress ? "Copies it" : undefined}
                  style={styles.handlePress}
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
                      size={12}
                      color={theme.colors.textSecondary}
                      style={styles.copyMark}
                    />
                  ) : null}
                </Pressable>
              ) : null}
              {handle && tierLabel ? (
                <Text style={[styles.handle, { color: theme.colors.textSecondary }]}> · </Text>
              ) : null}
              {tierLabel ? (
                <PrivacyShield kind="avatar">
                  <Text
                    style={[
                      styles.handle,
                      styles.tier,
                      { color: accentColor ?? theme.colors.textSecondary },
                    ]}
                  >
                    {tierLabel}
                  </Text>
                </PrivacyShield>
              ) : null}
            </View>
          ) : null}

          {underName ? (
            <View style={centered ? styles.centerColumn : null}>{underName}</View>
          ) : null}

          {bio ? (
            <PrivacyShield kind="text">
              <Text
                style={[
                  styles.bio,
                  centered && styles.centerText,
                  {
                    color:
                      align === "avatar-center" ? theme.colors.text : theme.colors.textSecondary,
                  },
                ]}
              >
                {bio}
              </Text>
            </PrivacyShield>
          ) : null}

          {meta ? (
            <PrivacyShield kind="text">
              <Text
                style={[
                  styles.meta,
                  centered && styles.centerText,
                  { color: theme.colors.textSecondary },
                ]}
              >
                {meta}
              </Text>
            </PrivacyShield>
          ) : null}

          {underBio ? <View style={centered ? styles.centerColumn : null}>{underBio}</View> : null}
        </Animated.View>

        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  cover: {
    overflow: "hidden",
  },
  fill: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  picture: {
    position: "absolute",
  },
  fade: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
  },
  solidTop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  dim: {
    backgroundColor: "#000000",
  },
  body: {
    // 20, the profile screens' own side spacing (Spacing.horizontal): the avatar and the name
    // line up with the sections under the hero.
    paddingHorizontal: 20,
  },
  avatarPress: {
    alignSelf: "flex-start",
  },
  collapseOrigin: {
    transformOrigin: "top left",
  },
  centerSelf: {
    alignSelf: "center",
  },
  centerRow: {
    justifyContent: "center",
  },
  // A centred hero's slot under the name (the group's handle, link and pills): its rows centred.
  centerColumn: {
    alignItems: "center",
  },
  centerText: {
    textAlign: "center",
  },
  ring: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  avatarInset: {
    overflow: "hidden",
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 8,
  },
  name: {
    flexShrink: 1,
    fontSize: 24,
    fontWeight: "700",
  },
  handleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    marginTop: 2,
  },
  handlePress: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
  },
  handle: {
    fontSize: 14,
  },
  tier: {
    fontWeight: "700",
  },
  copyMark: {
    marginLeft: 4,
  },
  bio: {
    marginTop: 10,
    fontSize: 15,
    lineHeight: 22,
  },
  // The own bio, centred: a readable measure, a little air, softer than the name.
  bioCentered: {
    alignSelf: "center",
    maxWidth: 320,
    marginTop: 12,
    paddingHorizontal: 8,
    opacity: 0.88,
    letterSpacing: 0.1,
  },
  meta: {
    marginTop: 6,
    fontSize: 12,
  },
});
