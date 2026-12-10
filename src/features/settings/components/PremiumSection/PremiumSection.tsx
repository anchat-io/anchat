/**
 * PremiumSection
 *
 * Settings section that surfaces the subscription tier + CTA, network-storage
 * quota, and the unified "Privacy" card — a single rounded card whose rows
 * (Stealth Mode master + Ghost Trail / Invite Only / Screenshot Block /
 * Touch Reveal / Voice Mask / Wallet Cloak) are separated by hairline dividers.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { CardWrapper, IconSymbol } from "@/ui";
import { useTheme } from "@/ui/theme";
import { Pressable as MotionPressable, Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import {
  useSubscription,
  getTierColor,
  formatExpiryDate,
  TIER_COLORS,
  type Tier,
} from "@/features/subscription";
import { paymentChannel } from "@/channels/payments";
import { plansHref } from "@/features/plans/plansRoute";
import { useVoiceMask } from "@/features/voiceMask";
import { useScreenshotBlock } from "@/features/screenshotBlock";
import { useTouchReveal } from "@/features/touchReveal";
import { useWalletCloak } from "@/features/walletCloak";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { rotateStealthCode } from "@/core/use-cases/settings";
import { PAIR_CODE_ROTATE_OP } from "@/core/use-cases/settings/replaceTakenPairCode";
import { PAIR_CODE_ORDER_KEY } from "@/infrastructure/sync/outboxOrder";
import { pairCodeRotatable, pairCodeShown } from "@/shared/pairCodeShown";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { usePrivacyExceptions } from "@/presentation/hooks/usePrivacyExceptions";
import { SpotlightOnboardingSheet } from "@/features/touchReveal/onboarding/SpotlightOnboardingSheet";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ENV } from "@/config/env";
import { TierSwitchForTesting } from "./TierSwitchForTesting";

interface PremiumSectionProps {
  userId?: string;
  /** Ghost Trail (presence + read-receipt) state, owned by the settings screen. */
  incognitoEnabled: boolean;
  /** Toggle Ghost Trail — flips ghost_trail_enabled, the one flag receipts and presence follow. */
  onIncognitoToggle: (enabled: boolean) => void;
  /** Ghost Trail toggle in flight. */
  incognitoBusy?: boolean;
}

function TierLockChip({ requiredTier }: { requiredTier: "PREMIUM" | "VIP" }) {
  const color = TIER_COLORS[requiredTier] || "#999";
  return (
    <View style={[styles.lockChip, { backgroundColor: `${color}26`, borderColor: `${color}55` }]}>
      <IconSymbol name="lock.fill" size={11} color={color} />
    </View>
  );
}

/**
 * One privacy feature row, rendered as its own card: icon square + title/subtitle
 * (tap for the full description) + a right-hand control (Switch when unlocked,
 * lock chip when the tier gate applies). Optional `children` render an expanded
 * section below the row (e.g. the Invite Only pair-code).
 */
