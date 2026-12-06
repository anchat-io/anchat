/**
 * ShareIntentHost: the app as a target of the system share sheet.
 *
 * Another app's "Share → AnChat" reaches the app as a payload (expo-share-intent:
 * a Share Extension and the App Group on iOS, an ACTION_SEND intent on Android).
 * This host is the ONE place that receives it:
 *
 *   1. `useShareIntent` yields the payload on a cold start and on a warm one.
 *   2. `decideIntake` (shareIntake.ts) holds it until the app is the person's to
 *      show it in: the App Lock passed and an account live and serving
 *      (`useDeviceServing`). A share made while locked or signed out waits.
 *   3. A "Share to…" picker lists the person's own chats (the chat list's own
 *      flow and rows). Choosing one STAGES the files (`takeSharedFiles`) and hands
 *      them to that chat's composer (`incomingShare`), which makes them pending
 *      attachments under its own limit. The person adds a caption and taps send:
 *      NOTHING IS SENT HERE.
 *   4. A shared link or text takes the same road: the picker, then that chat's
 *      composer, where it joins the text already typed. It is never sent on its
 *      own: the person edits it and taps send.
 *
 * What the share sheet left is deleted when nobody holds it: when the picker is
 * dismissed, when a payload is replaced or taken, and at the next launch.
 */

import * as Linking from "expo-linking";
import { getShareExtensionKey, ShareIntentModule, useShareIntent } from "expo-share-intent";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { ChatListContainer } from "@/features/chats/components/ChatListContainer";
import { useChatListFlow } from "@/features/chats/hooks/useChatListFlow";
import { logger } from "@/infrastructure/logger";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { showAlert } from "@/shared/alert";
import { AttachmentNotSavedError } from "@/shared/attachmentErrors";
import {
  formatUserError,
  humanizeUploadError,
  shareNoLongerAvailable,
  shareNotReceived,
} from "@/shared/errorMessages";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { lockStandingOf } from "@/shared/presenceGate";
import { activeMediaAccount } from "@/shared/mediaPaths";
import { discardPickedCopy } from "@/shared/pickedCopies";
import { setIncomingShare } from "@/state/stores/incomingShare";
import { AppModal } from "@/ui/AppModal";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { useTheme } from "@/ui/theme";
import { sendCapOf } from "@/ui/ChatInput/useAttachmentPicker";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import {
  appMayShow,
  decideIntake,
  receivedShareOf,
  shareArrivalFields,
  shareErrorOf,
  type PickerShare,
  type SharedFile,
} from "./shareIntake";
import { shareFileOps, sweepShareInbox, sweepStagedShares } from "./shareFileOps";
import { shareRefusalTexts } from "./shareRefusals";
import { discardSharedSources, takeSharedFiles } from "./takeSharedFiles";

/** The launch is decided once per process: a remount of the host is not a launch. */
let launchSweepStarted = false;

/** One sweep of an account's staged shares per process, awaited by the first pick. */
const stagedSweeps = new Map<string, Promise<void>>();
function stagedSweepOnce(accountId: string): Promise<void> {
  let sweep = stagedSweeps.get(accountId);
  if (!sweep) {
    sweep = sweepStagedShares(accountId);
    stagedSweeps.set(accountId, sweep);
  }
  return sweep;
}

/**
 * Whether THIS launch is the share's own: its files are already in the inbox and
 * must not be swept as strays. iOS names it in the URL the extension opens the
 * app with; Android in the module's pending flag, which only the host's own
 * `useShareIntent` clears — so it is read before that hook runs.
 */
async function launchedByShare(): Promise<boolean> {
  if (Platform.OS === "android") {
    return ShareIntentModule?.hasShareIntent(getShareExtensionKey({})) === true;
  }
  const url = await Linking.getInitialURL();
  return url?.includes("dataUrl=") === true;
}

