/**
 * Public group screen — the single destination for a group link.
 *
 * A group link the system opened the app with (`anchat://g/<slug>`, the https
 * form) is opened here by `OpenedLinkHost` once the app may show it; a link
 * tapped in a chat and the Public Groups list navigate here too. ONE server
 * lookup by slug, then:
 *   - already a member → replace with the chat
 *   - otherwise        → render the rich preview + Request / Cancel-request
 *
 * No intermediate redirect, no double fetch, no not-found flash (this is a real
 * route, declared headerShown:false in app/_layout so the transition never shows
 * a default white header).
 */

import type { Conversation } from "@/db/types";
import { useJoinRequest } from "@/presentation/hooks/useJoinRequest";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import {
  JOIN_PRESET_HELP,
  TIER_COLORS,
  joinLockFor,
  joinTiersToPreset,
  subscriptionService,
  type Tier,
} from "@/features/subscription";
import { UpgradeRequiredModal } from "@/features/subscription/components/UpgradeRequiredModal";
import { useTheme } from "@/ui/theme";
import { UserAvatar } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import InnerGlassHeader from "@/ui/InnerGlassHeader/InnerGlassHeader";
import { BusyLabel, Pressable, SheetModal, Spinner, useDelayedFlag } from "@/ui/motion";
import { PrivacyShield } from "@/features/touchReveal";
import { LinearGradient } from "expo-linear-gradient";
import { useAuthUser } from "@/shared/hooks";
import { Stack, useLocalSearchParams } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type TextLayoutEvent,
} from "react-native";
import { showAlert } from "@/shared/alert";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { useSafeAreaInsets } from "react-native-safe-area-context";