function PrivacyRow({
  iconName,
  iconMci,
  title,
  subtitle,
  locked,
  switchValue,
  onSwitch,
  switchDisabled,
  onInfo,
  nested,
  children,
}: {
  iconName: string;
  /** Render with MaterialCommunityIcons instead of IconSymbol (SF/Material). */
  iconMci?: boolean;
  title: string;
  /** Optional status line (NOT a description — descriptions live in the info popup). */
  subtitle?: string;
  locked: boolean;
  switchValue?: boolean;
  onSwitch?: (next: boolean) => void;
  switchDisabled?: boolean;
  onInfo?: () => void;
  /** Render inside the Stealth group card (no own card frame — just padded content). */
  nested?: boolean;
  children?: React.ReactNode;
}) {
  const { theme } = useTheme();
  // Cyan accent like the rest of the Settings icons; dimmed when locked.
  const glyph = locked ? theme.colors.textSecondary : theme.colors.primary;
  const inner = (
    <>
      <View style={styles.rowMain}>
        <View style={[styles.rowIconSquare, { backgroundColor: theme.colors.primary + "14" }]}>
          {iconMci ? (
            <MaterialCommunityIcons name={iconName as any} size={19} color={glyph} />
          ) : (
            <IconSymbol name={iconName as any} size={18} color={glyph} />
          )}
        </View>
        <View style={styles.rowText}>
          <View style={styles.rowTitleLine}>
            <Text
              style={[
                styles.rowTitle,
                { color: locked ? theme.colors.textSecondary : theme.colors.text },
              ]}
            >
              {title}
            </Text>
            <Pressable
              onPress={onInfo}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={styles.infoButton}
            >
              <IconSymbol name="info.circle" size={14} color={theme.colors.textSecondary} />
            </Pressable>
          </View>
          {subtitle ? (
            <Text
              style={[styles.rowSubtitle, { color: theme.colors.textSecondary }]}
              numberOfLines={2}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        {locked ? (
          <TierLockChip requiredTier="PREMIUM" />
        ) : (
          <Switch
            value={!!switchValue}
            onValueChange={onSwitch}
            disabled={switchDisabled}
            trackColor={{ false: "#39393d", true: theme.colors.primary }}
            thumbColor="#f4f3f4"
            ios_backgroundColor="#39393d"
          />
        )}
      </View>
      {children}
    </>
  );
  if (nested) {
    return <View style={[styles.rowNested, locked && styles.lockedDim]}>{inner}</View>;
  }
  return <CardWrapper style={[styles.rowCard, locked && styles.lockedDim]}>{inner}</CardWrapper>;
}

/**
 * "Stealth Mode" master switch — one Switch flips all six protections (Touch
 * Reveal / Invite Only / Screenshot Block / Voice Mask / Ghost Trail / Wallet
 * Cloak) on or off together. The Switch reads ON only when all six are on;
 * toggling sets them all to the new value. Ghost Trail is delegated to the parent
 * handler (its read-receipt coupling lives there); the other five go through the
 * settings use cases. The sub-rows re-render via their own
 * subscriptions.
 */
function StealthMasterRow({
  userId,
  isFree,
  onGhostToggle,
  nested,
}: {
  userId?: string;
  isFree: boolean;
  onGhostToggle: (enabled: boolean) => void;
  /** Render as the header of the Stealth group card (no own card frame). */
  nested?: boolean;
}) {
  const { theme } = useTheme();
  // All six flags are read from the DB (the single source of truth) so the
  // master never desyncs from the individual rows: 4 from user_settings; ghost
  // AND screenshot from the users profile row (both are public profile flags
  // synced to contacts). Re-read on BOTH change channels.
  const [flags, setFlags] = useState({
    touch: false,
    invite: false,
    screenshot: false,
    voice: false,
    ghost: false,
    wallet: false,
  });
  const [busy, setBusy] = useState(false);

  const infra = useInfra();

  const load = useCallback(async () => {
    if (!userId || !infra) return;
    try {
      const [s, u] = await Promise.all([
        infra.userSettingsRepo.findByUserId(userId),
        infra.userRepo.findById(userId),
      ]);
      setFlags({
        touch: Number(s?.touch_reveal_enabled) === 1,
        invite: Number(s?.invite_only_enabled) === 1,
        screenshot:
          Number((u as { screenshot_block_enabled?: number } | null)?.screenshot_block_enabled) ===
          1,
        voice: Number(s?.voice_mask_enabled) === 1,
        ghost: Number(u?.ghost_trail_enabled) === 1,
        wallet: Number(s?.wallet_cloak_enabled) === 1,
      });
    } catch (err) {
      logger.warn("premiumSection.flags_load_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [userId, infra]);

  useEffect(() => {
    if (!userId || !infra) return;
    void load();
    const offSettings = infra.emitter.on(`user_settings_changed:${userId}`, () => void load());
    const offUsers = infra.emitter.on("users_changed", (p?: { userId?: string }) => {
      if (!p?.userId || p.userId === userId) void load();
    });
    return () => {
      offSettings();
      offUsers();
    };
  }, [userId, infra, load]);

  const protections = [
    flags.touch,
    flags.invite,
    flags.screenshot,
    flags.voice,
    flags.ghost,
    flags.wallet,
  ];
  const onCount = protections.filter(Boolean).length;
  const allOn = onCount === protections.length;
  const statusLine = isFree
    ? "Turn on all six protections at once"
    : onCount === 0
      ? "All protections off — tap to enable everything"
      : allOn
        ? "All six protections on"
        : `${onCount} of ${protections.length} protections on`;

  const toggleAll = useCallback(async () => {
    if (!userId || isFree || busy) return;
    const next = !allOn;
    setBusy(true);
    try {
      const infra = getLocalFirstInfra();
      const { setStealthMode, toggleScreenshotBlock } = await import("@/core/use-cases/settings");
      // ONE atomic write for the four user_settings flags (+ rotate on enable)
      // → a single emit → those toggles flip together (no stagger/flicker).
      await setStealthMode(
        { userId, enabled: next },
        { db: infra.db, userSettingsRepo: infra.userSettingsRepo, outbox: infra.outboxRepo },
      );
      // The two PUBLIC PROFILE flags are flipped separately (users-table coupling):
      // Ghost Trail (presence + read receipts) via the parent handler, and
      // Screenshot Block via its profile-update use case.
      onGhostToggle(next);
      await toggleScreenshotBlock(
        { userId, enabled: next },
        { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
      );
      await load();
    } catch (e) {
      console.warn("[StealthMasterRow] toggle-all failed:", e);
      showAlert("Couldn't update", "Please try again in a moment.", [{ text: "OK" }]);
    } finally {
      setBusy(false);
    }
  }, [userId, isFree, busy, allOn, onGhostToggle, load]);

  const accent = theme.colors.primary;
  const onInfo = () =>
    showAlert(
      "Stealth Mode",
      "Master switch — turns all six privacy protections on or off together: Ghost Trail, Invite Only, Screenshot Block, Touch Reveal, Voice Mask and Wallet Cloak. You can still fine-tune each one individually below.",
      [{ text: "OK" }],
    );

  // Rendered as a DISTINCT master control (accent-tinted card + an action
  // button), not a per-feature Switch, so it's obvious it commands the rows.
  const inner = (
    <View style={styles.rowMain}>
      <View style={[styles.rowIconSquare, { backgroundColor: `${accent}26` }]}>
        <IconSymbol
          name="shield.fill"
          size={20}
          color={isFree ? theme.colors.textSecondary : accent}
        />
      </View>
      <Pressable
        style={styles.rowText}
        onPress={onInfo}
        hitSlop={{ top: 6, bottom: 6, left: 0, right: 0 }}
      >
        <View style={styles.rowTitleLine}>
          <Text style={[styles.masterTitle, { color: theme.colors.text }]}>Stealth Mode</Text>
          <IconSymbol name="info.circle" size={14} color={theme.colors.textSecondary} />
        </View>
        <Text style={[styles.rowSubtitle, { color: theme.colors.textSecondary }]} numberOfLines={2}>
          {statusLine}
        </Text>
      </Pressable>
      {isFree ? (
        <TierLockChip requiredTier="PREMIUM" />
      ) : (
        <MotionPressable
          feedback="opacity"
          onPress={toggleAll}
          disabled={busy}
          style={[
            styles.masterButton,
            allOn
              ? { borderColor: `${accent}66`, backgroundColor: "transparent" }
              : { borderColor: accent, backgroundColor: accent },
          ]}
        >
          <Text
            style={[styles.masterButtonText, { color: allOn ? accent : theme.colors.background }]}
          >
            {allOn ? "Turn all off" : "Turn all on"}
          </Text>
        </MotionPressable>
      )}
    </View>
  );
  if (nested) {
    return <View style={styles.stealthHeader}>{inner}</View>;
  }
  return (
    <CardWrapper
      style={[styles.masterCard, { borderColor: `${accent}55`, backgroundColor: `${accent}12` }]}
    >
      {inner}
    </CardWrapper>
  );
}

/** Ghost Trail — presence + read receipts, owned by the settings screen. */
/**
 * The way into a feature's per-conversation exceptions.
 *
 * Rendered as a CHILD of the protection it belongs to, and only while that
 * protection is ON. An exception to something switched off is not a setting
 * with a weaker effect, it is a setting with no meaning — offering it would
 * invite the reader to conclude the feature is doing something it is not.
 *
 * Indented and separated like the Invite Only code beneath its own row, because
 * it is the same kind of thing: detail belonging to the switch above, not a
 * sibling protection.
 *
 * A link, not a switch, because what is being managed is a LIST. An exception
 * removes protection, so "where am I exposed?" has to be answerable, and only a
 * list answers it — the count sits on the row so the answer is readable without
 * opening anything.
 */
function ExceptionsLink({
  route,
  count,
}: {
  route:
    | "/settings/ghost-trail-exceptions"
    | "/settings/voice-mask-exceptions"
    | "/settings/wallet-cloak-exceptions";
  count: number;
}) {
  const { theme } = useTheme();
  const router = useGuardedRouter();
  return (
    <Pressable style={styles.codeBox} onPress={() => router.push(route)}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.codeLabel, { color: theme.colors.textSecondary }]}>EXCEPTIONS</Text>
        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: "500" }}>
          {count > 0 ? `${count} conversation${count === 1 ? "" : "s"}` : "None"}
        </Text>
      </View>
      <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
    </Pressable>
  );
}

function GhostTrailRow({
  isFree,
  enabled,
  onToggle,
  busy,
  nested,
}: {
  isFree: boolean;
  enabled: boolean;
  onToggle: (next: boolean) => void;
  busy?: boolean;
  nested?: boolean;
}) {
  const { exceptions } = usePrivacyExceptions(useAuthUser().userId);
  return (
    <PrivacyRow
      iconName="ghost-outline"
      iconMci
      title="Ghost Trail"
      nested={nested}
      locked={isFree}
      switchValue={enabled}
      onSwitch={onToggle}
      switchDisabled={busy}
      onInfo={() =>
        showAlert(
          "Ghost Trail",
          "Hides your online status and last seen, and stops your 'seen' receipts — nobody can tell when you're online or whether you've read their messages.\n\nYou also drop out of the mention picker, so you can't be @-mentioned, and your row is left out of the group member list. The count still includes you, and admins still see your row so they can run the group.\n\nExceptions lift all of that in conversations you choose. Your online status and last seen stay hidden even there.",
          [{ text: "OK" }],
        )
      }
    >
      {enabled && (
        <ExceptionsLink
          route="/settings/ghost-trail-exceptions"
          count={[...exceptions.values()].filter(e => e.ghost_trail_exempt).length}
        />
      )}
    </PrivacyRow>
  );
}

/**
 * Invite Only — disappear from search, discoverable only via a rolling code.
 * When enabled, an expanded section shows the code with copy + refresh.
 */
function InviteOnlyRow({ availableForTier, nested }: { availableForTier: Tier; nested?: boolean }) {
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  // Null once the account's stack is torn down under the open Settings.
  const liveInfra = useInfra();

  const tierRank: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };
  const locked = tierRank[availableForTier] < tierRank.PREMIUM;

  const [enabledState, setEnabledState] = useState(false);
  // The settings row's code as the server holds it, and whether another device's new code is on
  // its way here: never a code drawn on this device.
  const [settingsCode, setSettingsCode] = useState<{
    invite_code: string | null;
    invite_code_awaited: number;
  } | null>(null);
  const [codeBusy, setCodeBusy] = useState(false);

  // The account's oldest unsettled write of its pair code: while one is on its way the
  // note says a new code is coming, with the wait when it waits on the server's budget.
  const [codeWrite, setCodeWrite] = useState<{
    status: string;
    failed_reason: string | null;
    next_attempt_at: string | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!userId || !liveInfra) return;
    let cancelled = false;
    const load = async () => {
      try {
        const settings = await liveInfra.userSettingsRepo.findByUserIdFresh(userId);
        if (cancelled || !settings) return;
        setEnabledState(Boolean(settings.invite_only_enabled));
        setSettingsCode({
          invite_code: settings.invite_code ?? null,
          invite_code_awaited: settings.invite_code_awaited ?? 0,
        });
      } catch (err) {
        logger.warn("settings.invite_only_load_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void load();
    const off = liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void load());
    return () => {
      cancelled = true;
      off?.();
    };
  }, [userId, liveInfra]);

  // Re-read on every fact that moves a code write: queued or replaced (`outbox_changed`), held on
  // a wait (`outbox_waiting:<op>`), accepted (`profile_pair_code_changed`), refused
  // (`outbox_op_failed`).
  useEffect(() => {
    if (!userId || !liveInfra) return;
    let cancelled = false;
    const read = async () => {
      try {
        const row = await liveInfra.outboxRepo.oldestUnsettledOfKey(PAIR_CODE_ORDER_KEY, userId);
        if (cancelled) return;
        setCodeWrite(row);
        setNowMs(Date.now());
      } catch (err) {
        logger.warn("settings.pair_code_write_read_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void read();
    const offs = ["outbox_changed", "profile_pair_code_changed", "outbox_op_failed"].map(topic =>
      liveInfra.emitter.on(topic, () => void read()),
    );
    offs.push(liveInfra.emitter.on(`outbox_waiting:${PAIR_CODE_ROTATE_OP}`, () => void read()));
    return () => {
      cancelled = true;
      for (const off of offs) off?.();
    };
  }, [userId, liveInfra]);

  const { code, note } = pairCodeShown(settingsCode, codeWrite, nowMs);
  const noteShown = note !== null;
  // The minutes the note says go down while it shows; the row's own release clears it.
  useEffect(() => {
    if (!noteShown) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [noteShown]);
  const rotatable = pairCodeRotatable(codeWrite);

  const enabled = !locked && enabledState;

  /** Draw a new code: a new rotation, or the pending one's code replaced (one per device). */
  const drawCode = useCallback(async () => {
    if (!userId) return;
    const infra = getLocalFirstInfra();
    const drawn = await rotateStealthCode(
      { userId },
      { db: infra.db, userSettingsRepo: infra.userSettingsRepo, outbox: infra.outboxRepo },
    );
    logger.info("settings.pair_code_drawn", { outcome: drawn.kind });
    if (drawn.kind === "in-flight") {
      showAlert("Invite code", "Your new code is being sent. Try again in a moment.");
    }
  }, [userId]);

  const onSwitchChange = useCallback(
    async (next: boolean) => {
      if (locked || !userId) return;
      const safeNext = next && !locked;
      setEnabledState(safeNext);
      try {
        const { toggleUserSetting } = await import("@/core/use-cases/settings");
        const infra = getLocalFirstInfra();
        await toggleUserSetting(
          { userId, field: "invite_only_enabled", value: safeNext },
          { db: infra.db, userSettingsRepo: infra.userSettingsRepo, outbox: infra.outboxRepo },
        );
      } catch (err) {
        console.warn("[InviteOnlyRow] toggle failed:", err);
        return;
      }
      // Turned on with no code the server holds, or with a clear of it still on its way: draw one.
      if (safeNext && (!code || codeWrite !== null) && !codeBusy) {
        setCodeBusy(true);
        try {
          await drawCode();
        } catch (err) {
          console.warn("[InviteOnlyRow] auto-rotate failed:", err);
        } finally {
          setCodeBusy(false);
        }
      }
    },
    [locked, userId, code, codeWrite, codeBusy, drawCode],
  );

  const handleGenerate = useCallback(async () => {
    if (!userId || locked || !enabled || codeBusy || !rotatable) return;
    setCodeBusy(true);
    try {
      await drawCode();
    } catch (err) {
      console.warn("[InviteOnlyRow] rotate failed:", err);
      showAlert("Could not refresh code", "Please try again in a moment.");
    } finally {
      setCodeBusy(false);
    }
  }, [userId, locked, enabled, codeBusy, rotatable, drawCode]);

  const handleCopy = useCallback(async () => {
    if (!code) return;
    try {
      const Clipboard = await import("expo-clipboard");
      await Clipboard.setStringAsync(code);
      showAlert("Copied", "Your code was copied to the clipboard.");
    } catch (err) {
      console.warn("[InviteOnlyRow] copy failed:", err);
    }
  }, [code]);

  return (
    <PrivacyRow
      iconName="key-variant"
      iconMci
      title="Invite Only"
      nested={nested}
      locked={locked}
      switchValue={enabled}
      onSwitch={onSwitchChange}
      onInfo={() =>
        showAlert(
          "Invite Only",
          "You disappear from search. People can only find you through a rolling code you share — and can revoke anytime by refreshing it.",
          [{ text: "OK" }],
        )
      }
    >
      {enabled && (
        <>
          <View style={styles.codeBox}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.codeLabel, { color: theme.colors.textSecondary }]}>CODE</Text>
              <Text style={[styles.codeValue, { color: theme.colors.text }]}>
                {code ?? "— — — — — —"}
              </Text>
            </View>
            <View style={{ flexDirection: "row", gap: 10 }}>
              {code && (
                <Pressable
                  onPress={handleCopy}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, padding: 6 })}
                >
                  <IconSymbol name="doc.on.doc" size={18} color={theme.colors.primary} />
                </Pressable>
              )}
              <Pressable
                onPress={handleGenerate}
                disabled={codeBusy || !rotatable}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={({ pressed }) => ({
                  opacity: pressed || codeBusy || !rotatable ? 0.5 : 1,
                  padding: 6,
                })}
              >
                {codeBusy ? (
                  <Spinner size={18} accessibilityLabel="Drawing a new code" />
                ) : (
                  <IconSymbol name="arrow.clockwise" size={18} color={theme.colors.primary} />
                )}
              </Pressable>
            </View>
          </View>
          {note && (
            <Text style={[styles.codeNote, { color: theme.colors.textSecondary }]}>
              {note.message}
            </Text>
          )}
        </>
      )}
    </PrivacyRow>
  );
}

/** Screenshot Block — block screenshots/recording in DMs (persisted). */
function ScreenshotBlockRow({
  availableForTier,
  nested,
}: {
  availableForTier: Tier;
  nested?: boolean;
}) {
  const { enabled, isTierAllowed, setEnabled } = useScreenshotBlock();

  const tierRank: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };
  const locked = tierRank[availableForTier] < tierRank.PREMIUM;

  return (
    <PrivacyRow
      iconName="camera.metering.none"
      title="Screenshot Block"
      nested={nested}
      locked={locked}
      switchValue={enabled && !locked}
      onSwitch={next => {
        if (locked || !isTierAllowed) return;
        setEnabled(next).catch(err => console.warn("[ScreenshotBlockRow] setEnabled failed:", err));
      }}
      onInfo={() =>
        showAlert(
          "Screenshot Block",
          "In your 1-on-1 chats and calls, no one — including you — can take a screenshot or screen recording. Group chats have their own screenshot protection, managed by the group's owner or admins.",
          [{ text: "OK" }],
        )
      }
    />
  );
}

