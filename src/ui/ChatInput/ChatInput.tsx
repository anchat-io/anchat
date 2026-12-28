import { useTheme } from "@/ui/theme";
import { adoptRecordedVoiceMemo } from "@/shared/plainMedia";
import { discardPresealedUpload } from "@/shared/presealedMemos";
import { discardPickedCopy } from "@/shared/pickedCopies";
import { IconSymbol } from "@/ui/IconSymbol";
import { ImagePreview } from "./ImagePreview";
import { MultiAttachmentPreview, type PendingAttachment } from "./MultiAttachmentPreview";
export type { PendingAttachment } from "./MultiAttachmentPreview";
import { useAttachmentPicker } from "./useAttachmentPicker";
import { subscribeIncomingShare, takeIncomingShare } from "@/state/stores/incomingShare";
import { useIsFocused } from "expo-router";
import { VoiceMemo, VoiceMemoPreview } from "@/ui/VoiceMemoPreview";
import { voiceMemoSendRefusal, type VoiceMemoLoadState } from "@/shared/voiceMemoLoad";
import { useKeyboardHeight } from "@/shared/hooks/useKeyboardHeight";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { messageLengthState } from "@/shared/constants/messageLimits";
import { useSingleFlight } from "@/shared/hooks/useSingleFlight";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import { getVoiceMaskSnapshot, getVoiceFx, OFF_EFFECT } from "@/features/voiceMask";
import { logger } from "@/infrastructure/logger";
import * as FileSystem from "expo-file-system/legacy";
import {
  formatUserError,
  humanizeUploadError,
  shareChatCannotReceive,
} from "@/shared/errorMessages";
import { withSharedText } from "@/shared/sharedText";
// Native on iOS, ThemedAlert on Android — a raw react-native Alert renders as an
// off-theme grey Material dialog.
import { showAlert } from "@/shared/alert";
import { setAudioModeAsync } from "expo-audio";
import { ensureGranted } from "@/infrastructure/permissions";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { DeviceEventEmitter, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  PrivateGestureTextInput,
  PrivateTextInput,
  type PrivateTextInputRef,
} from "@/ui/PrivateTextInput";

// The gesture-handler wrapper on Android fixes text selection with
// react-native-keyboard-controller. Both are the private input.
const ComposerTextInput = Platform.OS === "android" ? PrivateGestureTextInput : PrivateTextInput;
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import {
  fireHaptic,
  Pressable as PressablePrimitive,
  reducedFade,
  springFor,
  useReducedMotion,
} from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { styles } from "./ChatInput.styles";

import { MentionSuggestions } from "./MentionSuggestions";
import { isMentionCandidate } from "./mentionEligibility";
import { mentionTriggerAt } from "./mentionTrigger";
import type { Message, User } from "@/db/types";
import { ReplyInputBar } from "@/ui/ReplyInputBar";
import { LinkPreviewCard } from "@/ui/LinkPreviewCard/LinkPreviewCard";
import { LinkPreviewLoadingCard } from "@/ui/LinkPreviewCard/LinkPreviewLoadingCard";
import type { LinkPreview } from "@/shared/linkPreviewShape";
import { ExpandedComposer } from "./ExpandedComposer";
import { afterTake, endsTakeOnSystemEnd, TakeStop } from "./voiceMemoTakeEnd";
import { knownPeerName } from "@/shared/formatters/userDisplay";

/** A live recorder reports progress well inside this; a dead one reports none at all. */
const RECORD_STALL_TIMEOUT_MS = 1500;

/**
 * How many times a take that produced ZERO milliseconds is re-acquired before the
 * user is told the microphone did not respond.
 *
 * Detection alone (the stall watchdog) leaves the user with one option:
 * press record again — which, on a wedged audio session, usually fails the same
 * way. The industry answer to a device that reports itself unavailable is
 * verify → reset the session → re-acquire → retry, BOUNDED.
 * react-native-audio-recorder-player, the most-used RN recorder, is an empirical
 * monument to exactly this: it checks the Bool that `record()` returns and, up to
 * 3 attempts, does setActive(false) → setCategory(…, mode:) → setActive(true) →
 * +0.3 s → try again. Its own error string names the condition: "Audio session
 * was hijacked by another app". WebRTC does the same shape a layer down —
 * `AudioDeviceIOS::HandleInterruptionEnd` tears the audio unit down and rebuilds
 * it rather than resuming.
 *
 * 2 re-acquires + the original take = 3 attempts, matching that prior art.
 *
 * This is NOT a blind retry loop papering over an error: it is gated on a
 * positive, MEASURED signal (zero milliseconds produced by the recorder itself),
 * it is bounded, every attempt is logged, and the failure is still surfaced with
 * MEDIA-012 once the attempts are spent. A healthy recorder never reaches it.
 */
const RECORD_MAX_REACQUIRE_ATTEMPTS = 2;

/**
 * Settle window between handing the audio session back and asking for it again.
 * 0.3 s is what react-native-audio-recorder-player waits before its retry; the
 * route change is asynchronous inside CoreAudio and re-arming instantly tends to
 * land on the same broken route.
 */
const RECORD_REACQUIRE_SETTLE_MS = 300;

/** How often the arming wait re-reads the recorder's reported duration. */
const RECORD_PROGRESS_CHECK_MS = 100;

/**
 * What a send came to: `sent`, or `not_sent` — refused before it was written, and
 * the screen has already told the person why. Two facts, so the voice memo keeps a
 * memo that was not sent instead of clearing it as if it had been.
 */
export type MessageSendOutcome = "sent" | "not_sent";

interface ChatInputProps {
  onSendMessage: (
    content: string,
    type: "TEXT" | "AUDIO" | "IMAGE" | "VIDEO" | "FILE",
    metadata?: any,
  ) => Promise<MessageSendOutcome>;
  /** `handedOver`: the message is painted now, in this tick — the preview leaves with it. */
  onSendMultipleAttachments?: (
    attachments: PendingAttachment[],
    caption: string | undefined,
    metadata: any,
    handedOver: () => void,
  ) => void | Promise<void>;
  disabled?: boolean;
  disabledMessage?: string;
  /**
   * Out of sight and out of reach while something else takes the composer's
   * slot (a read-only room's bar): kept mounted, so the draft — text, pending
   * attachments, a recorded memo — is there again when the composer comes back.
   */
  hidden?: boolean;
  /** Ghost_trail_exempt is per-conversation, so it rides here. */
  participants?: (User & { ghost_trail_exempt?: boolean })[];
  /** Which conversation this composer belongs to — the Voice Mask
   *  exception is per-conversation, so recording has to know. */
  conversationId?: string;
  isGroup?: boolean;
  /** Message being replied to (if any) */
  replyingTo?: Message | null;
  /** Display name of the message being replied to */
  replyingSenderName?: string;
  /** Callback when user cancels the reply */
  onCancelReply?: () => void;
  /** Whether attachment is currently uploading */
  isUploadingAttachment?: boolean;
  /** Upload progress percentage (0-100) */
  attachmentUploadProgress?: number;
  /** Callback to cancel ongoing upload */
  onCancelUpload?: () => void;
  /**
   * Told the draft's text whenever it changes: the screen asks for the preview
   * of its first link while it is composed, never at the send.
   */
  onDraftTextChange?: (text: string) => void;
  /** The draft's link preview, when it is ready: drawn above the field. */
  draftLinkPreview?: LinkPreview | null;
  /** The draft's link whose preview is on its way: a loading card in the same place. */
  draftLinkPreviewLoading?: { url: string } | null;
  /** The card's ×: the message is sent without the preview. */
  onDismissDraftLinkPreview?: () => void;
}

/** What the conversation asks of its composer. */
export interface ChatInputHandle {
  /**
   * Another full-screen editor is about to open over the composer (the message
   * editor): let go of the field the way the expand button does, so the
   * keyboard Android would hand back to it on close does not come back.
   */
  releaseForEditor: () => void;
}

/**
 * Releases the voice memo's keep-awake. Since SDK 57 the release is a promise, refused when no
 * activity is left to clear the flag on (the app left, a restart): nothing is held then, and
 * the refusal is said by name instead of surfacing as an unhandled rejection.
 */
function releaseMemoKeepAwake(): void {
  deactivateKeepAwake("voice-memo-recording").catch(err => {
    logger.warn("voicememo.keep_awake_release_failed", { err: String(err) });
  });
}

/** The arrow on the send button's teal fill. */
const ON_PRIMARY = "#001414";

/**
 * Mic ↔ send: the mic turns
 * and shrinks out while the arrow turns in, both driven by the composer's
 * `sendMorph` (0 the mic, 1 the arrow). The same element sits in the mic button
 * and in the send button, so whichever is drawn picks the morph up where it
 * stands. Under reduced motion they only cross-fade.
 */
function MicSendIcon({
  morph,
  micColor,
  sendColor,
}: {
  morph: SharedValue<number>;
  micColor: string;
  sendColor: string;
}) {
  const reduced = useReducedMotion();
  const micStyle = useAnimatedStyle(() =>
    reduced
      ? { opacity: 1 - morph.value }
      : {
          opacity: 1 - morph.value,
          transform: [{ rotate: `${-90 * morph.value}deg` }, { scale: 1 - 0.4 * morph.value }],
        },
  );
  const sendStyle = useAnimatedStyle(() =>
    reduced
      ? { opacity: morph.value }
      : {
          opacity: morph.value,
          transform: [
            { rotate: `${90 * (1 - morph.value)}deg` },
            { scale: 0.6 + 0.4 * morph.value },
          ],
        },
  );
  return (
    <View style={morphStyles.icons}>
      <Animated.View style={[morphStyles.icon, micStyle]}>
        <IconSymbol name="mic.fill" size={20} color={micColor} />
      </Animated.View>
      <Animated.View style={[morphStyles.icon, sendStyle]}>
        <IconSymbol name="arrow.up" size={20} color={sendColor} />
      </Animated.View>
    </View>
  );
}

/** The send button's teal fill, filling in with the morph; none while a send is not allowed. */
function SendFill({ morph, color }: { morph: SharedValue<number>; color: string }) {
  const style = useAnimatedStyle(() => ({ opacity: morph.value }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, morphStyles.fill, { backgroundColor: color }, style]}
    />
  );
}

