/**
 * ReportScreen — report a USER or a PUBLIC GROUP to AnChat.
 *
 * Reached from a user's profile, a chat's menu (a DM reports the person, a
 * public group the group) and a public group's profile; never from a message.
 * The reporter fills in:
 *   1. the kind (required);
 *   2. a description (required, 10-1000 characters);
 *   3. up to 3 screenshots from the gallery, re-encoded on the phone with every
 *      metadata field removed (`prepareScreenshot`);
 *   4. "Also block" (on by default for a person).
 * The preview shows EXACTLY what is sealed (`reportPreviewOf` over the one
 * `ReportContent` the seal is made from). The report is sealed on the phone to
 * AnChat's report key, so only AnChat can read it; a build with no key pinned
 * says reports are unavailable, by name, and sends nothing.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import InnerGlassHeader from "@/ui/InnerGlassHeader/InnerGlassHeader";
import { IconSymbol } from "@/ui/IconSymbol";
import { Stack, useLocalSearchParams } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import { useAuthUser } from "@/shared/hooks";
import { showAlert } from "@/shared/alert";
import { generateUUID } from "@/shared/uuid";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { useTheme } from "@/ui/theme";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { randomBytes } from "@/data/crypto/core";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { writeReportFile, discardReportFile } from "@/data/attachments/outgoingFiles";
import { submitReport, ReportInputError } from "@/core/use-cases/reports/submitReport";
import { blockGroup as blockGroupUseCase } from "@/core/use-cases/blocks";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import { REPORT_KINDS, REPORT_KIND_LABELS, type ReportKind } from "../reportKinds";
import {
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  descriptionCounter,
  ReportKeyNotPinnedError,
  SCREENSHOTS_MAX,
  ScreenshotsTooLargeError,
  reportKeyFor,
  type ReportContent,
  type ReportTarget,
} from "../reportSeal";
import { reportPreviewOf } from "../reportPreview";
import { prepareScreenshot } from "../prepareScreenshot";

/** The words after a report is sent (the website's: within 24 hours). */
export const REPORT_SENT_TEXT = "Thanks. AnChat reviews reports within 24 hours.";
export const REPORT_UNAVAILABLE_TEXT = "Reports are unavailable in this version of AnChat.";
export const SCREENSHOTS_TOO_LARGE_TEXT = "Screenshots too large";
export const REPORT_EXPLANATION =
  "Your report is sealed on your phone so that only AnChat can read it. It holds what you see below and nothing else: no messages, nothing from your device.";