/** Touch Reveal — names/messages stay covered until you peek (persisted). */
const SPOTLIGHT_ONBOARDED_KEY = "privacy_spotlight_onboarded";

function TouchRevealRow({
  availableForTier,
  nested,
}: {
  availableForTier: Tier;
  nested?: boolean;
}) {
  const { enabled, isTierAllowed, setEnabled } = useTouchReveal();

  const tierRank: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };
  const locked = tierRank[availableForTier] < tierRank.PREMIUM;

  const [onboardingVisible, setOnboardingVisible] = useState(false);

  const onChange = useCallback(
    async (next: boolean) => {
      if (locked || !isTierAllowed) return;
      try {
        await setEnabled(next);
        if (next) {
          const seen = await AsyncStorage.getItem(SPOTLIGHT_ONBOARDED_KEY);
          if (!seen) {
            setOnboardingVisible(true);
            await AsyncStorage.setItem(SPOTLIGHT_ONBOARDED_KEY, "1");
          }
        }
      } catch (err) {
        console.warn("[TouchRevealRow] setEnabled failed:", err);
      }
    },
    [locked, isTierAllowed, setEnabled],
  );

  return (
    <>
      <PrivacyRow
        iconName="touchid"
        title="Touch Reveal"
        nested={nested}
        locked={locked}
        switchValue={enabled && !locked}
        onSwitch={onChange}
        onInfo={() =>
          showAlert(
            "Touch Reveal",
            "Names, photos and messages stay covered. Tap a covered item to reveal it briefly, or press and hold anywhere and slide — a soft spotlight follows your finger and reveals what's underneath. Release to re-cover.",
            [{ text: "OK" }],
          )
        }
      />
      <SpotlightOnboardingSheet
        visible={onboardingVisible}
        onClose={() => setOnboardingVisible(false)}
      />
    </>
  );
}

