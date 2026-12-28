/**
 * VoiceFx — JS facade for the native voice-modulation Expo module.
 *
 * The native module (modules/react-native-voice-fx) is implemented separately
 * in iOS (Swift + AVAudioEngine + AVAssetWriter) and Android (Kotlin +
 * AudioRecord + MediaCodec + a small JNI DSP core). This file provides:
 *   1. The TypeScript contract every consumer (ChatInput, MediaController)
 *      programs against.
 *   2. A safe runtime probe (`isVoiceFxAvailable`) so JS can decide whether to
 *      take the modulated path or fall back to the existing recorder/track.
 *   3. Translation of native event streams ("meter" / "duration", and on iOS
 *      "ended") back into
 *      the per-recording callbacks the consumer registered, since Expo
 *      modules don't support per-call function arguments.
 *
 * When the native module is not yet linked (e.g. on Expo Go, or before
 * prebuild), `getVoiceFx()` returns null and all consumers fall back to the
 * vanilla expo-av / WebRTC paths transparently.
 */

import { Platform } from "react-native";

import type { VoiceEffectConfig } from "./types";

/**
 * Minimal local mirror of expo-modules-core's `EventSubscription` so this
 * file doesn't take a direct dependency on the package (which isn't hoisted
 * in the pnpm tree). Matches the runtime contract — only `remove()` is used.
 */
interface EventSubscription {
  remove(): void;
}

interface VoiceFxStartRecordingOptions {
  effect: VoiceEffectConfig;
  meteringEnabled: boolean;
  /** Called with normalized [0,1] level samples roughly every 100ms (matches expo-av). */
  onMeter?: (normalizedLevel: number) => void;
  /** Called with elapsed duration in milliseconds, roughly every 100ms. */
  onDuration?: (durationMs: number) => void;
  /**
   * iOS: the system ended this take (an interruption such as an incoming call, a route
   * change that stopped the engine, a media-services reset). The take's file is still
   * collected with `stopRecording`. Never called on Android.
   */
  onEnded?: (reason: string) => void;
}

interface VoiceFxRecordingResult {
  /** Local file URI of the m4a/AAC output, ready for upload. */
  uri: string;
  durationMs: number;
  /** iOS: the system ended the take before the stop (absent on Android). */
  endedBySystem?: boolean;
}

interface VoiceFxAttachResult {
  /** WebRTC track id of the processed audio track. */
  trackId: string;
}

interface VoiceFxNativeModule {
  // Live recording (voice memos)
  startRecording(opts: VoiceFxStartRecordingOptions): Promise<void>;
  stopRecording(): Promise<VoiceFxRecordingResult>;
  cancelRecording(): Promise<void>;
  /**
   * Hand the shared audio session back to the system (iOS: AVAudioSession
   * setActive(false); Android: a no-op because AudioRecord owns the device
   * directly and cancel() already released it).
   *
   * Recovery primitive ONLY — it is the deactivate step of the bounded
   * re-acquire a voice memo runs when a take produced zero milliseconds. Must never be called while a call is up: driving setActive on
   * a CallKit-owned session is explicitly forbidden by Apple DTS. Rejects if a
   * VoiceFx recording is still active.
   */
  releaseAudioSession(): Promise<void>;

  // Real-time call audio
  attachToWebRTCAudio(effect: VoiceEffectConfig): Promise<VoiceFxAttachResult>;
  detachFromWebRTCAudio(): Promise<void>;
  updateRealtimeEffect(effect: VoiceEffectConfig): Promise<void>;

  // Offline file processing (legacy / imported audio)
  processFile(input: { uri: string; effect: VoiceEffectConfig }): Promise<VoiceFxRecordingResult>;
}

/**
 * Shape of the raw native module object exposed by the Expo module.
 * `startRecording` here takes only the serializable subset of options; the
 * `onMeter`/`onDuration` callbacks come back as events on the module itself.
 */