export default function PublicGroupScreen() {
  const { slug: slugParam } = useLocalSearchParams<{ slug: string }>();
  const slug = (slugParam || "").trim().toLowerCase();
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const liveInfra = useInfra();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [conversation, setConversation] = useState<Conversation | null>(null);
  // Null until the server says it: an absent count is never drawn as 0.
  const [memberCount, setMemberCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  // A lookup that FAILED, told apart from a group that does not exist: the
  // screen used to go blank for good.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [membershipStatus, setMembershipStatus] = useState<
    "ACTIVE" | "PENDING" | "DECLINED" | "NONE"
  >("NONE");
  // The viewer's tier, so a non-member sees the SAME join gate the Public Groups
  // list shows. Starts null = unknown; the load resolves it. Locked UI
  // is shown only once it is known, so a VIP never flashes a "locked" button.
  const [myTier, setMyTier] = useState<Tier | null>(null);
  const [upgradeVisible, setUpgradeVisible] = useState(false);
  // The description in full (PG-2 does not scroll: the card shows it clamped).
  const [descriptionOpen, setDescriptionOpen] = useState(false);

  const conversationId = conversation?.conversation_id ?? "";

  const joinRequest = useJoinRequest(userId || "");
  // Stable refs so the load effect depends ONLY on identity inputs (slug/userId).
  // joinRequest changes identity whenever its internal `state` changes (e.g. after
  // Request to Join); depending on it directly re-ran the effect and re-fetched
  // the whole group (the "refresh" flicker).
  const joinRequestRef = useRef(joinRequest);
  joinRequestRef.current = joinRequest;
  const routerRef = useRef(router);
  routerRef.current = router;

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)" as any);
  }, [router]);

  // Single load: resolve the group by slug (public info + member count) from the
  // server (authed — AnChat users only), then route members straight to chat.
  useEffect(() => {
    // No account's stack (yet, or any more): nothing to ask with. The screen
    // stays on its spinner and the lookup starts when the stack arrives; a
    // missing stack is not a failed lookup.
    // MUTATION: the singleton read again — with no account the throw shows
    // "Couldn't load this group" and Try again never sends anything.
    if (!liveInfra) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        if (!slug) {
          exitToTabs(routerRef.current);
          return;
        }
        const result = await liveInfra.rpc.invoke<
          { slug: string },
          { conversation: Conversation | null; member_count?: number }
        >(
          "discovery.find-by-slug",
          { slug },
          // Interactive read → short deadline so a degraded gateway fails fast to
          // the alert below instead of holding the spinner for the 30s default.
          { timeoutMs: 8000 },
        );
        if (cancelled) return;

        const conv = result.conversation ?? null;
        const cid = conv?.conversation_id;
        if (!conv || !cid || Number(conv.is_public) !== 1) {
          showAlert("Group not found", "This group doesn't exist or is no longer public.");
          exitToTabs(routerRef.current);
          return;
        }
        setConversation(conv);
        setMemberCount(typeof result.member_count === "number" ? result.member_count : null);

        if (userId) {
          // Resolve the tier so a non-member sees the same locked/upgrade gate
          // the Public Groups list shows. Best-effort: if it fails the button
          // stays open and the server + compensation remain the real gate.
          void subscriptionService
            .resolveTier(userId)
            .then(({ tier }) => {
              if (!cancelled) setMyTier(tier);
            })
            .catch(err => console.warn("[PublicGroupScreen] resolveTier failed:", err));

          const m = await joinRequestRef.current.checkExistingMembership(cid);
          if (cancelled) return;
          setMembershipStatus(m.status);
          // Already a member → go to the chat. dismissTo, not replace: replace
          // swaps THIS route for the chat, which is right when the link was
          // opened from outside the group but wrong when the chat is already
          // further down the stack. Opening the link while inside the group then
          // produced [… /chat/<id>, /g/<slug>] → [… /chat/<id>, /chat/<id>] —
          // two live copies of the same screen, each with its own subscription,
          // decrypt pass and read-cursor writes for one conversation.
          //
          // dismissTo returns to the existing instance when there is one and
          // otherwise navigates as before, so both entry paths land on exactly
          // one chat screen. Same principle as exitToTabs: navigating to a
          // destination that is already open means going back to it, never
          // adding another copy.
          if (m.status === "ACTIVE") {
            routerRef.current.dismissTo(`/chat/${cid}` as any);
          }
        }
      } catch (err) {
        console.error("[PublicGroupScreen] Failed to load:", err);
        if (!cancelled) {
          setLoadError(
            formatUserError(
              humanizeError(err, {
                message: "Couldn't load this group. Try again.",
                code: "GRP-016",
                retryable: true,
              }),
            ),
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // Identity inputs only — joinRequest/router are accessed via refs. `attempt`
    // is "Try again".
  }, [slug, userId, attempt, liveInfra]);

  // Re-derive membership when this group's participant rows change. A
  // request withdrawn by the outbox compensation must not leave the button on
  // "Cancel request", and an approval that lands while the preview is open takes
  // the user into the chat — the same as opening the link as a member does above,
  // rather than showing "Request to Join" to someone who is already in.
  useEffect(() => {
    // No infra (torn down under an open preview): nothing to watch.
    if (!conversationId || !userId || !liveInfra) return;
    return liveInfra.emitter.on(`participants_changed:${conversationId}`, () => {
      void joinRequestRef.current
        .checkExistingMembership(conversationId)
        .then(m => {
          if (m.status === "ACTIVE") {
            routerRef.current.dismissTo(`/chat/${conversationId}` as any);
            return;
          }
          setMembershipStatus(m.status);
        })
        .catch(err => console.warn("[PublicGroupScreen] membership re-check failed:", err));
    });
  }, [conversationId, userId, liveInfra]);

  const handleRequestJoin = useCallback(async () => {
    if (!userId) {
      showAlert("Sign in required", "Please sign in to request joining this group.");
      return;
    }
    try {
      await joinRequest.requestToJoinGroup(conversationId, conversation as any);
      // Feedback is the button flipping to "Cancel request" — no blocking Alert
      // (an Alert over a fresh screen/sheet is disruptive, esp. on iOS).
      setMembershipStatus("PENDING");
    } catch (err) {
      showAlert(
        "Could not send request",
        formatUserError(
          humanizeError(err, { message: "Couldn't send the request. Try again.", code: "GRP-004" }),
        ),
      );
    }
  }, [userId, conversationId, joinRequest, conversation]);

  const handleCancelRequest = useCallback(async () => {
    try {
      await joinRequest.cancelRequestToJoin(conversationId);
      setMembershipStatus("NONE");
    } catch (err) {
      showAlert(
        "Could not cancel",
        formatUserError(
          humanizeError(err, { message: "Couldn't cancel. Try again.", code: "GRP-005" }),
        ),
      );
    }
  }, [conversationId, joinRequest]);

  // A lookup of a few milliseconds shows nothing; a slow one, the one spinner.
  const spinnerShown = useDelayedFlag(loading);

  if (loading) {
    return (
      <View style={[styles.container, styles.loadingContainer]}>
        <Stack.Screen options={{ headerShown: false }} />
        {spinnerShown ? <Spinner size={36} /> : null}
      </View>
    );
  }

  if (loadError) {
    return (
      <View style={[styles.container, styles.loadingContainer]}>
        <Stack.Screen options={{ headerShown: false }} />
        <InnerGlassHeader title="Group" onBackPress={goBack} />
        <Text style={[styles.loadError, styles.loadErrorText]}>{loadError}</Text>
        <Pressable
          style={[styles.joinButton, styles.retryButton]}
          onPress={() => setAttempt(n => n + 1)}
          accessibilityRole="button"
        >
          <Text style={styles.joinButtonText}>Try again</Text>
        </Pressable>
      </View>
    );
  }

  if (!conversation) return null;

  const submitting = joinRequest.state === "submitting";
  const isPending = membershipStatus === "PENDING";

  // The locked state from the rule the Public Groups list uses too: a
  // non-member whose known tier the group does not admit gets the locked button,
  // and the tap opens the upgrade sheet instead of sending a request the server
  // would refuse.
  const requirement = joinLockFor(membershipStatus, myTier, conversation.join_allowed_tiers);
  const locked = requirement !== null;
  const restrictionAccent =
    (requirement && TIER_COLORS[requirement.requiredTier]) || theme.colors.primary;

  const name = conversation.name || "Untitled Group";
  const description = conversation.public_description || conversation.description || null;
  const screenshotProtected = Number(conversation.screenshot_block_enabled) === 1;
  // The pills: what the group is, and its size once known. One style for both (the size's
  // grey pill read as disabled).
  const pills: Array<{
    key: string;
    label: string;
    icon: "globe" | "person.2.fill";
    color?: string;
  }> = [
    { key: "public", label: "Public group", icon: "globe", color: theme.colors.primary },
    ...(memberCount !== null
      ? [
          {
            key: "members",
            label: `${memberCount} ${memberCount === 1 ? "member" : "members"}`,
            icon: "person.2.fill" as const,
          },
        ]
      : []),
  ];

  const avatarUrl = conversation.public_avatar_cid || conversation.avatar_url;
  const coverHeight = insets.top + 150;
  // The blurred picture is wider than the screen, so its soft edge is never on it (a square
  // of twice the cover's height left a black band on the right of a wide phone, an iPhone XR).
  const coverSide = Math.max(windowWidth, coverHeight) + 60;

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* The group's own picture, blurred, as the cover (the cover shape): no new
          picture, no upload. It IS the group's face, so it is shielded as an avatar. */}
      <View style={[styles.cover, { height: coverHeight }]} pointerEvents="none">
        <PrivacyShield kind="avatar" coverBorderRadius={0} clipChildren style={styles.fill}>
          <View
            style={{
              position: "absolute",
              width: coverSide,
              height: coverSide,
              left: (windowWidth - coverSide) / 2,
              top: (coverHeight - coverSide) / 2,
            }}
          >
            <UserAvatar
              avatarUrl={avatarUrl}
              displayName={conversation.name || "Group"}
              size={coverSide}
              isGroupAvatar
              backdrop
            />
          </View>
        </PrivacyShield>
        <LinearGradient
          colors={["rgba(0,0,0,0.15)", "rgba(0,0,0,0.45)", theme.colors.background]}
          locations={[0, 0.55, 1]}
          style={styles.fill}
        />
      </View>
      {/* The back button alone, on the cover: the page names the group itself. */}
      <InnerGlassHeader title="" overCover onBackPress={goBack} />
      {/* One fixed screen, no scroll. */}
      <View
        style={[
          styles.content,
          { paddingTop: coverHeight - AVATAR_SIZE / 2, paddingBottom: insets.bottom + 24 },
        ]}
        testID="public-group-card"
      >
        <PrivacyShield
          kind="avatar"
          coverBorderRadius={AVATAR_RADIUS}
          clipChildren
          style={styles.avatar}
        >
          <UserAvatar
            avatarUrl={avatarUrl}
            displayName={conversation.name || "Group"}
            size={AVATAR_SIZE}
            variant="rounded"
            isGroupAvatar
          />
        </PrivacyShield>

        <PrivacyShield kind="text" style={styles.stretch}>
          <Text style={styles.name} numberOfLines={2} accessibilityRole="header">
            {name}
          </Text>
        </PrivacyShield>
        {conversation.slug ? (
          <PrivacyShield kind="text" style={styles.stretch}>
            <Text style={styles.handle} numberOfLines={1}>
              {`@${conversation.slug}`}
            </Text>
          </PrivacyShield>
        ) : null}

        <View style={styles.pillRow}>
          {pills.map(p => (
            <PrivacyShield key={p.key} kind="avatar">
              <View style={styles.pill}>
                <IconSymbol name={p.icon} size={13} color={p.color ?? theme.colors.textSecondary} />
                <Text style={styles.pillText}>{p.label}</Text>
              </View>
            </PrivacyShield>
          ))}
        </View>

        {screenshotProtected ? (
          <Pressable
            feedback="opacity"
            onPress={() =>
              showAlert(
                "Screenshot Block",
                "Screenshots and screen recordings are blocked for all members while this group chat is open. The group's owner and admins control this setting.",
              )
            }
            accessibilityRole="button"
            accessibilityHint="Says what it means"
            style={styles.statusLine}
          >
            <IconSymbol name="camera.metering.none" size={13} color={theme.colors.primary} />
            <Text style={styles.statusLineText}>Screenshot protected</Text>
          </Pressable>
        ) : null}

        {description ? (
          <ClampedDescription
            text={description}
            styles={styles}
            onMore={() => setDescriptionOpen(true)}
          />
        ) : null}

        <Pressable
          style={[
            styles.joinButton,
            isPending && styles.cancelButton,
            locked && {
              backgroundColor: `${restrictionAccent}26`,
              borderWidth: 1,
              borderColor: `${restrictionAccent}55`,
            },
            submitting && styles.joinButtonDisabled,
          ]}
          onPress={
            locked
              ? () => setUpgradeVisible(true)
              : isPending
                ? handleCancelRequest
                : handleRequestJoin
          }
          busy={submitting}
          haptic={locked ? "light" : isPending ? "warning" : "success"}
          accessibilityRole="button"
        >
          <BusyLabel busy={submitting} tone={isPending ? "muted" : "onPrimary"}>
            {locked && requirement ? (
              <View style={styles.lockedContent}>
                <IconSymbol name="lock.fill" size={13} color={restrictionAccent} />
                <Text style={[styles.joinButtonText, { color: restrictionAccent }]}>
                  {requirement.label}
                </Text>
              </View>
            ) : (
              <Text style={[styles.joinButtonText, isPending && styles.cancelButtonText]}>
                {isPending ? "Cancel request" : "Request to Join"}
              </Text>
            )}
          </BusyLabel>
        </Pressable>

        <View style={styles.disclaimerRow}>
          {isPending && !locked ? (
            <IconSymbol name="clock" size={12} color={theme.colors.textSecondary} />
          ) : null}
          <Text style={styles.disclaimer}>
            {locked
              ? JOIN_PRESET_HELP[joinTiersToPreset(conversation.join_allowed_tiers)]
              : isPending
                ? "Your request is pending the group owner's approval."
                : "You'll be added once the group owner approves your request."}
          </Text>
        </View>

        {/* Why nothing else shows. */}
        <View style={styles.privateNote}>
          <IconSymbol name="lock.fill" size={11} color={theme.colors.textSecondary} />
          <Text style={styles.privateNoteText}>
            Messages are post-quantum end-to-end encrypted between members. You will see the chat
            once the owner lets you in.
          </Text>
        </View>
      </View>

      {description ? (
        <SheetModal
          visible={descriptionOpen}
          onClose={() => setDescriptionOpen(false)}
          dragFrom="grabber"
          accessibilityLabel="About this group"
        >
          <ScrollView style={styles.sheetScroll} contentContainerStyle={styles.sheetContent}>
            <PrivacyShield kind="text">
              <Text style={styles.sheetTitle}>{name}</Text>
            </PrivacyShield>
            <PrivacyShield kind="text">
              <Text style={styles.description}>{description}</Text>
            </PrivacyShield>
          </ScrollView>
        </SheetModal>
      ) : null}

      {requirement && (
        <UpgradeRequiredModal
          visible={upgradeVisible}
          reason="join-tier"
          requiredTier={requirement.requiredTier}
          currentTier={myTier ?? "FREE"}
          onClose={() => setUpgradeVisible(false)}
        />
      )}
    </View>
  );
}