/** Voice Mask — disguise your voice in voice memos (persisted). */
function VoiceMaskRow({ availableForTier, nested }: { availableForTier: Tier; nested?: boolean }) {
  const { enabled, isAvailable, setEnabled } = useVoiceMask();
  const { exceptions } = usePrivacyExceptions(useAuthUser().userId);

  const tierRank: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };
  const locked = tierRank[availableForTier] < tierRank.PREMIUM;
  const nativeMissing = !locked && !isAvailable;
  const disabled = locked || nativeMissing;

  return (
    <PrivacyRow
      iconName="theatermasks.fill"
      nested={nested}
      title="Voice Mask"
      locked={locked}
      switchValue={enabled && !disabled}
      onSwitch={next => {
        if (disabled) return;
        setEnabled(next).catch(err => console.warn("[VoiceMaskRow] setEnabled failed:", err));
      }}
      switchDisabled={nativeMissing}
      onInfo={() =>
        showAlert(
          "Voice Mask",
          nativeMissing
            ? "This feature will be enabled in the next app release."
            : "Randomized effects disguise your voice on voice memos so it can't be reversed. Strong against typical reverse-engineering — not designed for state-level forensics. Live calls are not masked.\n\nExceptions lift the mask in conversations you choose: voice memos you record there go out in your own voice. The exception stays on your device, so nobody can tell one exists.",
          [{ text: "OK" }],
        )
      }
    >
      {enabled && (
        <ExceptionsLink
          route="/settings/voice-mask-exceptions"
          count={[...exceptions.values()].filter(e => e.voice_mask_exempt).length}
        />
      )}
    </PrivacyRow>
  );
}

