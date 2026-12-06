/**
 * BackgroundPickerModal — choose a chat background.
 *
 * Category tabs across the top, a grid of live previews below. Every tile
 * renders the real artwork rather than a thumbnail, so what you pick is exactly
 * what you get.
 *
 * Designs above the viewer's tier stay visible but locked: seeing what Premium
 * or VIP unlocks is the point of showing them. Tapping a locked tile does
 * nothing here — the caller decides whether to route to the upgrade flow.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Image } from "expo-image";
import { Ionicons } from "@expo/vector-icons";

import { useTheme } from "@/ui/theme";
import { getTierColor } from "@/features/subscription";
import { AppModal, ThemedAlert } from "@/ui";
import type { Tier } from "@/features/subscription/types";
import { DEFAULT_SCRIM, DEFAULT_SOURCE } from "./ChatBackground";
import {
  backgroundsInCategory,
  canSelectBackground,
  DEFAULT_BACKGROUND_ID,
  findBackground,
  populatedCategories,
  type BackgroundDesign,
} from "./catalog";

/** Canonical VIP gold — never hardcode the literal at a call site. */
const VIP_COLOR = getTierColor("VIP") ?? "#FBBF24";

interface BackgroundPickerModalProps {
  visible: boolean;
  onClose: () => void;
  /** Currently applied id; null renders the default as selected. */
  currentId: string | null;
  tier: Tier;
  /** null clears back to the app default. */
  onSelect: (design: BackgroundDesign | null) => void;
  /**
   * Settings-only. When set, a pick keeps the picker open and asks whether to
   * also clear every per-DM override; the picker closes after the answer.
   *
   * The question MUST live inside this picker's AppModal: iOS presents ONE modal
   * at a time — a sibling alert raised while the picker is up or mid-dismissal is
   * silently dropped, and its stuck `visible` then blocks every later
   * presentation ("the picker won't open any more"). Nested inside the picker's
   * own Modal tree it presents fine. (The picker's onClose is deferred after the
   * alert so the two Modals don't dismiss in the same frame — Android black
   * surface. See the "apply to all" alert below.)
   */
  onApplyToAll?: () => void;
}