interface RawNativeModule {
  startRecording(opts: { effect: VoiceEffectConfig; meteringEnabled: boolean }): Promise<void>;
  stopRecording(): Promise<VoiceFxRecordingResult>;
  cancelRecording(): Promise<void>;
  releaseAudioSession(): Promise<void>;
  attachToWebRTCAudio(effect: VoiceEffectConfig): Promise<VoiceFxAttachResult>;
  detachFromWebRTCAudio(): Promise<void>;
  updateRealtimeEffect(effect: VoiceEffectConfig): Promise<void>;
  processFile(input: { uri: string; effect: VoiceEffectConfig }): Promise<VoiceFxRecordingResult>;
  addListener(
    eventName: "meter" | "duration" | "ended",
    listener: (event: any) => void,
  ): EventSubscription;
}

let cachedRaw: RawNativeModule | null | undefined;
let cachedFacade: VoiceFxNativeModule | null | undefined;

function loadRawNative(): RawNativeModule | null {
  if (cachedRaw !== undefined) return cachedRaw;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("react-native-voice-fx");
    const candidate: RawNativeModule | undefined = mod?.default ?? mod?.VoiceFx ?? mod;
    if (candidate && typeof candidate.startRecording === "function") {
      cachedRaw = candidate;
      return cachedRaw;
    }
  } catch {
    // Not present in the bundle.
  }
  cachedRaw = null;
  return cachedRaw;
}

/**
 * Returns the high-level native module facade if the binding is linked at
 * runtime, or null otherwise. Result is cached after the first call.
 */
export function getVoiceFx(): VoiceFxNativeModule | null {
  if (cachedFacade !== undefined) return cachedFacade;
  const raw = loadRawNative();
  if (!raw) {
    cachedFacade = null;
    return cachedFacade;
  }

  // Subscriptions held only between startRecording / stopRecording.
  let meterSub: EventSubscription | null = null;
  let durationSub: EventSubscription | null = null;
  let endedSub: EventSubscription | null = null;

  const detachListeners = () => {
    if (meterSub) {
      meterSub.remove();
      meterSub = null;
    }
    if (durationSub) {
      durationSub.remove();
      durationSub = null;
    }
    if (endedSub) {
      endedSub.remove();
      endedSub = null;
    }
  };

  cachedFacade = {
    async startRecording(opts) {
      detachListeners(); // Defensive: ensure previous run is fully torn down.

      if (opts.onMeter) {
        const cb = opts.onMeter;
        meterSub = raw.addListener("meter", event => {
          if (typeof event?.level === "number") cb(event.level);
        });
      }
      if (opts.onDuration) {
        const cb = opts.onDuration;
        durationSub = raw.addListener("duration", event => {
          if (typeof event?.durationMs === "number") cb(event.durationMs);
        });
      }
      // Only iOS's module declares the event; Android's is not asked for one it never sends.
      // MUTATION: not subscribed — a memo the system stopped stays "recording" for good.
      if (opts.onEnded && Platform.OS === "ios") {
        const cb = opts.onEnded;
        endedSub = raw.addListener("ended", event => {
          cb(typeof event?.reason === "string" ? event.reason : "unknown");
        });
      }

      try {
        await raw.startRecording({
          effect: opts.effect,
          meteringEnabled: opts.meteringEnabled,
        });
      } catch (err) {
        detachListeners();
        throw err;
      }
    },
    async stopRecording() {
      try {
        return await raw.stopRecording();
      } finally {
        detachListeners();
      }
    },
    async cancelRecording() {
      try {
        await raw.cancelRecording();
      } finally {
        detachListeners();
      }
    },
    releaseAudioSession: () => raw.releaseAudioSession(),
    attachToWebRTCAudio: effect => raw.attachToWebRTCAudio(effect),
    detachFromWebRTCAudio: () => raw.detachFromWebRTCAudio(),
    updateRealtimeEffect: effect => raw.updateRealtimeEffect(effect),
    processFile: input => raw.processFile(input),
  };
  return cachedFacade;
}

export function isVoiceFxAvailable(): boolean {
  return getVoiceFx() !== null;
}