/**
 * Wallet Cloak — stay out of your friends' send-crypto list.
 *
 * The switch stores a private flag; the server enforces it in user-wallets, the
 * only channel through which a friend's address reaches anyone. The info copy has
 * to say what it cannot do as plainly as what it does: an address someone already
 * received stays known, because it is on-chain.
 */
function WalletCloakRow({
  availableForTier,
  nested,
}: {
  availableForTier: Tier;
  nested?: boolean;
}) {
  const { enabled, setEnabled } = useWalletCloak();
  const { exceptions } = usePrivacyExceptions(useAuthUser().userId);

  const tierRank: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };
  const locked = tierRank[availableForTier] < tierRank.PREMIUM;

  return (
    <PrivacyRow
      iconName="creditcard.fill"
      title="Wallet Cloak"
      nested={nested}
      locked={locked}
      switchValue={enabled && !locked}
      onSwitch={next => {
        if (locked) return;
        setEnabled(next).catch(err => console.warn("[WalletCloakRow] setEnabled failed:", err));
      }}
      onInfo={() =>
        showAlert(
          "Wallet Cloak",
          "Keeps you out of your friends' send-crypto list, so AnChat no longer hands your wallet address to everyone who is your friend. Nothing tells them you turned it on — but a friend who can see you're Premium or VIP may notice you're missing from that list.\n\nExceptions let the people in chats you choose find you again.\n\nWallet Cloak controls what AnChat shares, not the blockchain: anyone who has already received crypto from you, or seen your address elsewhere, still knows it.",
          [{ text: "OK" }],
        )
      }
    >
      {enabled && (
        <ExceptionsLink
          route="/settings/wallet-cloak-exceptions"
          count={[...exceptions.values()].filter(e => e.wallet_cloak_exempt).length}
        />
      )}
    </PrivacyRow>
  );
}