export function BackgroundPickerModal({
  visible,
  onClose,
  currentId,
  tier,
  onSelect,
  onApplyToAll,
}: BackgroundPickerModalProps) {
  const { theme } = useTheme();
  const categories = useMemo(() => populatedCategories(), []);
  const selectedCategory = useMemo(() => findBackground(currentId)?.category, [currentId]);
  const [activeCategory, setActiveCategory] = useState(selectedCategory ?? categories[0]?.id);
  // Carries the tapped locked design's tier too, so the padlock colour and the
  // "available on …" alert reflect the design's ACTUAL minTier (a PREMIUM design
  // must show cyan + "Premium", not the hard-coded gold VIP).
  const [lockedInfo, setLockedInfo] = useState<{ name: string; minTier: "PREMIUM" | "VIP" } | null>(
    null,
  );
  const [askApplyAll, setAskApplyAll] = useState(false);

  // Land on whatever is currently applied every time the sheet OPENS, so the
  // selected tile is on screen instead of buried behind a tab.
  //
  // Strictly on the closed→open TRANSITION, never merely "while open":
  // selectedCategory is derived from currentId, and picking a design changes
  // currentId moments later when the async write lands. With a plain
  // `if (visible)` guard that change re-ran this effect mid-session and reset
  // askApplyAll — the "Apply to all DMs?" alert flashed and self-dismissed
  // before it could be answered (and the active tab jumped underneath it).
  const wasVisible = useRef(false);
  useEffect(() => {
    if (visible && !wasVisible.current) {
      setActiveCategory(selectedCategory ?? categories[0]?.id);
      setAskApplyAll(false);
    }
    wasVisible.current = visible;
  }, [visible, selectedCategory, categories]);

  const designs = useMemo(() => {
    // VIP last: the aspirational ones sit at the bottom of each category
    // rather than interrupting the list a Premium user can actually pick from.
    const inCategory = (activeCategory ? backgroundsInCategory(activeCategory) : [])
      .slice()
      .sort((a, b) => Number(a.minTier === "VIP") - Number(b.minTier === "VIP"));
    const selected = findBackground(currentId);
    // Pin whatever is applied to the first slot in EVERY category, so you can
    // always see your current pick without hunting for its tab.
    if (!selected) return inCategory;
    return [selected, ...inCategory.filter(d => d.id !== selected.id)];
  }, [activeCategory, currentId]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        tabs: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: 12,
          gap: 8,
        },
        tab: {
          paddingHorizontal: 14,
          paddingVertical: 7,
          borderRadius: 16,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        tabActive: {
          backgroundColor: theme.colors.primary,
          borderColor: theme.colors.primary,
        },
        tabText: { fontSize: 13, fontWeight: "600", color: theme.colors.textSecondary },
        tabTextActive: { color: theme.colors.background },
        grid: {
          flexDirection: "row",
          flexWrap: "wrap",
          paddingHorizontal: 12,
          paddingBottom: 28,
          gap: 12,
        },
        gridScroll: { flexGrow: 1, flexShrink: 1 },
        cell: { width: "47%" },
        preview: {
          aspectRatio: 9 / 17,
          borderRadius: 12,
          overflow: "hidden",
          backgroundColor: theme.colors.background,
        },
        // Selection ring drawn INSIDE the tile rather than as a border on it.
        // A transparent 2px border still reserved its own strip around every
        // preview, which read as a pale frame down each side.
        previewRing: {
          ...StyleSheet.absoluteFill,
          borderWidth: 2,
          borderColor: theme.colors.primary,
          borderRadius: 12,
        },
        overlay: {
          ...StyleSheet.absoluteFill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "rgba(0,0,0,0.55)",
        },
        badge: {
          position: "absolute",
          top: 6,
          left: 6,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 5,
          backgroundColor: VIP_COLOR,
        },
        lockCenter: {
          ...StyleSheet.absoluteFill,
          alignItems: "center",
          justifyContent: "center",
        },
        lockBadge: {
          width: 30,
          height: 30,
          borderRadius: 15,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: VIP_COLOR,
        },
        badgeText: {
          fontSize: 9,
          fontWeight: "800",
          letterSpacing: 0.5,
          color: "#000000",
        },
        check: {
          position: "absolute",
          right: 6,
          bottom: 6,
          width: 20,
          height: 20,
          borderRadius: 10,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.primary,
        },
        name: {
          fontSize: 11,
          color: theme.colors.textSecondary,
          marginTop: 5,
          textAlign: "center",
        },
        defaultRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          marginHorizontal: 16,
          marginBottom: 12,
          padding: 8,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        defaultRowActive: {
          borderColor: theme.colors.primary,
        },
        defaultThumb: {
          width: 34,
          height: 52,
          borderRadius: 7,
          overflow: "hidden",
          backgroundColor: theme.colors.background,
        },
        defaultTextWrap: { flex: 1 },
        defaultTitle: { fontSize: 14, fontWeight: "600", color: theme.colors.text },
        defaultSubtitle: { fontSize: 11, color: theme.colors.textSecondary, marginTop: 1 },
        defaultCheck: {
          width: 20,
          height: 20,
          borderRadius: 10,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.primary,
          marginRight: 4,
        },
      }),
    [theme],
  );

  const renderTile = (
    key: string,
    label: string,
    selected: boolean,
    locked: boolean,
    // The lock badge colour for THIS design's tier (cyan Premium / gold VIP).
    lockColor: string,
    limited: boolean,
    onPress: () => void,
    body: React.ReactNode,
  ) => (
    <View style={styles.cell} key={key}>
      <TouchableOpacity activeOpacity={0.85} onPress={onPress} style={styles.preview}>
        {body}
        {selected ? <View style={styles.previewRing} pointerEvents="none" /> : null}
        {limited ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>VIP</Text>
          </View>
        ) : null}
        {locked ? (
          // No scrim over the artwork — the point of showing a locked design is
          // that you can see what the tier unlocks.
          <View style={styles.lockCenter} pointerEvents="none">
            <View style={[styles.lockBadge, { backgroundColor: lockColor }]}>
              <Ionicons name="lock-closed" size={14} color="#000000" />
            </View>
          </View>
        ) : null}
        {selected ? (
          <View style={styles.check}>
            <Ionicons name="checkmark" size={13} color={theme.colors.background} />
          </View>
        ) : null}
      </TouchableOpacity>
      <Text style={styles.name} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );

  const isDefaultSelected = !currentId || currentId === DEFAULT_BACKGROUND_ID;

  return (
    <>
      {/* The app's canonical sheet. Two reasons it must be this and not a
          hand-rolled Modal: it is what every other drawer uses, so it picks up
          liquid glass on the devices that have it; and react-native-actions-
          sheet renders in its own portal rather than as an RN Modal, so an
          alert raised right after a selection no longer races this sheet's
          dismissal (two RN Modals mid-transition drop the second one). */}
      <AppModal visible={visible} onClose={onClose} title="Chat background">
        {/* Wrapped rows, not a horizontal scroller. With six short labels the
            scroller only ever hid the last chip behind the sheet edge — it
            looked clipped rather than scrollable. Wrapping shows every
            category at once, which is the whole point of the row.

            "Default" leads the row rather than sitting in the grid: it is not
            a design, it has no artwork to preview, and repeating it at the top
            of every category was noise. */}
        <View style={styles.tabs}>
          {categories.map(c => {
            const active = c.id === activeCategory;
            return (
              <TouchableOpacity
                key={c.id}
                onPress={() => setActiveCategory(c.id)}
                style={[styles.tab, active && styles.tabActive]}
              >
                <Text style={[styles.tabText, active && styles.tabTextActive]}>{c.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* "Default" as a slim full-width row between the tabs and the grid —
            not a tile. It is not a design: it means "no background", so it gets
            list-row treatment (thumbnail of the exact default the chat paints,
            label, checkmark) and stays visible in every category. */}
        <TouchableOpacity
          activeOpacity={0.85}
          style={[styles.defaultRow, isDefaultSelected && styles.defaultRowActive]}
          onPress={() => {
            onSelect(null);
            if (onApplyToAll) {
              setAskApplyAll(true);
              return;
            }
            onClose();
          }}
        >
          <View style={styles.defaultThumb}>
            <Image
              source={DEFAULT_SOURCE}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
            <View style={[StyleSheet.absoluteFill, { backgroundColor: DEFAULT_SCRIM }]} />
          </View>
          <View style={styles.defaultTextWrap}>
            <Text style={styles.defaultTitle}>Default</Text>
            <Text style={styles.defaultSubtitle}>Standard chat look</Text>
          </View>
          {isDefaultSelected ? (
            <View style={styles.defaultCheck}>
              <Ionicons name="checkmark" size={13} color={theme.colors.background} />
            </View>
          ) : null}
        </TouchableOpacity>

        <ScrollView style={styles.gridScroll}>
          <View style={styles.grid}>
            {designs.map(design => {
              const locked = !canSelectBackground(tier, design);
              return renderTile(
                design.id,
                design.name,
                currentId === design.id,
                locked,
                getTierColor(design.minTier) ?? VIP_COLOR,
                design.limited,
                () => {
                  if (locked) {
                    setLockedInfo({ name: design.name, minTier: design.minTier });
                    return;
                  }
                  onSelect(design);
                  if (onApplyToAll) {
                    setAskApplyAll(true);
                    return;
                  }
                  onClose();
                },
                <Image
                  source={design.asset}
                  style={StyleSheet.absoluteFill}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />,
              );
            })}
          </View>
        </ScrollView>

        {/* Both alerts render INSIDE the drawer — see onApplyToAll above for
            why a sibling Modal never presents on iOS. */}
        <ThemedAlert
          visible={lockedInfo !== null}
          title={`${lockedInfo?.minTier === "VIP" ? "VIP" : "Premium"} background`}
          message={
            lockedInfo
              ? `${lockedInfo.name} is available on ${lockedInfo.minTier === "VIP" ? "VIP" : "Premium"}.`
              : ""
          }
          buttons={[{ text: "OK", style: "default", onPress: () => setLockedInfo(null) }]}
          onDismiss={() => setLockedInfo(null)}
        />
        <ThemedAlert
          visible={askApplyAll}
          dismissable={false}
          title="Apply to all DMs?"
          message="Some DMs may have a background of their own. Keep those as they are, or replace them all with your new default?"
          buttons={[
            {
              text: "Keep them",
              style: "cancel",
              // Close the alert now, but DEFER closing the picker (AppModal): both
              // this alert and the picker are RN <Modal>s, and dismissing two in
              // the same frame leaves a black surface on Android. Let the alert's
              // window tear down first, then close the picker.
              onPress: () => {
                setAskApplyAll(false);
                setTimeout(onClose, 300);
              },
            },
            {
              text: "Apply to all",
              style: "destructive",
              onPress: () => {
                setAskApplyAll(false);
                onApplyToAll?.();
                setTimeout(onClose, 300);
              },
            },
          ]}
          // dismissable={false} → only a button can close this; onDismiss fires
          // from the button press, so it just clears the alert (the button's
          // onPress owns the deferred picker close).
          onDismiss={() => setAskApplyAll(false)}
        />
      </AppModal>
    </>
  );
}