export default function ReportScreen() {
  const params = useLocalSearchParams<{ kind?: string; id?: string }>();
  const { theme } = useTheme();
  const router = useGuardedRouter();
  const infra = useInfra();
  const { userId } = useAuthUser();
  const { blockUser } = useBlockedUsersContext();
  const { launchImageLibraryAsync } = useSafeImagePicker();

  const targetKind = params.kind === "group" ? "group" : params.kind === "user" ? "user" : null;
  const targetId = typeof params.id === "string" ? params.id : "";

  const [target, setTarget] = useState<ReportTarget | null>(null);
  const [kind, setKind] = useState<ReportKind | null>(null);
  const [description, setDescription] = useState("");
  const [shots, setShots] = useState<Uint8Array[]>([]);
  const [alsoBlock, setAlsoBlock] = useState(targetKind === "user");
  const [busy, setBusy] = useState(false);
  const [reportId] = useState(() => generateUUID());
  const [madeAt] = useState(() => Date.now());
  // The reporter commitment's nonce: drawn once, the same in the preview and the seal.
  const [reporterNonce] = useState(() => toHex(randomBytes(32)));

  const keyPinned = useMemo(() => {
    try {
      reportKeyFor(ENV.NAMESPACE_ID);
      return true;
    } catch (err) {
      if (err instanceof ReportKeyNotPinnedError) return false;
      throw err;
    }
  }, []);

  // The target as this device holds it: a person's name (peerDisplayName), a public group's name and slug.
  useEffect(() => {
    if (!infra || !targetKind || !targetId) return;
    let cancelled = false;
    const load = async () => {
      if (targetKind === "user") {
        const user = await infra.userRepo.findById(targetId);
        if (!cancelled) setTarget({ kind: "user", user_id: targetId, name: peerDisplayName(user) });
      } else {
        const conv = await infra.conversationRepo.findById(targetId);
        if (cancelled) return;
        if (!conv || Number(conv.is_public) !== 1) {
          // Only a public group is reported as a group: a private one's people are reported
          // from their own profiles.
          setTarget(null);
          return;
        }
        setTarget({
          kind: "group",
          conversation_id: targetId,
          name: conv.name ?? null,
          slug: conv.slug ?? null,
        });
      }
    };
    load().catch((err: unknown) => logger.error("[Report] report.target_read_failed", { err }));
    return () => {
      cancelled = true;
    };
  }, [infra, targetKind, targetId]);

  // The ONE content the preview draws and the seal is made from.
  const trimmed = description.trim();
  const content: ReportContent | null = useMemo(() => {
    if (!target || !kind || !userId) return null;
    return {
      report_id: reportId,
      reporter_user_id: userId,
      reporter_nonce: reporterNonce,
      kind,
      description: trimmed,
      made_at: madeAt,
      target,
      screenshots: shots,
    };
  }, [target, kind, userId, reportId, reporterNonce, trimmed, madeAt, shots]);
  const preview = content ? reportPreviewOf(content) : null;
  const descriptionLength = [...trimmed].length;
  const ready =
    content !== null &&
    descriptionLength >= DESCRIPTION_MIN &&
    descriptionLength <= DESCRIPTION_MAX;

  const addScreenshot = useCallback(async () => {
    if (shots.length >= SCREENSHOTS_MAX || !userId) return;
    const result = await launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: false,
      quality: 1,
    });
    const asset = result.canceled ? null : result.assets?.[0];
    if (!asset) return;
    try {
      const bytes = await prepareScreenshot(asset, userId);
      setShots(prev => (prev.length >= SCREENSHOTS_MAX ? prev : [...prev, bytes]));
    } catch (err) {
      logger.error("[Report] report.screenshot_failed", { err });
      showAlert("Report", "That screenshot could not be added.");
    }
  }, [shots.length, launchImageLibraryAsync, userId]);

  const send = useCallback(async () => {
    if (!content || !ready || busy || !userId) return;
    setBusy(true);
    try {
      const live = getLocalFirstInfra();
      await submitReport(
        {
          reportId: content.report_id,
          reporterUserId: userId,
          namespace: ENV.NAMESPACE_ID,
          kind: content.kind,
          description: content.description,
          target: content.target,
          screenshots: content.screenshots,
        },
        {
          db: live.db,
          outbox: live.outboxRepo,
          writeSealed: writeReportFile,
          discardSealed: discardReportFile,
          now: () => content.made_at,
          newNonce: () => content.reporter_nonce,
        },
      );
      if (alsoBlock) {
        if (content.target.kind === "user") await blockUser(content.target.user_id);
        else
          await blockGroupUseCase(
            { userId, conversationId: content.target.conversation_id },
            {
              db: live.db,
              blockRepo: live.blockRepo,
              participantRepo: live.participantRepo,
              outbox: live.outboxRepo,
            },
          );
      }
      showAlert("Report", REPORT_SENT_TEXT);
      router.back();
    } catch (err) {
      if (err instanceof ScreenshotsTooLargeError) showAlert("Report", SCREENSHOTS_TOO_LARGE_TEXT);
      else if (err instanceof ReportKeyNotPinnedError) showAlert("Report", REPORT_UNAVAILABLE_TEXT);
      else if (err instanceof ReportInputError)
        showAlert("Report", "Check the kind and the description.");
      else {
        logger.error("[Report] report.submit_failed", { err });
        showAlert("Report", "The report could not be made. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }, [content, ready, busy, userId, alsoBlock, blockUser, router]);

  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const formShown = keyPinned && !!targetKind && !(targetId && target === null);
  return (
    <View style={[styles.screen, { backgroundColor: c.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Report" onBackPress={() => router.back()} />
      <ScrollView
        contentContainerStyle={[
          styles.body,
          { paddingTop: insets.top + 72, paddingBottom: formShown ? 120 + insets.bottom : 48 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {!keyPinned ? (
          <Text style={[styles.text, { color: c.text }]} testID="report-unavailable">
            {REPORT_UNAVAILABLE_TEXT}
          </Text>
        ) : !formShown ? (
          <Text style={[styles.text, { color: c.textSecondary }]}>
            {targetKind === "group" ? "Only a public group can be reported as a group." : ""}
          </Text>
        ) : (
          <>
            {/* What a report is: sealed on the phone, nothing else of the device. */}
            <View
              style={[
                styles.note,
                { backgroundColor: c.backgroundSecondary, borderColor: c.border },
              ]}
            >
              <IconSymbol name="lock.fill" size={14} color={c.primary} />
              <Text style={[styles.noteText, { color: c.textSecondary }]}>
                {REPORT_EXPLANATION}
              </Text>
            </View>

            <Text style={[styles.heading, { color: c.textSecondary }]}>WHAT IS WRONG</Text>
            <View
              style={[
                styles.group,
                { backgroundColor: c.backgroundSecondary, borderColor: c.border },
              ]}
            >
              {REPORT_KINDS.map((k, i) => {
                const selected = kind === k;
                return (
                  <Pressable
                    key={k}
                    onPress={() => setKind(k)}
                    style={({ pressed }) => [
                      styles.choice,
                      i > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: c.border,
                      },
                      pressed && styles.pressed,
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                  >
                    <Text style={[styles.choiceText, { color: c.text }]}>
                      {REPORT_KIND_LABELS[k]}
                    </Text>
                    <View
                      style={[
                        styles.radio,
                        { borderColor: selected ? c.primary : c.border },
                        selected && { backgroundColor: c.primary },
                      ]}
                    >
                      {selected ? (
                        <IconSymbol name="checkmark" size={12} color={c.background} />
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.heading, { color: c.textSecondary }]}>WHAT HAPPENED</Text>
            <PrivateTextInput
              value={description}
              onChangeText={setDescription}
              multiline
              maxLength={DESCRIPTION_MAX}
              placeholder={`Describe what happened (at least ${DESCRIPTION_MIN} characters)`}
              placeholderTextColor={c.textSecondary}
              style={[
                styles.input,
                { color: c.text, borderColor: c.border, backgroundColor: c.backgroundSecondary },
              ]}
            />
            <Text
              style={[
                styles.small,
                {
                  color: descriptionCounter(descriptionLength).short ? c.warning : c.textSecondary,
                },
              ]}
            >
              {descriptionCounter(descriptionLength).text}
            </Text>

            <Text style={[styles.heading, { color: c.textSecondary }]}>
              SCREENSHOTS · UP TO {SCREENSHOTS_MAX}
            </Text>
            <View style={styles.shots}>
              {shots.map((s, i) => (
                <Pressable
                  key={i}
                  onPress={() => setShots(prev => prev.filter((_, j) => j !== i))}
                  accessibilityLabel="Remove screenshot"
                  style={styles.shotWrap}
                >
                  <Image
                    source={{ uri: `data:image/jpeg;base64,${toBase64(s)}` }}
                    style={styles.shot}
                  />
                  <View style={[styles.shotRemove, { backgroundColor: c.background }]}>
                    <IconSymbol name="xmark" size={10} color={c.text} />
                  </View>
                </Pressable>
              ))}
              {shots.length < SCREENSHOTS_MAX && (
                <Pressable
                  onPress={() => void addScreenshot()}
                  style={({ pressed }) => [
                    styles.shot,
                    styles.add,
                    { borderColor: c.border, backgroundColor: c.backgroundSecondary },
                    pressed && styles.pressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Add a screenshot"
                >
                  <IconSymbol name="plus" size={22} color={c.primary} />
                </Pressable>
              )}
            </View>

            <View
              style={[
                styles.group,
                styles.blockRow,
                { backgroundColor: c.backgroundSecondary, borderColor: c.border },
              ]}
            >
              <IconSymbol name="hand.raised.fill" size={16} color={c.error} />
              <Text style={[styles.choiceText, { color: c.text, flex: 1 }]}>Also block</Text>
              <Switch value={alsoBlock} onValueChange={setAlsoBlock} />
            </View>

            {preview && (
              <View
                style={[
                  styles.preview,
                  { borderColor: c.border, backgroundColor: c.backgroundSecondary },
                ]}
                testID="report-preview"
              >
                <Text style={[styles.heading, styles.previewHeading, { color: c.textSecondary }]}>
                  WHAT ANCHAT WILL RECEIVE
                </Text>
                <Text style={[styles.text, { color: c.text }]}>About: {preview.target}</Text>
                <Text style={[styles.text, { color: c.text }]}>Kind: {preview.kind}</Text>
                <Text style={[styles.text, { color: c.text }]}>{preview.description}</Text>
                <Text style={[styles.small, styles.previewSmall, { color: c.textSecondary }]}>
                  {preview.screenshots.length} screenshot(s), without location or device details
                </Text>
              </View>
            )}
          </>
        )}
      </ScrollView>

      {formShown ? (
        <View
          style={[
            styles.footer,
            {
              paddingBottom: insets.bottom + 12,
              backgroundColor: c.background,
              borderTopColor: c.border,
            },
          ]}
        >
          <Pressable
            onPress={() => void send()}
            disabled={!ready || busy}
            style={({ pressed }) => [
              styles.send,
              { backgroundColor: ready && !busy ? c.error : c.border },
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
          >
            <Text style={styles.sendText}>{busy ? "Sending…" : "Send report"}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 16, gap: 8 },
  text: { fontSize: 14, lineHeight: 20 },
  note: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noteText: { flex: 1, fontSize: 13, lineHeight: 19 },
  heading: { fontSize: 12, fontWeight: "600", letterSpacing: 0.6, marginTop: 18, marginLeft: 4 },
  small: { fontSize: 12, alignSelf: "flex-end" },
  group: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 14,
    paddingHorizontal: 14,
  },
  choiceText: { flex: 1, fontSize: 15 },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { opacity: 0.7 },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
    minHeight: 120,
    fontSize: 15,
    textAlignVertical: "top",
  },
  shots: { flexDirection: "row", gap: 10 },
  shotWrap: { position: "relative" },
  shot: { width: 88, height: 88, borderRadius: 12 },
  shotRemove: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    opacity: 0.85,
  },
  add: { borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  blockRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginTop: 18,
  },
  preview: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 14,
    gap: 4,
    marginTop: 18,
  },
  previewHeading: { marginTop: 0, marginLeft: 0, marginBottom: 4 },
  previewSmall: { alignSelf: "flex-start", marginTop: 4 },
  footer: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingTop: 12,
    paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  send: { borderRadius: 14, paddingVertical: 15, alignItems: "center" },
  sendText: { color: "#FFFFFF", fontWeight: "600", fontSize: 16 },
});