/**
 * Stealth group card — the Stealth Mode master + its six protection sub-rows
 * rendered as ONE nested card with a left rail, so they read as a parent with
 * six children rather than seven stacked cards.
 */
function StealthGroupCard({
  userId,
  isFree,
  tier,
  onGhostToggle,
  ghostEnabled,
  ghostBusy,
}: {
  userId?: string;
  isFree: boolean;
  tier: Tier;
  onGhostToggle: (enabled: boolean) => void;
  ghostEnabled: boolean;
  ghostBusy?: boolean;
}) {
  const { theme } = useTheme();
  const accent = theme.colors.primary;
  return (
    <CardWrapper
      style={[
        styles.stealthGroupCard,
        { borderColor: `${accent}55`, backgroundColor: `${accent}10` },
      ]}
    >
      <StealthMasterRow nested userId={userId} isFree={isFree} onGhostToggle={onGhostToggle} />
      <View style={styles.stealthSubWrap}>
        <View style={[styles.stealthRail, { backgroundColor: `${accent}55` }]} />
        <View style={styles.stealthSubCol}>
          <GhostTrailRow
            nested
            isFree={isFree}
            enabled={ghostEnabled}
            onToggle={onGhostToggle}
            busy={ghostBusy}
          />
          <View style={styles.nestedDivider} />
          <InviteOnlyRow nested availableForTier={tier} />
          <View style={styles.nestedDivider} />
          <ScreenshotBlockRow nested availableForTier={tier} />
          <View style={styles.nestedDivider} />
          <TouchRevealRow nested availableForTier={tier} />
          <View style={styles.nestedDivider} />
          <VoiceMaskRow nested availableForTier={tier} />
          <View style={styles.nestedDivider} />
          <WalletCloakRow nested availableForTier={tier} />
        </View>
      </View>
    </CardWrapper>
  );
}