/**
 * The description's lines on the card. PG-2 is one fixed screen: on the smallest phone
 * the app runs on (iOS 18: iPhone SE, 375 x 667 pt; Android 14: 360 x 640 dp with the
 * three-button bar) the bar, the card's avatar row, two rows of pills, the join button
 * with two lines of help and the note under the card leave room for about five lines of
 * description, and three keep a margin for a larger text size.
 */
export const DESCRIPTION_LINES = 3;

/** The group's picture on the cover's edge, a rounded square. */
const AVATAR_SIZE = 104;
const AVATAR_RADIUS = 26;

/**
 * The description clamped to `DESCRIPTION_LINES`, with "more" when it is longer. Its
 * full height is measured by an invisible copy (a clamped text reports only its shown
 * lines), so "more" shows exactly when lines were cut.
 */
function ClampedDescription({
  text,
  styles,
  onMore,
}: {
  text: string;
  styles: ReturnType<typeof createStyles>;
  onMore: () => void;
}) {
  const [cut, setCut] = useState(false);
  const onFullLayout = useCallback((e: TextLayoutEvent) => {
    setCut(e.nativeEvent.lines.length > DESCRIPTION_LINES);
  }, []);
  return (
    <View style={styles.descriptionWrap}>
      <Text
        style={[styles.description, styles.measure]}
        onTextLayout={onFullLayout}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        {text}
      </Text>
      <PrivacyShield kind="text">
        <Text style={styles.description} numberOfLines={DESCRIPTION_LINES}>
          {text}
        </Text>
      </PrivacyShield>
      {cut ? (
        <Pressable
          feedback="opacity"
          onPress={onMore}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Read the whole description"
          style={styles.more}
        >
          <Text style={styles.moreText}>more</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function createStyles(theme: any) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    content: {
      flex: 1,
      paddingHorizontal: 24,
      alignItems: "center",
    },
    cover: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      overflow: "hidden",
    },
    fill: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
    },
    avatar: {
      width: AVATAR_SIZE,
      height: AVATAR_SIZE,
      borderRadius: AVATAR_RADIUS,
      borderWidth: 3,
      borderColor: theme.colors.background,
      overflow: "hidden",
    },
    // A text line in the centred column takes the column's width and wraps or ends in "…"
    // inside it: sized to its content, a long name ran past the right edge.
    stretch: {
      alignSelf: "stretch",
    },
    name: {
      marginTop: 14,
      fontSize: 24,
      fontWeight: "700",
      color: theme.colors.text,
      textAlign: "center",
    },
    handle: {
      marginTop: 2,
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
    pillRow: {
      alignSelf: "stretch",
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "center",
      gap: 8,
      marginTop: 14,
    },
    pill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: theme.colors.backgroundSecondary,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
    pillText: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.text,
    },
    statusLine: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      marginTop: 10,
    },
    statusLineText: {
      fontSize: 13,
      color: theme.colors.primary,
    },
    loadingContainer: {
      alignItems: "center",
      justifyContent: "center",
    },
    loadError: {
      paddingHorizontal: 32,
    },
    loadErrorText: {
      fontSize: 15,
      color: theme.colors.text,
      textAlign: "center",
      lineHeight: 22,
    },
    descriptionWrap: {
      alignSelf: "stretch",
      marginTop: 16,
    },
    description: {
      fontSize: 15,
      lineHeight: 22,
      color: theme.colors.text,
      opacity: 0.88,
      textAlign: "center",
    },
    // The invisible full copy: laid out at the card's width, drawn nowhere.
    measure: {
      position: "absolute",
      left: 0,
      right: 0,
      opacity: 0,
    },
    more: {
      alignSelf: "center",
      marginTop: 2,
    },
    moreText: {
      fontSize: 14,
      fontWeight: "600",
      color: theme.colors.primary,
    },
    sheetScroll: {
      maxHeight: 480,
    },
    sheetContent: {
      paddingHorizontal: 20,
      paddingBottom: 24,
      gap: 10,
    },
    sheetTitle: {
      fontSize: 18,
      fontWeight: "700",
      color: theme.colors.text,
    },
    joinButton: {
      marginTop: 24,
      paddingHorizontal: 40,
      paddingVertical: 15,
      borderRadius: 14,
      backgroundColor: theme.colors.primary,
      alignSelf: "stretch",
      alignItems: "center",
    },
    cancelButton: {
      // Pending: a quiet outline (the orange block shouted).
      backgroundColor: "transparent",
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    retryButton: {
      alignSelf: "center",
      marginTop: 32,
    },
    joinButtonDisabled: {
      opacity: 0.6,
    },
    joinButtonText: {
      color: theme.colors.background,
      fontSize: 16,
      fontWeight: "600",
    },
    cancelButtonText: {
      color: theme.colors.text,
    },
    lockedContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    disclaimerRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      marginTop: 12,
    },
    disclaimer: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      textAlign: "center",
      flexShrink: 1,
    },
    // The lock above, the line centred under it.
    privateNote: {
      alignSelf: "stretch",
      alignItems: "center",
      gap: 6,
      marginTop: "auto",
      paddingHorizontal: 16,
      opacity: 0.8,
    },
    privateNoteText: {
      fontSize: 12,
      lineHeight: 17,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
}