const morphStyles = StyleSheet.create({
  icons: { width: 20, height: 20 },
  icon: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  fill: { borderRadius: 24 },
});

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInput(
  {
    onSendMessage,
    onSendMultipleAttachments,
    disabled = false,
    disabledMessage = "You have been blocked",
    hidden = false,
    participants = [],
    conversationId,
    isGroup = false,
    replyingTo,
    replyingSenderName,
    onCancelReply,
    isUploadingAttachment = false,
    attachmentUploadProgress = 0,
    onCancelUpload,
    onDraftTextChange,
    draftLinkPreview = null,
    draftLinkPreviewLoading = null,
    onDismissDraftLinkPreview,
  },
  ref,
) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { keyboardHeight } = useKeyboardHeight();
  const hasGlassSupport = isLiquidGlassAvailable();
  const isDark = theme.colors.background === "#000000";

  const [text, setText] = useState("");
  useEffect(() => {
    onDraftTextChange?.(text);
  }, [text, onDraftTextChange]);
  const [isRecording, setIsRecording] = useState(false);

  const [recordingDuration, setRecordingDuration] = useState(0);
  const [recordedMemo, setRecordedMemo] = useState<VoiceMemo | null>(null);
  const [isSendingMemo, setIsSendingMemo] = useState(false);
  // What the preview said of the memo it plays, for the file it names: a
  // memo is sent only once it is known playable.
  const [memoLoad, setMemoLoad] = useState<{ uri: string; state: VoiceMemoLoadState } | null>(null);
  const handleMemoLoadState = useCallback((uri: string, state: VoiceMemoLoadState) => {
    setMemoLoad({ uri, state });
  }, []);
  // The memo leaves the composer with what the preview said of it.
  const clearRecordedMemo = useCallback(() => {
    setRecordedMemo(null);
    setMemoLoad(null);
  }, []);
  const memoSendRefusal = recordedMemo ? voiceMemoSendRefusal(recordedMemo.uri, memoLoad) : null;
  // A memo that leaves the composer in any way (deleted, cleared, the chat left) takes its sealed
  // upload and key with it (`presealedMemos.ts`). One that was sent has handed them over already.
  const composedMemoUri = recordedMemo?.uri;
  useEffect(() => {
    if (!composedMemoUri) return;
    return () => {
      discardPresealedUpload(composedMemoUri).catch(err =>
        logger.warn("voicememo.presealed_discard_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    };
  }, [composedMemoUri]);
  const [pendingImage, setPendingImage] = useState<{
    uri: string;
    mimeType: string;
    size: number;
  } | null>(null);
  const [isSendingImage, setIsSendingImage] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [isSendingAttachment, setIsSendingAttachment] = useState(false);
  // A picked copy is spent when its attachment leaves the input (pickedCopies).
  // Left behind with the chat, what waits here goes too — except what a send
  // already holds, whose own `finally` discards it once it is through.
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const sendingUrisRef = useRef<Set<string>>(new Set());
  useEffect(
    () => () => {
      for (const a of pendingAttachmentsRef.current) {
        if (!sendingUrisRef.current.has(a.uri)) void discardPickedCopy(a.uri);
      }
    },
    [],
  );
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const actualDurationRef = useRef<number>(0); // Track actual duration from recording status
  const waveformDataRef = useRef<number[]>([]); // Track waveform amplitude data
  /** Loudest metering sample of the CURRENT take — see pushMeterSample. */
  const takeMeterPeakRef = useRef(0);
  /** How many metering samples the CURRENT take produced — see pushMeterSample. */
  const takeMeterCountRef = useRef(0);
  const textInputRef = useRef<PrivateTextInputRef>(null);
  const isStartingRef = useRef(false); // Guard against concurrent startRecording calls
  const voiceFxActiveRef = useRef(false); // True when current recording is driven by the native VoiceFx module

  /**
   * Set when the arming sequence has already told the user this take is dead. The
   * stop it triggers then walks into the empty-file guard, which is the SAME
   * failure — without this the user gets two alerts back to back for one problem.
   * The guard still discards the file and logs; it just does not speak twice.
   */
  const stallReportedRef = useRef(false);
  /**
   * Generation counter for a "take" — one press of the mic button, including any
   * re-acquire attempts it makes.
   *
   * The arming sequence is now a bounded loop that can span several seconds, and
   * the user can hit stop (or leave) at any point inside it. Every continuation
   * point re-checks that its captured generation is still the current one; a stop
   * or a newer press bumps the counter and the stale loop returns without arming
   * anything. This replaces the old fire-and-forget setTimeout watchdog, whose
   * single timer ref could not express "this attempt is no longer wanted".
   */
  const takeSeqRef = useRef(0);
  /** The claim on the take's stop: the person's tap and the system's end, only the first. */
  const takeStopRef = useRef(new TakeStop());
  /**
   * The latest render's end of a take the system stopped. Read by the take's `onEnded`, which
   * was registered by an earlier render (`startRecording`'s closure).
   */
  const endTakeBySystemRef = useRef<() => Promise<void>>(async () => undefined);

  /**
   * Single entry point for metering samples — BOTH the standard recorder's status
   * callback and VoiceFx's onMeter feed through here, so the waveform buffer can never
   * diverge between the two record paths (the mistake that left VoiceFx recordings
   * completely unmonitored, with neither logs nor guard).
   */
  const pushMeterSample = useCallback((level: number) => {
    // WHOLE-TAKE evidence for the silence guard, kept SEPARATELY from the
    // waveform buffer below — and that separation is the whole point.
    //
    // The waveform buffer is a 50-sample RING, i.e. the last ~5 seconds. Judging
    // silence from it means judging the last five seconds, not the take: a memo
    // where the user says one word and then pauses presents an all-zero window
    // and gets discarded as "no sound was recorded", with a perfectly good file.
    // Observed on device: three takes rejected at exactly meterSamples 50 (the
    // ring at its cap) while a shorter one at 46 — still inside the window —
    // passed with maxMeter 0.90.
    //
    // A peak and a count cost two numbers and describe the entire take.
    if (level > takeMeterPeakRef.current) takeMeterPeakRef.current = level;
    takeMeterCountRef.current += 1;

    waveformDataRef.current.push(level);
    // Keep only last 50 samples to prevent memory issues
    if (waveformDataRef.current.length > 50) {
      waveformDataRef.current.shift();
    }
  }, []);

  /**
   * The recording audio mode.
   *
   * Deliberately minimal now that react-native-voice-fx is the only recorder:
   * it states the session it wants itself, every take
   * (`setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker,
   * .allowBluetooth…])` + `setActive(true)` in `configureSession`). This call
   * only puts expo-audio's PLAYERS into recording mode so a memo playing in the
   * thread yields, and is the exact shape the VoiceFx path was already running
   * under when it was working.
   *
   * An `interruptionMode` was added here for one round on the theory that
   * expo-audio's `mixWithOthers` default was starving the recorder. It was never
   * confirmed — the failures continued — and it is left OUT rather than carried
   * along, because a second component configuring this session is the class of
   * problem that produced all of this.
   */
  const applyRecordingAudioMode = useCallback(
    () =>
      setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        interruptionModeAndroid: "doNotMix",
        shouldRouteThroughEarpiece: false,
      }),
    [],
  );

  /**
   * Wait until the recorder is demonstrably capturing, or give up.
   *
   * The signal is `actualDurationRef`, fed by the native `duration` event, which
   * is derived from ENCODED AUDIO (`encodedFrameCount / outputSampleRate`,
   * AudioEngineRecorder). No buffers from the microphone means no event, so it
   * stays at 0 — a genuinely truthful "nothing was captured", unlike a clock.
   *
   * (The expo-audio recorder could not offer this: it ignores the Bool that
   * `AVAudioRecorder.record()` returns and reports a wall clock as duration. That
   * is one of the reasons it is gone — see the recorder choice in startRecording.)
   *
   * A live recorder proves itself within a few hundred milliseconds, so "still
   * nothing by now" is a positive signal that there is no recording to save —
   * which is what makes acting on it automatically safe, unlike a silence check,
   * where a quiet room is a legitimate zero.
   *
   * Returns false when the take was superseded (stop pressed, newer take) so the
   * caller can bail out instead of re-arming something nobody wants.
   */
  const waitForCapture = useCallback(async (take: number): Promise<boolean> => {
    const deadline = Date.now() + RECORD_STALL_TIMEOUT_MS;
    for (;;) {
      if (takeSeqRef.current !== take) return false;
      if (actualDurationRef.current > 0) return true;
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, RECORD_PROGRESS_CHECK_MS));
    }
  }, []);

  /**
   * Give the microphone back and take it again: the recovery half of the stall handling.
   *
   * Order matters and mirrors the prior art in RECORD_MAX_REACQUIRE_ATTEMPTS:
   *   1. tear the dead recorder down — it produced nothing, there is nothing to save;
   *   2. hand the audio session back (`releaseAudioSession` → AVAudioSession
   *      setActive(false) on iOS; a no-op on Android, where AudioRecord owns the
   *      device directly and step 1 already freed it). Neither expo-audio nor
   *      expo-av exposes this step to JS, which is why it lives in our own
   *      react-native-voice-fx module;
   *   3. let the route settle.
   * The CALLER then re-asserts the recording category and starts a FRESH take,
   * which builds a brand-new AudioEngineRecorder with its own AVAudioEngine —
   * every shipping messenger read at source constructs a new recorder per take
   * rather than reusing one.
   * The category re-assert deliberately lives in the caller, behind a
   * take-generation check: a stop that lands during this teardown must not leave
   * the session promoted back to record mode after stopRecording already
   * restored playback.
   */
  const reacquireMicrophone = useCallback(async (attempt: number) => {
    logger.warn("voicememo.record.reacquiring", { attempt });

    // Clear the "a take is running" ref BEFORE awaiting the teardown, not
    // after: a stop pressed during this await reads it to decide whether
    // there is a recording to harvest, and there is not — this take produced
    // nothing and is being thrown away.
    if (voiceFxActiveRef.current) {
      voiceFxActiveRef.current = false;
      await getVoiceFx()?.cancelRecording();
    }

    const voiceFx = getVoiceFx();
    if (voiceFx) {
      try {
        await voiceFx.releaseAudioSession();
      } catch (err) {
        // Two expected rejections, both worth SEEING — hence the warn with the
        // real error — and neither of which may abort the rest of the
        // re-acquire, because re-asserting the category and building a fresh
        // recorder is still the useful part:
        //   • E_VOICEFX_SESSION_IN_CALL — a call owns the session (a minimized
        //     call leaves the whole app navigable, so recording a memo mid-call
        //     is reachable). The refusal is enforced NATIVELY, where the rule
        //     belongs: Apple DTS is explicit that an app must not drive
        //     setActive on a CallKit-owned session.
        //   • AVAudioSessionErrorCodeIsBusy — something else still holds it.
        // Treating the deactivate as best-effort is exactly what
        // react-native-audio-recorder-player does (`try? setActive(false)`)
        // before its own retry.
        logger.warn("voicememo.record.session_release_failed", {
          attempt,
          err: String(err),
        });
      }
    } else {
      // Only reachable when the native module is not linked into this build.
      // The caller's category re-assert still runs; the deactivate step does not.
      logger.warn("voicememo.record.session_release_unavailable", { attempt });
    }

    await new Promise(resolve => setTimeout(resolve, RECORD_REACQUIRE_SETTLE_MS));

    // A re-acquired take starts from a clean slate — the dead attempt's (empty)
    // waveform and duration must not be read as this take's evidence.
    actualDurationRef.current = 0;
    waveformDataRef.current = [];
    takeMeterPeakRef.current = 0;
    takeMeterCountRef.current = 0;
  }, []);

  /**
   * Tear down an arm that completed after its take was already cancelled.
   *
   * The arming sequence has awaits inside it, so a stop can land between
   * "start the recorder" and "the recorder is running". Returning from the loop
   * at that point without this would leave a live recorder holding the
   * microphone with no ref pointing at it.
   */
  const abandonArmedTake = useCallback(async () => {
    if (voiceFxActiveRef.current) {
      voiceFxActiveRef.current = false;
      await getVoiceFx()?.cancelRecording();
    }
  }, []);

  // Use attachment picker hook for image/video/document picking
  const { userId } = useAuthUser();
  const {
    showAttachmentOptions,
    addSharedAttachments,
    deleteAttachment: handleAttachmentDelete,
  } = useAttachmentPicker({
    pendingAttachments,
    setPendingAttachments,
    userId: userId ?? null,
    disabled,
  });

  // Animation values
  const micScale = useSharedValue(1);
  const micOpacity = useSharedValue(1);
  const pulseScale = useSharedValue(1);
  const pulseOpacity = useSharedValue(0);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    // Under reduced motion the recording pulse stops at rest.
    if (isRecording && !reducedMotion) {
      pulseScale.value = withRepeat(withSpring(1.5, { damping: 8, stiffness: 200 }), -1, true);
      pulseOpacity.value = withRepeat(
        withTiming(0.3, { duration: motion.duration.slow * 3 }),
        -1,
        true,
      );
      micScale.value = withRepeat(withSpring(1.1, { damping: 8, stiffness: 200 }), -1, true);
    } else {
      cancelAnimation(pulseScale);
      cancelAnimation(pulseOpacity);
      cancelAnimation(micScale);
      pulseScale.value = reducedMotion ? 1 : withSpring(1);
      pulseOpacity.value = reducedMotion ? 0 : withTiming(0);
      micScale.value = reducedMotion ? 1 : withSpring(1);
    }
  }, [isRecording, reducedMotion, micScale, pulseOpacity, pulseScale]);

  // I-4: the mic ↔ send morph's own value (micScale is the recording pulse's).
  // 1 while the composer holds something to send. It starts where it stands, so
  // a chat that opens on a draft draws the arrow without a morph.
  const holdsSomethingToSend =
    text.trim().length > 0 || pendingAttachments.length > 0 || pendingImage !== null;
  const sendMorph = useSharedValue(holdsSomethingToSend ? 1 : 0);
  useEffect(() => {
    const target = holdsSomethingToSend ? 1 : 0;
    sendMorph.value = reducedMotion
      ? withTiming(target, reducedFade())
      : withSpring(target, springFor(motion.spring.press));
  }, [holdsSomethingToSend, reducedMotion, sendMorph]);

  // Cleanup on component unmount
  useEffect(() => {
    return () => {
      // Invalidate any in-flight take so an arming loop that is still waiting (or
      // mid re-acquire) returns instead of arming a recorder for a screen that no
      // longer exists.
      takeSeqRef.current += 1;

      // Clean up recording if component unmounts while recording
      const currentTimer = timerRef.current;

      // Deactivate keep-awake on unmount
      releaseMemoKeepAwake();

      if (currentTimer) {
        clearInterval(currentTimer);
      }
      if (voiceFxActiveRef.current) {
        getVoiceFx()
          ?.cancelRecording()
          .catch(err => {
            logger.warn("voicememo.record.unmount_voicefx_cancel_failed", { err: String(err) });
          });
      }

      voiceFxActiveRef.current = false;
      timerRef.current = null;
      isStartingRef.current = false;

      // Defensive: ensure the lock-suppression flag isn't stuck on after unmount.
      setBackgroundLockSuppressed(false);
    };
  }, []);

  // Focus input when starting to reply
  useEffect(() => {
    if (replyingTo) {
      // A reply asks for the keyboard. A field a full-screen editor let go of
      // (`releaseField`) may hold the focus Android handed back with its soft
      // input suppressed: lift that, and blur first, since a focus() on the
      // focused field raises nothing. A field focused with its keyboard up is
      // left as it is — no blur, so the keyboard does not dip.
      const silentlyFocused = suppressSoftInputRef.current;
      if (silentlyFocused) setSuppressed(false);
      // Small delay to ensure the ReplyInputBar is rendered
      setTimeout(() => {
        if (silentlyFocused) textInputRef.current?.blur();
        textInputRef.current?.focus();
      }, 100);
    }
  }, [replyingTo]);

  const micButtonStyle = useAnimatedStyle(() => ({
    transform: [{ scale: micScale.value }],
    opacity: micOpacity.value,
  }));

  const pulseStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulseScale.value }],
    opacity: pulseOpacity.value,
  }));

  // Per-tier send limit. The text is NEVER truncated — no `maxLength` on the
  // input, because that silently drops the tail of a PASTE and the user sends
  // what they believe is whole. Over the limit we simply refuse to send and say
  // by how much; deleting characters re-enables it.
  //
  // Receiving is not limited: a paid account's longer message renders in full
  // for a free one, exactly as the chat-background gate is on SETTING only.
  // Hidden until the last stretch, so the composer carries no number for the
  // messages that will never approach it — which is nearly all of them. The same
  // rule holds the edit field (`messageLengthState`).
  const { isOverLimit, showCounter, counter } = messageLengthState(text);
  const { setBackgroundLockSuppressed } = useBiometricAuth();

  // The full-screen editor. Nothing but a boolean: the draft, the reply, the
  // mentions and the send path all stay where they are, and the expanded screen
  // is handed the same ones. See ExpandedComposer's header for why it owns no
  // state of its own.
  const [expanded, setExpanded] = useState(false);

  /**
   * Take the focus Android hands back, but not the keyboard with it.
   *
   * Closing a modal makes Android restore focus to the window underneath — to
   * this field — and the keyboard the expanded editor just put away comes back
   * with it, owned by an input nobody chose to focus. There is no event to
   * react to: `Modal.onDismiss` is iOS-only, and the restore happens at window
   * level without telling React anything. Every attempt to catch it after the
   * fact was therefore a guess at WHEN, and a duration is not an answer.
   *
   * `showSoftInputOnFocus={false}` answers WHETHER instead. The restore still
   * happens and the field still takes focus; it simply does so silently. Nothing
   * has to be timed because nothing has to be raced.
   *
   * It goes back up the moment the field is touched, which is the only time the
   * keyboard was actually asked for.
   */
  const [suppressSoftInput, setSuppressSoftInput] = useState(false);
  // Mirrored in a ref so the touch handler reads the current value rather than
  // the one captured when it was created.
  const suppressSoftInputRef = useRef(false);

  const setSuppressed = (next: boolean) => {
    suppressSoftInputRef.current = next;
    setSuppressSoftInput(next);
  };

  /**
   * Let go of this field before a full-screen editor opens over it, so the
   * focus Android restores when that editor's window closes comes back without
   * the keyboard. Both halves, and each needs the other.
   *
   * The blur makes the field LOSE focus, so that when Android hands it back on
   * close there is a real focus to intercept — `showSoftInputOnFocus` governs
   * what happens on focus, and a field that never lost it gets no say.
   * Suppressing without blurring did nothing at all: the keyboard simply
   * returned with the window.
   *
   * And the blur is only safe because the editors focus on the modal's `onShow`
   * rather than on a timer. It was tried against a timer and lost — the
   * keyboard went down here and the editor's own focus, arriving before its
   * window was presented, could not raise it again.
   *
   * The expand button and the message editor (`releaseForEditor`) both go
   * through here.
   */
  const releaseField = () => {
    setSuppressed(true);
    textInputRef.current?.blur();
  };

  useImperativeHandle(ref, () => ({ releaseForEditor: releaseField }));

  // Hidden, the field lets go of focus and the keyboard, and the full-screen
  // editor closes: nothing of the composer stays reachable behind the bar.
  useEffect(() => {
    if (!hidden) return;
    textInputRef.current?.blur();
    setExpanded(false);
  }, [hidden]);

  const handleFieldTouch = () => {
    if (!suppressSoftInputRef.current) return;
    setSuppressed(false);
    // The silent restore may have left this field already focused, in which case
    // a touch produces no new focus event and nothing would raise the keyboard.
    // Ask again on the next frame, once the prop has reached the native field.
    requestAnimationFrame(() => {
      textInputRef.current?.blur();
      textInputRef.current?.focus();
    });
  };

  /**
   * Open the full-screen editor, having first let go of THIS field.
   *
   * A modal is its own window, and when it closes Android gives focus back to
   * whatever held it in the window underneath. Expanding while typing therefore
   * ended with the inline field focused again and the keyboard back up, moments
   * after the editor had put it away — including right after sending, where
   * there is nothing left to type into.
   *
   * Chasing that with a timed `Keyboard.dismiss()` after the close was the first
   * attempt and it is the wrong shape: it races a restore that happens whenever
   * the platform feels like it, and it lost. Blurring BEFORE the modal opens
   * removes the race instead — there is nothing to restore focus to, so nothing
   * comes back.
   *
   * It also explains why this looked fixed under test: expanding from an
   * UNFOCUSED field never had a restore to begin with.
   */
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  // No `cursorPosition` STATE. The cursor is held in `cursorRef` alone, written
  // by the same handler that used to write both.
  //
  // Setting state from onSelectionChange re-rendered the whole composer on every
  // selection change — and this component hands the TextInput a freshly built
  // style array on each render, so React Native pushed a new style down to the
  // native view mid-gesture. On Android that DROPS the in-progress selection,
  // which is why text could not be selected in the input there at all, while iOS
  // (whose native field owns its own selection) was unaffected.
  //
  // The value was read in exactly two places, both inside handleMentionSelect,
  // where the ref carries the identical value: the state was only ever written
  // in handleSelectionChange, right beside the ref.
  const [selectedMentionUsers, setSelectedMentionUsers] = useState<User[]>([]);

  const mentionSuggestions = useMemo(() => {
    const availableParticipants = participants
      // Who is offered — Ghost Trail members are not and neither
      // is a member whose profile is not held, since an unknown flag never reads
      // as off: the rule is mentionEligibility.ts.
      .filter(p => isMentionCandidate(p, userId))
      .sort((a, b) => {
        const nameA = (knownPeerName(a) ?? "").toLowerCase();
        const nameB = (knownPeerName(b) ?? "").toLowerCase();
        return nameA.localeCompare(nameB);
      });

    if (!mentionQuery) return availableParticipants;
    const query = mentionQuery.toLowerCase();
    return availableParticipants.filter(p => {
      const username = (p.username || "").toLowerCase();
      const displayName = (p.display_name || "").toLowerCase();

      // Check if username or display_name (or any word within them) starts with the query
      const words = [...username.split(/[\s._-]+/), ...displayName.split(/[\s._-]+/)];
      return words.some(word => word.startsWith(query));
    });
  }, [participants, mentionQuery, userId]);

  const textRef = useRef("");
  const cursorRef = useRef(0);

  // What was shared into this chat from another app: the share picker
  // staged the files and chose this conversation. Files become pending attachments
  // under the strip's own limit; a shared link or text joins the composer's text
  // below what is already typed. Nothing is sent until the person taps send.
  //
  // Only the composer ON SCREEN takes it. The same chat can be open twice in the
  // stack (iPhone: the share's URL stacked a chat list over the
  // open chat, and the picker pushed that chat again on top); the composer beneath,
  // woken first because it subscribed first, took the photo into a strip nobody
  // could see, and the chat the person was shown had nothing. A composer that is not
  // focused does not listen; the pushed one takes the share when it gains focus.
  const shown = useIsFocused();
  useEffect(() => {
    if (!conversationId || !userId || !shown) return;
    const takeShare = () => {
      const share = takeIncomingShare(conversationId, userId);
      if (!share) return;
      logger.info("share.composer_took", {
        attachments: share.attachments.length,
        has_text: share.text !== null,
        blocked: disabled,
      });
      addSharedAttachments(share.attachments);
      if (share.text === null) return;
      if (disabled) {
        showAlert("Can't share here", formatUserError(shareChatCannotReceive));
        return;
      }
      const next = withSharedText(textRef.current, share.text);
      textRef.current = next;
      cursorRef.current = next.length;
      setText(next);
    };
    takeShare();
    return subscribeIncomingShare(takeShare);
  }, [conversationId, userId, shown, addSharedAttachments, disabled]);

  const textInputStyle = useMemo(
    () => [
      styles.textInput,
      { color: theme.colors.text },
      // Room for the expand button, which sits inside the field at the top
      // right. Reserved in the style rather than by shrinking the field, so the
      // text wraps before the button instead of running under it.
      styles.textInputWithExpand,
      isRecording || recordedMemo ? { opacity: 0 } : null,
    ],
    [theme.colors.text, isRecording, recordedMemo],
  );

  const updateMentionState = (currentText: string, position: number) => {
    // The rule itself lives in mentionTrigger.ts — pure, and therefore testable.
    // It was inline here, inside a 2000-line component, which is why nothing
    // covered the case that broke: re-asking the question with STALE text after
    // a suggestion was inserted.
    //
    // If not in a group, we still update the state but the UI won't show.
    const trigger = mentionTriggerAt(currentText, position);
    if (trigger) {
      setShowMentions(true);
      setMentionQuery(trigger.query);
    } else {
      setShowMentions(false);
    }
  };

  const handleTextChange = (val: string) => {
    if (!isRecording) {
      const prevLength = textRef.current.length;
      textRef.current = val;
      setText(val);

      const diff = val.length - prevLength;
      const estimatedPosition = Math.max(0, cursorRef.current + diff);
      updateMentionState(val, estimatedPosition);
    }
  };

  const handleSelectionChange = (event: any) => {
    const position = event.nativeEvent.selection.start;
    cursorRef.current = position;
    updateMentionState(textRef.current, position);
  };

  const handleMentionSelect = (user: User) => {
    // Replace the trigger @query with @username
    const textBeforeMention = text
      .slice(0, cursorRef.current)
      .replace(/@(\S*)$/, `@${user.username} `);
    const textAfterMention = text.slice(cursorRef.current);
    const nextText = textBeforeMention + textAfterMention;

    // Keep the REFS in step with the state, not just the state.
    //
    // This wrote `text` and left `textRef` / `cursorRef` holding the pre-insert
    // values. The focus() below then fires onSelectionChange, which re-derives
    // the mention state from `textRef.current` — still ending in the `@query`
    // that was just replaced — and re-opened the list the selection had closed.
    // Updating them here makes the trailing space of `@username ` visible to
    // that regex, which is what actually dismisses the list.
    //
    // Latent until now rather than new: on Android the list never received the
    // tap at all, so choosing a suggestion was not reachable and the
    // aftermath was never exercised. Everywhere else in this component the ref
    // is written beside the state for exactly this reason — see
    // handleTextChange.
    textRef.current = nextText;
    cursorRef.current = textBeforeMention.length;
    setText(nextText);
    setShowMentions(false);

    // Track that this user was explicitly selected
    setSelectedMentionUsers(prev => [...prev, user]);

    // Position cursor after the inserted mention
    setTimeout(() => {
      textInputRef.current?.focus();
    }, 100);
  };

  // Single-flight guard — drops re-entrant taps while a send is in flight (sync
  // ref, so it blocks even a triple-tap fired while the JS thread is busy
  // persisting/encrypting the first send → no duplicate messages).
  const runSend = useSingleFlight();

  /**
   * Empty the draft — the text, the refs that mirror it, and everything derived
   * from it.
   *
   * `setText("")` alone left two things standing. `textRef` and `cursorRef` kept
   * the PRE-SEND values, which is the exact staleness mentionTrigger.ts documents.
   * And nothing re-asked whether a mention was still in
   * progress, so sending a message whose text ended in a bare `@` left the
   * suggestion list open over an empty composer, with no way to dismiss it but
   * to type and delete.
   *
   * Re-running the same rule against the new text rather than setting
   * `showMentions` by hand: there is one rule for when that list is open, and it
   * stays the only one.
   *
   * The native field is cleared too. On iOS a multi-line field emptied by
   * the `value` prop alone kept the height of the text it held: React Native's iOS
   * text input sizes itself from the native text storage, and a controlled value
   * set to "" did not make it measure again, so the composer stayed tall after a
   * long message was sent. `clear()` empties the native text, which measures again.
   */
  const clearDraft = () => {
    textRef.current = "";
    cursorRef.current = 0;
    textInputRef.current?.clear();
    setText("");
    setSelectedMentionUsers([]);
    updateMentionState("", 0);
  };

  const handleSend = () => {
    // The disabled button is how the user SEES the limit; this is where it holds.
    // A submit can still arrive from a hardware keyboard or an accessibility
    // action, and neither goes through the button's disabled state.
    if (isOverLimit) return;
    void runSend(async () => {
      // Extract only those selected users whose username is still in the text
      const mentionedUserIds = selectedMentionUsers
        .filter(u => text.includes(`@${u.username}`))
        .map(u => u.user_id);

      // Get unique IDs
      const uniqueMentionedUserIds = Array.from(new Set(mentionedUserIds));

      const metadata: any = {
        ...(uniqueMentionedUserIds.length > 0
          ? { mentioned_user_ids: uniqueMentionedUserIds }
          : {}),
        ...(replyingTo?.message_id ? { replyTo: replyingTo.message_id } : {}),
      };

      // Send multiple attachments if present
      if (pendingAttachments.length > 0) {
        setIsSendingAttachment(true);
        const attachmentsToSend = [...pendingAttachments];
        for (const a of attachmentsToSend) sendingUrisRef.current.add(a.uri);
        const captionToSend = text.trim() || undefined;
        clearDraft(); // synchronously, so a queued tap finds an empty input
        try {
          if (onSendMultipleAttachments) {
            await onSendMultipleAttachments(attachmentsToSend, captionToSend, metadata, () =>
              setPendingAttachments([]),
            );
          } else {
            // Fallback: send each attachment separately (sequentially)
            for (let index = 0; index < attachmentsToSend.length; index++) {
              const attachment = attachmentsToSend[index];
              const isLastAttachment = index === attachmentsToSend.length - 1;
              const caption = isLastAttachment ? captionToSend : undefined;
              await onSendMessage(attachment.uri, attachment.type, {
                ...metadata,
                mimeType: attachment.mimeType,
                size: attachment.size,
                caption,
                width: attachment.width,
                height: attachment.height,
                duration: attachment.duration,
                name: attachment.name,
              });
            }
          }
        } finally {
          setIsSendingAttachment(false);
          setPendingAttachments([]);
          // Sent or not, they have left the input: the list is cleared either way.
          for (const a of attachmentsToSend) {
            sendingUrisRef.current.delete(a.uri);
            void discardPickedCopy(a.uri);
          }
        }
        return;
      }

      // Send single image if present (legacy support)
      if (pendingImage) {
        setIsSendingImage(true);
        const imageToSend = pendingImage;
        const captionToSend = text.trim() || undefined;
        clearDraft();
        try {
          await onSendMessage(imageToSend.uri, "IMAGE", {
            ...metadata,
            mimeType: imageToSend.mimeType,
            size: imageToSend.size,
            caption: captionToSend,
          });
        } finally {
          setIsSendingImage(false);
          setPendingImage(null);
        }
        return;
      }

      // Send text if any — clear the input BEFORE the (possibly blocking) send so
      // a queued tap finds an empty input.
      if (text.trim()) {
        const textToSend = text.trim();
        clearDraft();
        await onSendMessage(textToSend, "TEXT", metadata);
      }
    });
  };

  // Camera button opens attachment picker
  const handleAttachmentPress = useCallback(() => {
    fireHaptic("light");
    showAttachmentOptions();
  }, [showAttachmentOptions]);

  const startRecording = async () => {
    // Recording trace: every press, before ANY early return. Without this we cannot tell a
    // press that never reached the recorder from a recorder that started and produced
    // nothing — and the two need completely different fixes.
    logger.info("voicememo.record.press", {
      alreadyStarting: isStartingRef.current,
      alreadyRecording: isRecording,
    });
    // Guard against concurrent calls and already recording
    if (isStartingRef.current || isRecording) {
      return;
    }

    // Capture keyboard state before any async operations that might dismiss it
    const wasKeyboardOpen = keyboardHeight > 0;
    isStartingRef.current = true;
    // Claim this take. Any stop (or a newer press) bumps the counter, and every
    // continuation point in the arming loop below bails when it no longer matches.
    const take = ++takeSeqRef.current;

    // Suppress the biometric auto-lock while recording. Android's mic privacy
    // indicator briefly fires an "inactive" AppState event without the user
    // actually leaving the app, which would otherwise re-trigger the auth modal
    // every time a memo is recorded.
    setBackgroundLockSuppressed(true);

    try {
      // Strong haptic feedback so user knows recording started
      fireHaptic("success");

      // Held → straight through; never asked → the OS prompt now; refused →
      // our sheet with the way into Settings.
      if (!(await ensureGranted("microphone"))) {
        isStartingRef.current = false;
        setBackgroundLockSuppressed(false);
        return;
      }

      // Stop any voice memo that is currently playing so recording does not fight
      // an active playback for the audio session. Every mounted
      // useMemoAudioPlayer listens for this and pauses itself.
      DeviceEventEmitter.emit("voice-memo:stop-playback");

      // A previous take that was never stopped would still hold the mic.
      if (voiceFxActiveRef.current) {
        voiceFxActiveRef.current = false;
        await getVoiceFx()?.cancelRecording();
      }

      await applyRecordingAudioMode();

      // Reset waveform and duration tracking
      waveformDataRef.current = [];
      takeMeterPeakRef.current = 0;
      takeMeterCountRef.current = 0;
      stallReportedRef.current = false;
      actualDurationRef.current = 0;
      voiceFxActiveRef.current = false;

      // Branch: when the user has voice modulation enabled and tier ≥ Premium,
      // record through the native VoiceFx pipeline so the m4a is already
      // modulated when stopRecording resolves (zero post-processing at send).
      // ONE recorder for every memo, masked or not — react-native-voice-fx.
      //
      // This is the goal ("single ownership of the session") applied
      // in the direction the device evidence pointed, not the one I first
      // assumed. Measured over a full session: the VoiceFx path did not fail
      // ONCE, while the expo-audio recorder produced files of a constant
      // ~57 KB regardless of duration (57398 B for an 814 ms take — 564 kbps,
      // impossible as audio) with metering flat at zero and `isRecording`
      // reporting true. Its `prepare()` hardcodes `mode: .default` and inherits
      // whatever category options the previous `setAudioMode` left stored, and
      // NONE of that is reachable from JS — so no amount of setAudioModeAsync
      // tuning could specify the session it records on. Our own module states
      // the session it wants on every take (`.playAndRecord`, `mode: .voiceChat`,
      // `.defaultToSpeaker` + Bluetooth) and owns its AVAudioEngine.
      //
      // The mask itself is still gated on tier: `shouldApply` decides between the
      // anonymising effect and OFF_EFFECT, which the native side records as a
      // plain memo. Same session, same capture code, same metering — the effect
      // layers are the only difference.
      const voiceFxSnapshot = await getVoiceMaskSnapshot(userId, conversationId);
      const voiceFx = getVoiceFx();
      if (!voiceFx) {
        // Not a fallback path: the module is linked in every real build, and a
        // silent second recorder is exactly the dual stack that caused this.
        throw new Error("Voice recording is unavailable: the VoiceFx module is not linked");
      }
      const effect = voiceFxSnapshot.shouldApply ? voiceFxSnapshot.effect : OFF_EFFECT;
      const path = voiceFxSnapshot.shouldApply ? "voicefx" : "voicefx-plain";

      // ── The take, with a bounded re-acquire (stall detection + its
      //    recovery). Attempt 0 is the ordinary arm; every later attempt is a
      //    genuine microphone re-acquire. See RECORD_MAX_REACQUIRE_ATTEMPTS.
      for (let attempt = 0; ; attempt++) {
        if (takeSeqRef.current !== take) return;

        if (attempt > 0) {
          await reacquireMicrophone(attempt);
          // Check BEFORE re-asserting the recording category: a stop that landed
          // during the teardown/settle must not leave the audio session promoted
          // back to record mode after stopRecording already restored playback.
          if (takeSeqRef.current !== take) return;
          await applyRecordingAudioMode();
          if (takeSeqRef.current !== take) return;
        }

        await voiceFx.startRecording({
          effect,
          meteringEnabled: true,
          onMeter: pushMeterSample,
          onDuration: durationMs => {
            actualDurationRef.current = durationMs;
            setRecordingDuration(Math.floor(durationMs / 1000));
          },
          // iOS: the system stopped the recorder (a call ringing, Siri, an alarm, a route
          // change, a media-services reset). The take ends here, as a stop would end it; the
          // arming loop above returns on the take it bumps. An older take's end is not this one,
          // nor is the end of a recorder the composer no longer holds. Before the first sound
          // only an interruption ends it: a route change or a reset there is the stall the
          // arming loop re-acquires the microphone for.
          // MUTATION: ignored — the composer stays "recording" on a recorder that has stopped.
          onEnded: reason => {
            if (takeSeqRef.current !== take) return;
            const ends = endsTakeOnSystemEnd({
              reason,
              recorderLive: voiceFxActiveRef.current,
              capturedMs: actualDurationRef.current,
            });
            logger.info("voicememo.record.ended_by_system", { reason, take, ends });
            if (ends) void endTakeBySystemRef.current();
          },
        });
        voiceFxActiveRef.current = true;

        // The arm above contains awaits, so a stop can have landed while the
        // recorder was being prepared. The recorder is running NOW and nothing
        // else holds a reference to it — tear it down here or it keeps the
        // microphone (and its poll) for the life of the screen.
        if (takeSeqRef.current !== take) {
          await abandonArmedTake();
          return;
        }

        if (attempt === 0) {
          // Paint the recording UI once, on the first arm. A re-acquire keeps it
          // up: from the user's side the take simply begins slightly late.
          setIsRecording(true);
          setRecordingDuration(0);

          // Keep screen awake during recording
          try {
            await activateKeepAwakeAsync("voice-memo-recording");
          } catch (err) {
            logger.warn("voicememo.record.keep_awake_failed", { err: String(err) });
          }

          // Only force focus if the keyboard was already open
          if (wasKeyboardOpen) {
            textInputRef.current?.focus();
          }
        }

        logger.info("voicememo.record.armed", { path, attempt });
        const producing = await waitForCapture(take);
        if (takeSeqRef.current !== take) {
          // A stop landed inside the stall window. stopRecording harvested this
          // recorder itself (the refs were live), so there is nothing to tear
          // down here — but the poll is per-take and it already cleared it.
          return;
        }
        if (producing) {
          if (attempt > 0) {
            logger.info("voicememo.record.reacquire_recovered", { path, attempt });
          }
          return;
        }

        // WARN, not error. This is a stall the loop below is designed to
        // absorb, and on a device log it fired with reacquire_recovered on the
        // very next line — the recording then succeeded and was sent. The
        // genuine failure has its own line and its own alert. An error that
        // resolves itself one line later teaches everyone to ignore errors.
        logger.warn("voicememo.record.never_started", {
          path,
          attempt,
          waitedMs: RECORD_STALL_TIMEOUT_MS,
        });
        if (attempt < RECORD_MAX_REACQUIRE_ATTEMPTS) continue;

        // Every attempt spent and the recorder never produced a millisecond.
        logger.error("voicememo.record.reacquire_exhausted", undefined, {
          path,
          attempts: attempt + 1,
        });
        stallReportedRef.current = true;
        await stopRecording();
        showAlert(
          "Recording didn't start",
          formatUserError({
            message: "The microphone didn't respond. Please try again.",
            code: "MEDIA-012",
          }),
        );
        return;
      }
    } catch (err) {
      logger.error("voicememo.record.start_failed", err);
      // Clean up on error
      setIsRecording(false);

      // Recording failed → restore the biometric auto-lock.
      setBackgroundLockSuppressed(false);

      // Deactivate keep-awake on error
      releaseMemoKeepAwake();

      if (voiceFxActiveRef.current) {
        try {
          await getVoiceFx()?.cancelRecording();
        } catch {
          // Ignore cleanup errors
        }
        voiceFxActiveRef.current = false;
      }

      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    } finally {
      isStartingRef.current = false;
    }
  };

  /**
   * The take's one stop. The person's tap and the system's end can arrive together (a tap as
   * the call rings): the first claims the take and the other returns at once, so the recorder
   * is stopped once and its file finished once.
   */
  const stopTakeOnce = async (endedBySystemEvent: boolean) => {
    // MUTATION: not claimed — both reach the native stop: the second is refused (stop_failed)
    // or finishes the file twice.
    if (!takeStopRef.current.claim()) {
      logger.info("voicememo.record.stop_already_claimed", { endedBySystem: endedBySystemEvent });
      return;
    }
    try {
      await endTake(endedBySystemEvent);
    } finally {
      takeStopRef.current.release();
    }
  };
  const stopRecording = () => stopTakeOnce(false);
  endTakeBySystemRef.current = () => stopTakeOnce(true);

  const endTake = async (endedBySystemEvent: boolean) => {
    // Capture refs to avoid race conditions
    const currentTimer = timerRef.current;
    const wasVoiceFx = voiceFxActiveRef.current;

    // The take is over. Bump the generation FIRST: if an arming loop is still
    // waiting on this take (either inside its stall window or mid re-acquire),
    // this is what tells it to stop and not arm anything else. The exhausted
    // branch calls stopRecording from OUTSIDE the loop, so it is unaffected.
    const endedTake = takeSeqRef.current;
    takeSeqRef.current += 1;

    if (!wasVoiceFx && !isRecording) {
      // Nothing to stop, but clean up timer if it exists
      if (currentTimer) {
        clearInterval(currentTimer);
        timerRef.current = null;
      }
      return;
    }

    // Set state immediately to prevent concurrent calls
    setIsRecording(false);

    logger.info("voicememo.record.stopping", {
      take: endedTake,
      durationMs: actualDurationRef.current,
      path: "voicefx",
      endedBySystem: endedBySystemEvent,
    });

    // Deactivate keep-awake immediately
    releaseMemoKeepAwake();

    try {
      fireHaptic("light");

      // Clean up timer first
      if (currentTimer) {
        clearInterval(currentTimer);
        timerRef.current = null;
      }

      let finalUri: string | null = null;
      let finalDurationMs = 0;
      // The system ended the take: said by its event, or by the stop's own result (a tap that
      // reached the recorder after the system had already ended the take).
      let endedBySystem = endedBySystemEvent;

      if (wasVoiceFx) {
        const voiceFx = getVoiceFx();
        if (voiceFx) {
          const result = await voiceFx.stopRecording();
          finalUri = result.uri;
          // Audio-derived, not a clock: encodedFrameCount / outputSampleRate.
          finalDurationMs = result.durationMs;
          endedBySystem = endedBySystem || result.endedBySystem === true;
        }
      }

      // Recording MEASUREMENT. This used to live inside a per-recorder branch, so a
      // VoiceFx recording logged nothing at all and its failures were invisible —
      // exactly the run where a dead memo reached the upload. Measure the file,
      // whatever produced it.
      const meters = waveformDataRef.current;
      const meterPeak = takeMeterPeakRef.current;
      const meterCount = takeMeterCountRef.current;
      const fileInfo = finalUri ? await FileSystem.getInfoAsync(finalUri) : null;
      const fileSize = fileInfo && "size" in fileInfo ? fileInfo.size : null;
      logger.info("voicememo.record.stopped", {
        path: "voicefx",
        durationMs: finalDurationMs,
        fileSize,
        // Take-wide peak + count: what the guard below judges on. `windowPeak`
        // is the same number over the 50-sample waveform ring, logged only so a
        // future report can tell the two apart at a glance.
        maxMeter: meterPeak,
        meterSamples: meterCount,
        windowPeak: meters.length > 0 ? Math.max(...meters) : null,
      });

      // Never hand the user — or worse, the recipient — a memo that captured
      // nothing. iOS can leave this app with a microphone that produces no samples
      // (most often right after a call, but it has been seen with no call involved).
      // NOTHING in the recording stack reports it: the recorder starts, the timer is
      // wall-clock so it counts up normally, and the file is fully formed, so the memo
      // looks completely healthy and sends. The recipient then gets a message with a
      // duration that plays nothing, and the sender never learns.
      //
      // The metering peak is the one truthful signal — it comes from the microphone
      // itself, not from a clock. A real take reads ~0.7-0.9 even in a quiet room; a
      // dead input reads exactly 0 for every sample of the take.
      //
      // "of the take" is load-bearing and was the bug: this used to read the
      // waveform buffer, which is a 50-sample RING — the last ~5 seconds. Say one
      // word and then pause, and the window is all zeros while the file is fine.
      // Device evidence: three good takes rejected at exactly meterSamples 50 (the
      // ring at its cap), while a shorter one at 46 passed with a 0.90 peak. The
      // guard now reads takeMeterPeakRef / takeMeterCountRef, which span the take.
      //
      // Deliberately conservative: with fewer than 5 samples (~0.5s) there is not enough
      // evidence, so a very short take is never blocked. Refusing a GOOD recording is
      // worse than the bug this guards against.
      // Three shapes of "the microphone gave us nothing", covering BOTH record paths:
      //
      //  - emptyFile: the recording has no bytes. Unambiguous, path-independent, and
      //    zero false-positive risk — a real take is never 0 bytes. This is the case the
      //    metering checks missed, because they live on the standard-recorder path while
      //    VoiceFx records through its own native module; the memo sailed past the guard
      //    and died later at upload with "File is empty", which is where the user
      //    finally saw it. Checking the file covers whichever recorder produced it.
      //  - silentSamples: metering arrived for the whole take and its PEAK is still
      //    on the silence floor. Not "the last five seconds were quiet".
      //  - noMeteringAtAll: not one sample across a take long enough that many
      //    should have arrived. The recorder emits a meter event per input block,
      //    so silence in the ROOM still produces samples (at level 0) — no samples
      //    at all means no input blocks reached us.
      //  - missingFile: the recorder handed back a uri for a file that was never
      //    written. The recorder is reused across takes now, so its
      //    `uri` always reads as SOMETHING — a take aborted before any bytes hit
      //    the disk (a stop that lands during a re-acquire) would
      //    otherwise be previewed and sent as a memo that does not exist.
      const missingFile = fileInfo !== null && !fileInfo.exists;
      const emptyFile = fileSize === 0;
      const silentSamples = meterCount >= 5 && meterPeak === 0;
      const noMeteringAtAll = finalDurationMs >= 1000 && meterCount === 0;
      const capturedNothing = missingFile || emptyFile || silentSamples || noMeteringAtAll;
      const after = afterTake({
        endedBySystem,
        capturedNothing: finalUri !== null && capturedNothing,
        stallReported: stallReportedRef.current,
      });
      if (finalUri && capturedNothing) {
        const emptyTake = {
          path: "voicefx",
          durationMs: finalDurationMs,
          fileSize,
          meterPeak,
          meterSamples: meterCount,
          reason: missingFile
            ? "missing_file"
            : emptyFile
              ? "empty_file"
              : silentSamples
                ? "silent_samples"
                : "no_metering",
        };
        // A take the system ended before any sound (a ring in its first moment) is not the
        // microphone failing: discarded quietly, said at info.
        // MUTATION: the failure's alert — "No sound was recorded" over a ringing call.
        if (after.emptyIsFailure) {
          logger.error("voicememo.record.captured_silence", undefined, emptyTake);
        } else {
          logger.info("voicememo.record.ended_by_system_empty", emptyTake);
        }
        if (after.sayNoSound) {
          showAlert(
            "No sound was recorded",
            formatUserError({
              message: "The microphone didn't pick anything up. Please record again.",
              code: "MEDIA-012",
            }),
          );
        }
        // Discard it: an inaudible memo is not worth previewing, sending, or
        // storing — and its file is not left in the recorder's folder either.
        if (!missingFile) {
          // Caught here: a refused delete must not skip the
          // audio-mode reset below. It is reported; the account erase removes it.
          await FileSystem.deleteAsync(finalUri, { idempotent: true }).catch(err =>
            logger.warn("voicememo.discard_delete_failed", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        finalUri = null;
      }

      if (finalUri) {
        // Copy waveform data before resetting
        const waveformCopy = [...waveformDataRef.current];

        // Out of the recorder's shared folder, into this account's: a recorded
        // memo goes with the account and its conversation. A memo
        // that cannot be moved is not offered — and the user is told, rather
        // than finding no preview.
        let memoUri: string | null = null;
        try {
          memoUri = await adoptRecordedVoiceMemo(finalUri);
        } catch (adoptErr) {
          logger.error("voicememo.record.adopt_failed", adoptErr);
          showAlert(
            "Couldn't keep the recording",
            formatUserError({
              message: "The recording couldn't be saved. Please record again.",
              code: "MEDIA-013",
            }),
          );
          // Caught here: a refused delete must not skip the
          // audio-mode reset below. It is reported; the account erase removes it.
          await FileSystem.deleteAsync(finalUri, { idempotent: true }).catch(err =>
            logger.warn("voicememo.discard_delete_failed", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }

        // Instead of sending immediately, save as recorded memo for preview
        if (memoUri) {
          setRecordedMemo({
            uri: memoUri,
            duration: finalDurationMs,
            waveform: waveformCopy.length > 0 ? waveformCopy : undefined,
          });
        }
      }

      // Reset audio mode back to playback mode. Left on expo-audio's default
      // `mixWithOthers` on purpose: for PLAYBACK, sharing the session is the
      // desired behaviour and matches useMemoAudioPlayer. It is only the
      // RECORDING mode that must claim the input exclusively — see
      // applyRecordingAudioMode, which re-asserts doNotMix before every take, so
      // this reset cannot leak back into the next recording.
      //
      // Not after a take the system ended: a call may own the audio session now
      // (CallKit), and this is a setCategory. The players set playback mode when
      // they play, and the recorder states its session on every take.
      // MUTATION: reset anyway — the category of a ringing call's session is changed.
      if (after.resetAudioMode) {
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
        });
      }
    } catch (err) {
      logger.error("voicememo.record.stop_failed", err);
    } finally {
      // Ensure cleanup even on error
      setIsRecording(false);

      // Ensure keep-awake is deactivated even on error
      releaseMemoKeepAwake();

      voiceFxActiveRef.current = false;
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      isStartingRef.current = false;

      // Recording is fully done — restore the biometric auto-lock so future
      // genuine backgrounding events lock the app as expected.
      setBackgroundLockSuppressed(false);
    }
  };

  const handleVoiceMemoSend = useCallback(async () => {
    if (!recordedMemo || isSendingMemo) return;
    // Not only the greyed button: a memo not known playable is never sent.
    // The preview shows why in place (MEDIA-014 for a failed one); a loading or
    // locked one waits.
    const refusal = voiceMemoSendRefusal(recordedMemo.uri, memoLoad);
    if (refusal !== null) {
      logger.warn("voicememo.send_refused", { refusal });
      return;
    }

    // Show sending state while uploading
    setIsSendingMemo(true);

    // The preview is cleared only when the memo was sent. One that was not stays,
    // with its file, to be sent again or deleted: the screen has said why
    // (`not_sent`), or this says it (a throw the screen did not catch).
    let outcome: MessageSendOutcome;
    try {
      outcome = await onSendMessage(recordedMemo.uri, "AUDIO", {
        duration: recordedMemo.duration,
        waveform: recordedMemo.waveform,
        ...(replyingTo?.message_id ? { replyTo: replyingTo.message_id } : {}),
      });
    } catch (err) {
      setIsSendingMemo(false);
      logger.warn("voicememo.send_failed", {
        error: err instanceof Error ? err.name : typeof err,
      });
      showAlert("Couldn't send attachment", formatUserError(humanizeUploadError(err)));
      return;
    }
    setIsSendingMemo(false);
    if (outcome === "sent") clearRecordedMemo();
    else logger.info("voicememo.send_not_sent", {});
  }, [recordedMemo, isSendingMemo, memoLoad, onSendMessage, replyingTo, clearRecordedMemo]);

  // A discarded memo's file goes with it: it lives in the account's folder and
  // no row will ever name it.
  const handleVoiceMemoDelete = useCallback(() => {
    const uri = recordedMemo?.uri;
    clearRecordedMemo();
    if (uri) {
      // Its sealed upload and key too (`presealedMemos.ts`).
      discardPresealedUpload(uri).catch(err =>
        logger.warn("voicememo.presealed_discard_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      FileSystem.deleteAsync(uri, { idempotent: true }).catch(err =>
        logger.warn("voicememo.discard_delete_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }, [recordedMemo, clearRecordedMemo]);

  const handleImageDelete = useCallback(() => {
    fireHaptic("light");
    setPendingImage(null);
  }, []);

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const renderLeftButton = () => {
    // When we have a recorded memo, show trash button (disabled during upload)
    if (recordedMemo) {
      const isUploading = isSendingMemo && isUploadingAttachment;

      const trashButton = (
        <PressablePrimitive
          style={[styles.micButtonContainer, isUploading && { opacity: 0.5 }]}
          onPress={isUploading ? undefined : handleVoiceMemoDelete}
          disabled={isUploading}
          accessibilityRole="button"
          accessibilityLabel="Delete the voice memo"
        >
          <GlassView style={styles.glassMicButton} glassEffectStyle="regular">
            <IconSymbol name="trash" size={20} color={theme.colors.error || "#FF3B30"} />
          </GlassView>
        </PressablePrimitive>
      );

      if (!hasGlassSupport) {
        return (
          <BlurView
            intensity={80}
            tint={isDark ? "dark" : "light"}
            style={[
              styles.glassMicButton,
              {
                borderRadius: 24,
                overflow: "hidden",
              },
            ]}
          >
            <View
              style={{
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.95)",
                width: "100%",
                height: "100%",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              {trashButton}
            </View>
          </BlurView>
        );
      }

      return trashButton;
    }

    // Always show attachment button on the left
    if (disabled) {
      if (!hasGlassSupport) {
        return (
          <View
            style={[
              styles.glassMicButton,
              {
                borderRadius: 24,
                overflow: "hidden",
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.95)",
                opacity: 0.5,
                justifyContent: "center",
                alignItems: "center",
              },
            ]}
          >
            <IconSymbol name="paperclip" size={20} color={theme.colors.textSecondary} />
          </View>
        );
      }

      return (
        <View style={[styles.micButtonContainer, { opacity: 0.5 }]}>
          <GlassView style={styles.glassMicButton} glassEffectStyle="regular">
            <IconSymbol name="paperclip" size={20} color={theme.colors.textSecondary} />
          </GlassView>
        </View>
      );
    }

    const attachmentButton = (
      <PressablePrimitive
        style={styles.micButtonContainer}
        onPress={handleAttachmentPress}
        accessibilityRole="button"
        accessibilityLabel="Attach"
      >
        <GlassView style={styles.glassMicButton} glassEffectStyle="regular" tintColor="dark">
          <IconSymbol name="paperclip" size={20} color={theme.colors.text} />
        </GlassView>
      </PressablePrimitive>
    );

    if (Platform.OS === "android") {
      return (
        <PressablePrimitive
          style={[
            styles.glassMicButton,
            {
              borderRadius: 24,
              overflow: "hidden",
              backgroundColor: "rgba(40, 40, 40, 0.95)",
              justifyContent: "center",
              alignItems: "center",
            },
          ]}
          onPress={handleAttachmentPress}
          accessibilityRole="button"
          accessibilityLabel="Attach"
        >
          <IconSymbol name="paperclip" size={20} color={theme.colors.text} />
        </PressablePrimitive>
      );
    }

    if (!hasGlassSupport) {
      return (
        <BlurView
          intensity={80}
          tint="dark"
          style={[
            styles.glassMicButton,
            {
              borderRadius: 24,
              overflow: "hidden",
            },
          ]}
        >
          <View
            style={{
              backgroundColor: "rgba(255, 255, 255, 0.08)",
              width: "100%",
              height: "100%",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            {attachmentButton}
          </View>
        </BlurView>
      );
    }

    return attachmentButton;
  };

  // Render right button - mic when no text, send when there's text/attachments/recorded memo, or stop when recording
  const renderRightButton = () => {
    const hasContent = text.trim() || hasAttachments;

    // When we have a recorded memo, show send button on the right
    if (recordedMemo) {
      if (hasGlassSupport) {
        return (
          <PressablePrimitive
            style={[styles.micButtonContainer, memoSendRefusal !== null && { opacity: 0.5 }]}
            onPress={memoSendRefusal !== null ? undefined : handleVoiceMemoSend}
            disabled={memoSendRefusal !== null}
            haptic="light"
            accessibilityRole="button"
            accessibilityLabel="Send the voice memo"
          >
            <GlassView style={styles.glassSendButton} glassEffectStyle="regular" tintColor="dark">
              <View style={styles.sendButtonContent}>
                <IconSymbol name="arrow.up" size={20} color={theme.colors.primary} />
              </View>
            </GlassView>
          </PressablePrimitive>
        );
      }

      return (
        <PressablePrimitive
          style={[styles.micButtonContainer, memoSendRefusal !== null && { opacity: 0.5 }]}
          onPress={memoSendRefusal !== null ? undefined : handleVoiceMemoSend}
          disabled={memoSendRefusal !== null}
          haptic="light"
          accessibilityRole="button"
          accessibilityLabel="Send the voice memo"
        >
          <BlurView
            intensity={80}
            tint="dark"
            style={[
              styles.glassSendButton,
              {
                borderRadius: 24,
                overflow: "hidden",
              },
            ]}
          >
            <View
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.08)",
                width: "100%",
                height: "100%",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <IconSymbol name="arrow.up" size={20} color={theme.colors.primary} />
            </View>
          </BlurView>
        </PressablePrimitive>
      );
    }

    // When recording, show stop button
    if (isRecording) {
      if (hasGlassSupport) {
        return (
          <PressablePrimitive
            style={styles.micButtonContainer}
            onPress={stopRecording}
            accessibilityRole="button"
            accessibilityLabel="Stop recording"
          >
            <Animated.View style={[styles.micButtonContainer, micButtonStyle]}>
              <Animated.View
                style={[
                  styles.micPulse,
                  pulseStyle,
                  { backgroundColor: theme.colors.error || "#FF3B30" },
                ]}
              />
              <GlassView
                style={[
                  styles.glassMicButton,
                  { backgroundColor: theme.colors.error || "#FF3B30" },
                ]}
                glassEffectStyle="regular"
                tintColor="dark"
              >
                <IconSymbol name="stop.fill" size={20} color="#FFFFFF" />
              </GlassView>
            </Animated.View>
          </PressablePrimitive>
        );
      }

      return (
        <PressablePrimitive
          style={styles.micButtonContainer}
          onPress={stopRecording}
          accessibilityRole="button"
          accessibilityLabel="Stop recording"
        >
          <Animated.View style={[styles.micButtonContainer, micButtonStyle]}>
            <Animated.View
              style={[
                styles.micPulse,
                pulseStyle,
                { backgroundColor: theme.colors.error || "#FF3B30" },
              ]}
            />
            <BlurView
              intensity={80}
              tint="dark"
              style={[
                styles.glassMicButton,
                {
                  borderRadius: 24,
                  overflow: "hidden",
                },
              ]}
            >
              <View
                style={{
                  backgroundColor: theme.colors.error || "#FF3B30",
                  width: "100%",
                  height: "100%",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <IconSymbol name="stop.fill" size={20} color="#FFFFFF" />
              </View>
            </BlurView>
          </Animated.View>
        </PressablePrimitive>
      );
    }

    // The mic and the arrow are one morphing icon (I-4), in the mic button and
    // in the send button alike, with the send's teal fill under it.
    const micIcon = (
      <MicSendIcon morph={sendMorph} micColor={theme.colors.text} sendColor={ON_PRIMARY} />
    );
    const micFill = <SendFill morph={sendMorph} color={theme.colors.primary} />;

    // Has content - show send button
    if (hasContent) {
      const sendDisabled = disabled || isOverLimit;
      // A send that is not allowed shows its arrow grey, on no fill.
      const sendIcon = (
        <MicSendIcon
          morph={sendMorph}
          micColor={theme.colors.text}
          sendColor={sendDisabled ? theme.colors.textSecondary : ON_PRIMARY}
        />
      );
      const sendFill = sendDisabled ? null : micFill;

      if (hasGlassSupport) {
        return (
          <PressablePrimitive
            style={styles.micButtonContainer}
            onPress={handleSend}
            disabled={sendDisabled}
            haptic="light"
            accessibilityRole="button"
            accessibilityLabel="Send"
          >
            <GlassView style={styles.glassSendButton} glassEffectStyle="regular" tintColor="dark">
              {sendFill}
              <View style={styles.sendButtonContent}>{sendIcon}</View>
            </GlassView>
          </PressablePrimitive>
        );
      }

      if (Platform.OS === "android") {
        return (
          <PressablePrimitive
            style={[
              styles.glassSendButton,
              {
                borderRadius: 24,
                overflow: "hidden",
                backgroundColor: "rgba(40, 40, 40, 0.95)",
                justifyContent: "center",
                alignItems: "center",
              },
            ]}
            onPress={handleSend}
            disabled={sendDisabled}
            haptic="light"
            accessibilityRole="button"
            accessibilityLabel="Send"
          >
            {sendFill}
            {sendIcon}
          </PressablePrimitive>
        );
      }

      return (
        <PressablePrimitive
          style={styles.micButtonContainer}
          onPress={handleSend}
          disabled={sendDisabled}
          haptic="light"
          accessibilityRole="button"
          accessibilityLabel="Send"
        >
          <BlurView
            intensity={80}
            tint="dark"
            style={[
              styles.glassSendButton,
              {
                borderRadius: 24,
                overflow: "hidden",
              },
            ]}
          >
            <View
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.08)",
                width: "100%",
                height: "100%",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              {sendFill}
              {sendIcon}
            </View>
          </BlurView>
        </PressablePrimitive>
      );
    }

    // No content - show mic button (long press to record)
    if (disabled) {
      if (!hasGlassSupport) {
        return (
          <View
            style={[
              styles.glassMicButton,
              {
                borderRadius: 24,
                overflow: "hidden",
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.95)",
                opacity: 0.5,
                justifyContent: "center",
                alignItems: "center",
              },
            ]}
          >
            <IconSymbol name="mic.fill" size={20} color={theme.colors.textSecondary} />
          </View>
        );
      }

      return (
        <View style={[styles.micButtonContainer, { opacity: 0.5 }]}>
          <GlassView style={styles.glassMicButton} glassEffectStyle="regular">
            <IconSymbol name="mic.fill" size={20} color={theme.colors.textSecondary} />
          </GlassView>
        </View>
      );
    }

    const micButton = (
      <PressablePrimitive
        style={styles.micButtonContainer}
        onPress={startRecording}
        accessibilityRole="button"
        accessibilityLabel="Record a voice memo"
      >
        <Animated.View style={[styles.micButtonContainer, micButtonStyle]}>
          <GlassView style={styles.glassMicButton} glassEffectStyle="regular" tintColor="dark">
            {micFill}
            {micIcon}
          </GlassView>
        </Animated.View>
      </PressablePrimitive>
    );

    if (Platform.OS === "android") {
      return (
        <PressablePrimitive
          style={[
            styles.glassMicButton,
            {
              borderRadius: 24,
              overflow: "hidden",
              backgroundColor: "rgba(40, 40, 40, 0.95)",
              justifyContent: "center",
              alignItems: "center",
            },
          ]}
          onPress={startRecording}
          accessibilityRole="button"
          accessibilityLabel="Record a voice memo"
        >
          {micFill}
          <Animated.View style={micButtonStyle}>{micIcon}</Animated.View>
        </PressablePrimitive>
      );
    }

    if (!hasGlassSupport) {
      return (
        <BlurView
          intensity={80}
          tint="dark"
          style={[
            styles.glassMicButton,
            {
              borderRadius: 24,
              overflow: "hidden",
            },
          ]}
        >
          <View
            style={{
              backgroundColor: "rgba(255, 255, 255, 0.08)",
              width: "100%",
              height: "100%",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            {micButton}
          </View>
        </BlurView>
      );
    }

    return micButton;
  };

  const renderInputContent = () => {
    if (disabled) {
      return (
        <View style={[styles.textInput, { justifyContent: "center" }]}>
          <Text style={{ color: theme.colors.textSecondary, fontStyle: "italic" }}>
            {disabledMessage}
          </Text>
        </View>
      );
    }

    const showOverlay = isRecording || recordedMemo;

    return (
      // NOT `flex: 1`. In this column that means `flexBasis: 0%` on the HEIGHT,
      // so this view contributes NOTHING to its parent's content height and the
      // parent collapses onto `inputWrapper`'s `minHeight: 48` — the field stops
      // growing with the text.
      //
      // It only ever worked because the composer row was absolutely positioned:
      // Yoga measures an absolute subtree with an undefined main size, which
      // makes a zero basis resolve against content instead. Putting the row in
      // flow removed that accident. The height now flows up from the
      // TextInput, and `inputWrapper` centres it while it is still short.
      <View style={styles.inputContentSlot}>
        {/* The TextInput remains as the primary layout element to keep keyboard open */}
        <ComposerTextInput
          ref={textInputRef as any}
          // Memoised: a freshly built array here means a new style prop on every
          // render, which React Native pushes down to the native field. Cheap on
          // iOS, but on Android a native update lands on top of whatever the
          // user is doing — and mid-drag that is the selection. Stable identity
          // means a re-render that changes nothing sends nothing.
          style={textInputStyle}
          placeholder={pendingImage ? "Add a caption..." : "Message..."}
          placeholderTextColor={theme.colors.textSecondary}
          value={text}
          onChangeText={handleTextChange}
          onSelectionChange={handleSelectionChange}
          showSoftInputOnFocus={!suppressSoftInput}
          onTouchStart={handleFieldTouch}
          multiline
          contextMenuHidden={false}
          selectionColor={theme.colors.primary}
        />

        {/* Expand to the full-screen editor. Hidden while recording, where the
            field is showing a waveform rather than text. */}
        {!isRecording && !recordedMemo && (
          <Pressable
            onPress={() => {
              releaseField();
              setExpanded(true);
            }}
            hitSlop={8}
            style={styles.expandButton}
            accessibilityLabel="Expand message field"
          >
            <IconSymbol
              name="arrow.up.right.and.arrow.down.left"
              size={15}
              color={theme.colors.textSecondary}
            />
          </Pressable>
        )}

        {/* Character counter — appears only near the limit, red past it. Says how
            much to cut, which is the one thing an alert cannot. */}
        {showCounter && !isRecording && (
          // pointerEvents on a VIEW, not on the Text. This is display only and
          // must never take a touch — it sits over the input's bottom-right
          // corner, which is exactly where a selection gesture tends to start or
          // end. `pointerEvents` is a View prop; putting it on a Text is not
          // reliably honoured on Android, so the overlay kept swallowing the
          // gesture even with the prop set.
          <View pointerEvents="none" style={styles.charCounter}>
            <Text
              style={{
                fontSize: 11,
                color: isOverLimit ? theme.colors.error : theme.colors.textSecondary,
              }}
            >
              {counter}
            </Text>
          </View>
        )}

        {/* Overlay for Recording state */}
        {isRecording && !recordedMemo && (
          <View
            style={[
              StyleSheet.absoluteFill,
              {
                flexDirection: "row",
                justifyContent: "center",
                alignItems: "center",
                gap: 8,
              },
            ]}
            pointerEvents="none"
          >
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: theme.colors.error || "#FF3B30",
              }}
            />
            <Text style={[styles.recordingInputText, { color: theme.colors.text }]}>
              Recording {formatDuration(recordingDuration)}
            </Text>
          </View>
        )}

        {/* Overlay for Preview state */}
        {recordedMemo && (
          <View
            style={[
              StyleSheet.absoluteFill,
              {
                justifyContent: "center",
                paddingHorizontal: 0,
              },
            ]}
            pointerEvents="box-none"
          >
            <VoiceMemoPreview
              voiceMemo={recordedMemo}
              isSending={isSendingMemo}
              uploadProgress={isSendingMemo ? attachmentUploadProgress : undefined}
              onLoadStateChange={handleMemoLoadState}
            />
          </View>
        )}
      </View>
    );
  };

  // A CONSTANT bottom padding on both platforms: the input row never re-lays
  // itself out when a keyboard comes or goes, and ComposerLift alone moves it, by
  // the keyboard's height less this padding's excess over 16 (ChatScreen's
  // `offset`).
  // Android: a `keyboardHeight > 0 ? 16 : …` branch snapped the padding at
  // `keyboardDidShow`, the END of the keyboard's animation: a visible jump.
  // iOS (iPhone): the same branch changed the row's height
  // inside the lift's LayoutAnimation, so the field (a glass / blur native view)
  // ran an animation of its own while the attach and mic/send buttons followed
  // the keyboard. With nothing inside the row changing, it moves as one box.
  const inputBottomPadding = insets.bottom + (Platform.OS === "android" ? 12 : 4);
  const hasAttachments = pendingAttachments.length > 0 || pendingImage;

  /**
   * The composer is a COLUMN, not three boxes positioned by hand.
   *
   * It was `wrapperContainer` — {position:"relative"}, no height — holding three
   * ABSOLUTE children: the mention list and the reply bar at
   * `bottom: measuredInputHeight`, the input row at `bottom: 0`. Dragging the
   * mention list on Android scrolled the message list BEHIND it: the touch never
   * reached the list, which is why it looked like a broken FlatList and was not.
   *
   * Measured on device before changing anything:
   *
   *   composer.geometry {wrapperHeight: 0, inputRowY: -84, mentionY: -254}
   *
   * The parent's height really is zero and EVERY child sits above its origin —
   * so the ticket's own explanation ("the parent covers the input row, the rest
   * fall outside") was wrong. Nothing was inside. Something keeps the row at -84
   * reachable and does not extend to the list at -254; that asymmetry is now
   * moot rather than understood, and deliberately so — as flex children they are
   * inside the parent by construction, on every platform, and the question
   * cannot arise again.
   *
   * `measuredInputHeight`, `inputContainerHeight` and the
   * `48 + inputBottomPadding + 8` arithmetic went with them. They existed only
   * to place boxes that no longer need placing. So did the zIndex ordering: the
   * list and the reply bar used to share a `bottom` and fight over it, and now
   * they simply stack, which also means a reply and a mention can be seen at the
   * same time instead of one hiding the other.
   *
   * THIS CHANGES LAYOUT, ON PURPOSE: opening the mention list grows the composer
   * upward and the message list yields that space. A list has to occupy space to be touchable.
   *
   * ONE structure, not two. The glass and plain branches differed ONLY in how
   * the text field is wrapped, yet each carried a full copy of the composer —
   * which is how a fix here lands in one branch and is forgotten in the other.
   * Only the wrapping differs now, and only `renderInputField` knows about it.
   */
  const renderInputField = () => {
    if (hasGlassSupport) {
      return (
        <View style={styles.inputFieldSlot}>
          <GlassView
            style={styles.inputWrapper}
            glassEffectStyle="regular"
            isInteractive
            tintColor="dark"
          >
            {renderInputContent()}
          </GlassView>
        </View>
      );
    }
    if (Platform.OS === "ios") {
      return (
        <BlurView intensity={80} tint="dark" style={styles.inputBlurWrapper}>
          <View style={[styles.inputWrapper, styles.inputWrapperIos]}>{renderInputContent()}</View>
        </BlurView>
      );
    }
    return (
      <View style={[styles.inputBlurWrapper, styles.inputWrapper, styles.inputWrapperAndroid]}>
        {renderInputContent()}
      </View>
    );
  };

  const mentionList =
    isGroup && showMentions ? (
      <MentionSuggestions
        suggestions={mentionSuggestions}
        onSelect={handleMentionSelect}
        visible={showMentions}
      />
    ) : null;

  const replyBar =
    replyingTo && onCancelReply ? (
      <ReplyInputBar
        replyingTo={replyingTo}
        senderName={replyingSenderName || "Unknown"}
        onCancel={onCancelReply}
      />
    ) : null;

  return (
    <View
      style={[styles.wrapperContainer, hidden && styles.hidden]}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      pointerEvents={hidden ? "none" : "auto"}
    >
      {/*
        Always mounted so the modal can animate its own dismissal; it renders
        nothing at all while closed. See its header for why both halves matter.
      */}
      <ExpandedComposer
        visible={expanded}
        onClose={() => setExpanded(false)}
        value={text}
        onChangeText={handleTextChange}
        onSelectionChange={handleSelectionChange}
        // Closing AFTER the call, not inside it: handleSend clears the field
        // synchronously before it awaits anything, so by the time this runs the
        // draft is already gone and there is nothing left to lose.
        onSend={() => {
          handleSend();
          setExpanded(false);
        }}
        sendDisabled={disabled || isOverLimit || !text.trim()}
        showCounter={showCounter}
        isOverLimit={isOverLimit}
        counterValue={counter}
        replyBar={replyBar}
        mentions={mentionList}
        placeholder={pendingImage ? "Add a caption..." : "Message..."}
      />
      {mentionList && <View style={styles.mentionRow}>{mentionList}</View>}
      {/* Reply bar — a sibling above the input row, no longer stacked onto it. */}
      {replyBar}
      {/*
        The draft's link preview, as the message will carry it (a text send
        only); while it is on its way, a loading card in its place. The send
        waits for neither.
      */}
      {(draftLinkPreview || draftLinkPreviewLoading) &&
      pendingAttachments.length === 0 &&
      !pendingImage ? (
        <View style={styles.draftLinkPreview}>
          {draftLinkPreview ? (
            <LinkPreviewCard preview={draftLinkPreview} />
          ) : draftLinkPreviewLoading ? (
            <LinkPreviewLoadingCard url={draftLinkPreviewLoading.url} />
          ) : null}
          {onDismissDraftLinkPreview ? (
            <PressablePrimitive
              style={[styles.draftLinkPreviewDismiss, { backgroundColor: theme.colors.surface }]}
              onPress={onDismissDraftLinkPreview}
              feedback="opacity"
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              accessibilityRole="button"
              accessibilityLabel="Send without the link preview"
              testID="draft-link-preview-dismiss"
            >
              <IconSymbol name="xmark" size={12} color={theme.colors.text} />
            </PressablePrimitive>
          ) : null}
        </View>
      ) : null}
      {/*
        The picked attachments: a row of the column above the input row, like
        the reply bar. It was an absolute box hung above the
        input row (`bottom: "100%"`), outside every parent's bounds: on Android
        with the 3-button navigation bar it sat over the message list and slid
        behind the input row.
      */}
      {pendingAttachments.length > 0 && (
        <MultiAttachmentPreview
          attachments={pendingAttachments}
          onDelete={handleAttachmentDelete}
          isSending={isSendingAttachment}
          uploadProgress={isUploadingAttachment ? attachmentUploadProgress : undefined}
          onCancel={isUploadingAttachment ? onCancelUpload : undefined}
        />
      )}
      <View
        style={[
          styles.inputContainer,
          styles.inputContainerFlush,
          { paddingBottom: inputBottomPadding },
        ]}
      >
        {/* Legacy single image preview */}
        {pendingImage && pendingAttachments.length === 0 && (
          <ImagePreview
            uri={pendingImage.uri}
            onDelete={handleImageDelete}
            isSending={isSendingImage}
          />
        )}
        {renderLeftButton()}
        {renderInputField()}
        {renderRightButton()}
      </View>
    </View>
  );
});