export function PremiumSection({
  userId,
  incognitoEnabled,
  onIncognitoToggle,
  incognitoBusy,
}: PremiumSectionProps) {
  const { theme } = useTheme();
  const {
    tier,
    subscription,
    state,
    daysUntilExpiry,
    loading: tierLoading,
  } = useSubscription(userId);
  const router = useGuardedRouter();

  const tierColor = getTierColor(tier);
  const isFree = !tierLoading && tier === "FREE";
  // A paid tier with no line to show (a grant with no end) reads as the plain
  // plan: where a tier came from is never named.
  const isUnbounded = !tierLoading && !isFree && !subscription;
  // A store line says its own state (renews, cancelled, a payment problem); the
  // build's channel words it.
  const storeStatus = paymentChannel.lineStatus(subscription);

  // The subscription's end, shown in the card so users always know when their
  // plan ends (or a grace-period note once past it).
  const expiryDate = formatExpiryDate(subscription?.expires_at);
  // An ADMIN row (the development build's tier switch) and a GIFT row (a redeemed
  // gift code) are grants, not purchases: their end, and nothing about
  // paying or renewing.
  const isGrant = subscription?.source === "ADMIN" || subscription?.source === "GIFT";
  const paidStatusText = storeStatus
    ? storeStatus
    : isGrant
      ? expiryDate
        ? `Granted until ${expiryDate}.`
        : "Granted."
      : !expiryDate
        ? "Thanks for subscribing."
        : state === "GRACE"
          ? `Expired on ${expiryDate} — you're in a short grace period. Renew to keep your benefits.`
          : `Active until ${expiryDate}${
              daysUntilExpiry != null && daysUntilExpiry >= 0
                ? ` · ${daysUntilExpiry} day${daysUntilExpiry === 1 ? "" : "s"} left`
                : ""
            }.`;

  // The in-app Plans screen, in every build: what it sells is the
  // build's payment channel's.
  const handleOpenPlans = useCallback(() => {
    router.push(plansHref(tier === "VIP" ? "VIP" : "PREMIUM"));
  }, [router, tier]);

  return (
    <View>
      {/* Header card with current tier + CTA. Paid tiers get a subtle
          tier-colored accent border + tint for a premium feel. */}
      <CardWrapper
        style={[
          styles.headerCard,
          !isFree &&
            tierColor && {
              borderWidth: 1,
              borderColor: `${tierColor}55`,
              backgroundColor: `${tierColor}0D`,
            },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            {/* Title + status badge on one line — badge pinned right. The tier
                NAME is already shown above (ProfileHero); the in-card badge shows
                status only (Active / Free), no icon. */}
            <View style={styles.headerTitleRow}>
              <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
                {isUnbounded ? "Your plan" : isFree ? "Upgrade your plan" : "Subscription"}
              </Text>
              <View
                style={[
                  styles.headerBadge,
                  {
                    backgroundColor: tierColor ? `${tierColor}26` : "rgba(255,255,255,0.06)",
                    borderColor: tierColor ? `${tierColor}55` : "rgba(255,255,255,0.12)",
                  },
                ]}
              >
                <Text
                  style={[
                    styles.headerBadgeText,
                    { color: tierColor || theme.colors.textSecondary },
                  ]}
                >
                  {isFree ? "Free" : "Active"}
                </Text>
              </View>
            </View>
            <Text style={[styles.headerDescription, { color: theme.colors.textSecondary }]}>
              {isUnbounded
                ? "Your plan has no end date."
                : isFree
                  ? "Premium and VIP unlock more: bigger groups, more storage and privacy features. Subscriptions are our only revenue: no data selling, no ads."
                  : paidStatusText}
            </Text>
          </View>
          {/* What paying tells whom, in the build's own words: an
              alert behind the card's info mark, as the protections' descriptions are. */}
          <MotionPressable
            feedback="opacity"
            onPress={() =>
              showAlert("About payments", paymentChannel.paymentPrivacy, [{ text: "OK" }])
            }
            accessibilityRole="button"
            accessibilityLabel="About payments"
            accessibilityHint="Says what paying tells whom"
            hitSlop={10}
          >
            <IconSymbol name="info.circle" size={18} color={theme.colors.textSecondary} />
          </MotionPressable>
        </View>
        <MotionPressable
          feedback="opacity"
          style={[styles.ctaButton, { backgroundColor: theme.colors.primary }]}
          onPress={handleOpenPlans}
        >
          <Text style={[styles.ctaButtonText, { color: theme.colors.background }]}>
            {isFree || isGrant || isUnbounded ? "View plans" : "Manage subscription"}
          </Text>
          <IconSymbol name="chevron.right" size={14} color={theme.colors.background} />
        </MotionPressable>
      </CardWrapper>

      {/* The development build only: set this account's tier to test the gates
          (the development namespace; the function exists on no other namespace). */}
      {ENV.IS_DEVELOPMENT_VARIANT && userId && !tierLoading && (
        <TierSwitchForTesting userId={userId} tier={tier} subscription={subscription} />
      )}

      {/* Network storage quota moved to the Storage settings page (NetworkStorageCard). */}

      {/* Privacy features — Stealth master + its six protections as one nested card */}
      <StealthGroupCard
        userId={userId}
        isFree={isFree}
        tier={tier}
        onGhostToggle={onIncognitoToggle}
        ghostEnabled={incognitoEnabled}
        ghostBusy={incognitoBusy}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  headerCard: { marginBottom: 12, padding: 18 },
  headerRow: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  headerLeft: { flex: 1, gap: 8 },
  headerTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    // Badge sits directly after the title (e.g. "Your plan  Lifetime"), not
    // pinned to the far right.
    justifyContent: "flex-start",
    gap: 8,
  },
  headerBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  headerBadgeText: { fontSize: 11, fontWeight: "700", letterSpacing: 0.5 },
  headerTitle: { fontSize: 18, fontWeight: "700", marginTop: 2 },
  headerDescription: { fontSize: 13, lineHeight: 18 },
  ctaButton: {
    marginTop: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 11,
    borderRadius: 10,
  },
  ctaButtonText: { fontSize: 15, fontWeight: "600" },
  rowCard: { marginBottom: 6, padding: 14 },
  lockedDim: { backgroundColor: "rgba(255,255,255,0.02)", opacity: 0.85 },
  // Master "Stealth Mode" — visually distinct (accent border + tint + action button).
  masterCard: { marginBottom: 10, padding: 14, borderWidth: 1 },
  masterTitle: { fontSize: 16, fontWeight: "700" },
  masterButton: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  masterButtonText: { fontSize: 13, fontWeight: "700" },
  // Nested "Stealth group" card — master header + six protections sharing one
  // frame, joined by a left rail so they read as a parent + children.
  stealthGroupCard: { marginBottom: 10, padding: 14, borderWidth: 1, borderRadius: 14 },
  stealthHeader: {
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "rgba(255,255,255,0.08)",
  },
  stealthSubWrap: { flexDirection: "row", marginTop: 4 },
  stealthRail: { width: 2, borderRadius: 1, marginRight: 12, marginLeft: 4, alignSelf: "stretch" },
  stealthSubCol: { flex: 1 },
  rowNested: { paddingVertical: 10 },
  nestedDivider: { height: StyleSheet.hairlineWidth, backgroundColor: "rgba(255,255,255,0.07)" },
  infoButton: { padding: 2 },
  lockChip: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },

  rowMain: { flexDirection: "row", alignItems: "center", gap: 12 },
  rowIconSquare: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  rowText: { flex: 1 },
  rowTitleLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowTitle: { fontSize: 15, fontWeight: "600" },
  rowSubtitle: { fontSize: 12, marginTop: 2, lineHeight: 16 },
  codeBox: {
    marginTop: 12,
    marginLeft: 46,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "rgba(255,255,255,0.08)",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  codeLabel: { fontSize: 11, fontWeight: "600", letterSpacing: 1 },
  codeNote: { fontSize: 12, marginTop: 6, marginHorizontal: 4 },
  codeValue: {
    fontSize: 20,
    letterSpacing: 4,
    fontWeight: "700",
    marginTop: 4,
    fontVariant: ["tabular-nums"],
  },
});