export function ShareIntentHost() {
  // Read before `useShareIntent` mounts: its first call clears the Android flag.
  const launchShareRef = useRef<Promise<boolean> | null>(null);
  if (launchShareRef.current === null) launchShareRef.current = launchedByShare();

  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId ?? undefined);
  const { isAuthenticated: unlocked, isResolving, canGate } = useBiometricAuth();
  const lock = lockStandingOf({ resolving: isResolving, holdsLock: canGate, unlocked });

  // The payload stays held across a trip to the background: a share made while
  // the app is locked must still be here after the person unlocks it.
  const { shareIntent, resetShareIntent, error } = useShareIntent({ resetOnBackground: false });
  const received = useMemo(() => receivedShareOf(shareIntent), [shareIntent]);

  // Each step of a hand-over is said, by kind and count only (never a name or a
  // path): an arrival, the take (`share.taken`, `share.handed_over`), the composer's pickup
  // (ChatInput `share.composer_took`). A share that vanishes between them is then
  // visible in the log as the step that did not follow.
  useEffect(() => {
    if (received) logger.info("share.arrived", shareArrivalFields(received));
  }, [received]);
  const verdict = decideIntake({ received, lock, serving });
  const mayShow = appMayShow(lock, serving);

  // At launch: whatever the share sheet left that nobody holds goes, unless this
  // very launch is a share's (then its payload's arrival sweeps the others).
  useEffect(() => {
    if (launchSweepStarted) return;
    launchSweepStarted = true;
    void (async () => {
      if (await launchShareRef.current) return;
      await sweepShareInbox([]);
      // Its UserDefaults entry (iOS) points at files that are gone now.
      resetShareIntent();
    })().catch(err => logger.error("share.launch_sweep_failed", { err }));
  }, [resetShareIntent]);

  // The account's staged shares of an earlier process, once per account.
  useEffect(() => {
    if (!userId || !serving) return;
    void stagedSweepOnce(userId).catch(err => logger.error("share.staged_sweep_failed", { err }));
  }, [userId, serving]);

  // The files held change as payloads arrive, are taken or are dismissed. What
  // is no longer held is deleted (a taken file is gone already: idempotent), and
  // an arrival sweeps every stray that is not part of it.
  const heldRef = useRef<readonly SharedFile[]>([]);
  useEffect(() => {
    const next = received?.kind === "files" ? received.files : [];
    const nextPaths = new Set(next.map(file => file.path));
    const dropped = heldRef.current.filter(file => !nextPaths.has(file.path));
    heldRef.current = next;
    void (async () => {
      await discardSharedSources(dropped, shareFileOps);
      if (received) await sweepShareInbox(next);
    })().catch(err => logger.error("share.release_failed", { err }));
  }, [received]);

  // A native error is a broken hand-over, said and logged, never an empty picker.
  useEffect(() => {
    if (!error || !mayShow) return;
    const failure = shareErrorOf(error);
    if (failure.kind === "unreadable") {
      // Not a fault of ours: the sender's grant is gone.
      logger.info("share.unreadable", { cause: failure.cause });
      showAlert("Couldn't share", formatUserError(shareNoLongerAvailable));
    } else {
      logger.error("share.native_error", { error: failure.error });
      showAlert("Couldn't share", formatUserError(shareNotReceived));
    }
    resetShareIntent();
  }, [error, mayShow, resetShareIntent]);

  // An arrival with nothing readable: refused by name, dropped.
  const refusedRef = useRef<typeof received>(null);
  useEffect(() => {
    if (verdict.step !== "refuse" || refusedRef.current === received) return;
    refusedRef.current = received;
    showAlert("Can't share this", formatUserError(shareNotReceived));
    resetShareIntent();
  }, [verdict, received, resetShareIntent]);

  const onDismiss = useCallback(() => resetShareIntent(), [resetShareIntent]);

  if (verdict.step !== "picker" || !userId) return null;
  return (
    <SharePicker
      accountId={userId}
      share={verdict.share}
      onDismiss={onDismiss}
      onTaken={resetShareIntent}
    />
  );
}

interface SharePickerProps {
  accountId: string;
  share: PickerShare;
  /** Closed without a choice. */
  onDismiss: () => void;
  /** A chat was chosen and the share handed to its composer (or failed and said so). */
  onTaken: () => void;
}

