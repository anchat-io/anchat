import ExpoModulesCore
import AVFoundation
import CallKit

/**
 * VoiceFxModule — Expo bridge for the VoiceFx feature.
 *
 * Exposes startRecording / stopRecording / cancelRecording to JS, plus
 * stubs for the WebRTC integration that ships in PR2. The heavy lifting
 * (AVAudioEngine wiring, DSP, AAC encoding, per-recording randomized
 * parameter generation) lives in `AudioEngineRecorder`.
 *
 * Events:
 *   - "meter"    payload: { level: Double in [0,1] }
 *   - "duration" payload: { durationMs: Int }
 *   - "ended"    payload: { reason: String } — the system ended the take (an
 *                interruption, a route change that stopped the engine, a
 *                media-services reset). Sent only for the module's current take;
 *                the take's file is then collected with stopRecording as usual.
 */
public final class VoiceFxModule: Module {
    private var recorder: AudioEngineRecorder?
    /// The current take: an "ended" of an older recorder is not sent. Written on the
    /// module's queue, read on the main queue: held under `takeLock`.
    private var currentTake: UUID?
    private let takeLock = NSLock()

    private func isCurrentTake(_ take: UUID) -> Bool {
        takeLock.lock()
        defer { takeLock.unlock() }
        return currentTake == take
    }

    /// No take is current: an "ended" still queued for the last one is dropped here.
    private func clearCurrentTake() {
        takeLock.lock()
        currentTake = nil
        takeLock.unlock()
    }
    /// Read-only view of the system call list, used to refuse an audio-session
    /// deactivate while CallKit owns the session. Held as a property because a
    /// CXCallObserver must outlive the read to report reliably.
    private let callObserver = CXCallObserver()

    public func definition() -> ModuleDefinition {
        Name("VoiceFx")

        Events("meter", "duration", "ended")

        AsyncFunction("startRecording") { (opts: [String: Any], promise: Promise) in
            do {
                // Whatever recorder is still held goes, finished or not: a take nobody
                // collected (its file included) is not left behind the new one.
                if let held = self.recorder {
                    self.clearCurrentTake()
                    try held.cancel()
                    self.recorder = nil
                }
                // The "effect" payload is opaque to the bridge — the native
                // recorder generates all DSP parameters internally from a CSPRNG.
                // The bridge only reads the on/off contract.
                //
                // "off" USED TO BE REJECTED here, on the theory that a plain memo
                // belongs to a different recorder. That turned out to be the
                // mistake: the expo-audio recorder records silence on device
                // (constant ~57 KB files whatever the duration, metering flat at
                // zero, `isRecording` still true) because its session setup is
                // hardcoded and not reachable from JS, while this path never
                // failed once in the same session. This module is now the app's
                // single voice-memo recorder; "off" means capture without the
                // anonymising DSP, on the exact same session and capture code.
                let effectType = (opts["effect"] as? [String: Any])?["type"] as? String
                let bypass = effectType == "off"
                let metering = (opts["meteringEnabled"] as? Bool) ?? true

                let take = UUID()
                self.takeLock.lock()
                self.currentTake = take
                self.takeLock.unlock()
                let recorder = try AudioEngineRecorder(
                    meteringEnabled: metering,
                    bypassEffect: bypass,
                    onMeter: { [weak self] level in
                        self?.sendEvent("meter", ["level": level])
                    },
                    onDuration: { [weak self] ms in
                        self?.sendEvent("duration", ["durationMs": ms])
                    },
                    onEnded: { [weak self] reason in
                        guard let self = self, self.isCurrentTake(take) else { return }
                        self.sendEvent("ended", ["reason": reason])
                    }
                )
                try recorder.start()
                self.recorder = recorder
                promise.resolve(nil)
            } catch {
                promise.reject("E_VOICEFX_START", error.localizedDescription)
            }
        }

        AsyncFunction("stopRecording") { (promise: Promise) in
            guard let recorder = self.recorder else {
                promise.reject("E_VOICEFX_NOT_RECORDING", "No active recording")
                return
            }
            // The take is being collected: its "ended" is no longer news.
            self.clearCurrentTake()
            recorder.stop { result in
                // A newer take may hold the module by now: only this take's recorder goes.
                if self.recorder === recorder {
                    self.recorder = nil
                }
                switch result {
                case .success(let outcome):
                    promise.resolve([
                        "uri": outcome.fileURL.absoluteString,
                        "durationMs": outcome.durationMs,
                        "endedBySystem": outcome.endedBySystem
                    ])
                case .failure(let error):
                    promise.reject("E_VOICEFX_STOP", error.localizedDescription)
                }
            }
        }

        AsyncFunction("cancelRecording") { (promise: Promise) in
            do {
                // An "ended" queued before this cancel (a re-acquire's) is dropped.
                self.clearCurrentTake()
                try self.recorder?.cancel()
                self.recorder = nil
                promise.resolve(nil)
            } catch {
                promise.reject("E_VOICEFX_CANCEL", error.localizedDescription)
            }
        }

        /**
         * Hand the shared AVAudioSession back to the system.
         *
         * WHY THIS IS HERE. Recovering a microphone that reports itself
         * unavailable is, industry-wide, deactivate → reconfigure → reactivate →
         * fresh recorder. Neither expo-audio nor expo-av exposes the deactivate
         * step to JS, and this module is the only audio native code we own — so
         * the primitive lives here. It is the ONLY thing this function does; it
         * neither starts nor stops a recording.
         *
         * WHEN IT MAY BE CALLED. Only between voice-memo takes, as the middle
         * step of a bounded re-acquire after a take produced zero milliseconds.
         *
         * NEVER DURING A CALL, and that is enforced HERE rather than trusted to
         * the caller. Apple DTS is explicit that an app must not drive setActive
         * on a CallKit-owned session — doing so "is very likely to introduce
         * failures somewhere else". A minimized call leaves the whole app
         * navigable, so a user CAN walk into a chat and record a memo while a
         * call is live; the CXCallObserver check below is what makes that
         * harmless. Enforcing it in the module means every future caller is
         * covered, not just today's one.
         *
         * `.notifyOthersOnDeactivation` lets whatever was ducked resume, which
         * is the correct courtesy when we are genuinely done with the session.
         */
        AsyncFunction("releaseAudioSession") { (promise: Promise) in
            if self.recorder?.isActive == true {
                promise.reject("E_VOICEFX_SESSION_BUSY",
                    "releaseAudioSession called while a recording is active")
                return
            }
            if self.callObserver.calls.contains(where: { !$0.hasEnded }) {
                promise.reject("E_VOICEFX_SESSION_IN_CALL",
                    "refusing to deactivate an audio session owned by an active call")
                return
            }
            do {
                try AVAudioSession.sharedInstance()
                    .setActive(false, options: [.notifyOthersOnDeactivation])
                promise.resolve(nil)
            } catch {
                promise.reject("E_VOICEFX_SESSION_RELEASE", error.localizedDescription)
            }
        }

        // ----- Real-time WebRTC integration (PR2) -----
        AsyncFunction("attachToWebRTCAudio") { (_: [String: Any], promise: Promise) in
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Real-time call modulation lands in PR2")
        }

        AsyncFunction("detachFromWebRTCAudio") { (promise: Promise) in
            promise.resolve(nil)
        }

        AsyncFunction("updateRealtimeEffect") { (_: [String: Any], promise: Promise) in
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Real-time call modulation lands in PR2")
        }

        // ----- Offline file processing -----
        AsyncFunction("processFile") { (_: [String: Any], promise: Promise) in
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Offline file processing not yet wired")
        }
    }
}