/** The "Share to…" picker: the person's own chats, searchable, nothing previewed. */
function SharePicker({ accountId, share, onDismiss, onTaken }: SharePickerProps) {
  const { theme } = useTheme();
  const router = useGuardedRouter();
  const [busy, setBusy] = useState(false);
  const {
    pinnedConversations,
    mainListConversations,
    loading,
    searchQuery,
    setSearchQuery,
    appliedSearchQuery,
    handleRefresh,
  } = useChatListFlow({ userId: accountId });

  // Searching widens the main list to pinned chats already; without a query the
  // pinned ones are listed first, as the chats screen draws them above the list.
  const chats = useMemo(
    () =>
      appliedSearchQuery.trim()
        ? mainListConversations
        : [...pinnedConversations, ...mainListConversations],
    [appliedSearchQuery, pinnedConversations, mainListConversations],
  );

  const onPick = useCallback(
    async (item: ConversationSummary) => {
      if (busy) return;
      setBusy(true);
      const conversationId = item.conversation.conversation_id;
      try {
        if (!conversationId) throw new Error("[share] the chosen chat has no conversation id");
        if (share.kind === "text") {
          // Nothing to stage: the text goes to the composer as it is, unsent.
          const replaced = setIncomingShare({
            accountId,
            conversationId,
            attachments: [],
            text: share.text,
          });
          logger.info("share.taken", {
            kind: "text",
            attachments: 0,
            refusals: 0,
            has_text: true,
          });
          logger.info("share.handed_over", { replaced_untaken: replaced !== null });
          for (const old of replaced?.attachments ?? []) void discardPickedCopy(old.uri);
          router.push(`/chat/${conversationId}`);
          return;
        }
        await stagedSweepOnce(accountId);
        if (activeMediaAccount() !== accountId) {
          throw new Error("[share] the open account changed before a chat was chosen");
        }
        const taken = await takeSharedFiles(
          { accountId, files: share.files, capBytes: await sendCapOf(accountId) },
          shareFileOps,
        );
        const handedOver = taken.attachments.length > 0 || share.text !== null;
        logger.info("share.taken", {
          kind: "files",
          files: share.files.length,
          attachments: taken.attachments.length,
          refusals: taken.refusals.map(r =>
            r.kind === "unreadable" ? `unreadable_${r.why}` : r.kind,
          ),
          has_text: share.text !== null,
          handed_over: handedOver,
        });
        if (taken.refusals.length > 0) {
          showAlert("Some files weren't added", shareRefusalTexts(taken.refusals).join("\n\n"));
        }
        if (handedOver) {
          const replaced = setIncomingShare({
            accountId,
            conversationId,
            attachments: taken.attachments,
            text: share.text,
          });
          logger.info("share.handed_over", { replaced_untaken: replaced !== null });
          for (const old of replaced?.attachments ?? []) void discardPickedCopy(old.uri);
          router.push(`/chat/${conversationId}`);
        }
      } catch (err) {
        logger.error("share.take_failed", { err });
        showAlert(
          "Couldn't share",
          formatUserError(
            err instanceof AttachmentNotSavedError ? humanizeUploadError(err) : shareNotReceived,
          ),
        );
      } finally {
        // Whatever the outcome the share is no longer held: what was not taken is deleted.
        onTaken();
        setBusy(false);
      }
    },
    [accountId, busy, share, onTaken, router],
  );

  const styles = useMemo(() => createStyles(theme), [theme]);
  return (
    <AppModal visible onClose={onDismiss} title={shareTitle(share)}>
      <View style={styles.searchBox}>
        <PrivateTextInput
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search chats"
          placeholderTextColor={theme.colors.textSecondary}
          style={styles.searchInput}
          autoCapitalize="none"
          returnKeyType="search"
        />
      </View>
      <View style={styles.list} pointerEvents={busy ? "none" : "auto"}>
        <ChatListContainer
          summaries={chats}
          loading={loading}
          refreshing={false}
          onChatPress={onPick}
          onRefresh={handleRefresh}
          hideMessagePreview
          emptyStateText="No chats to share to"
          searchQuery={appliedSearchQuery}
        />
      </View>
    </AppModal>
  );
}

function shareTitle(share: PickerShare): string {
  if (share.kind === "text") return "Share to…";
  const count = share.files.length;
  return count === 1 ? "Share 1 file to…" : `Share ${count} files to…`;
}

function createStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    searchBox: { paddingHorizontal: 16, paddingVertical: 12 },
    searchInput: {
      color: theme.colors.text,
      backgroundColor: theme.colors.surface,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 16,
    },
    list: { flex: 1 },
  });
}
