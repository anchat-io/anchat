package expo.modules.voicefx

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * VoiceFxModule (Android) — Expo bridge.
 *
 * Mirrors the iOS API. The recorder generates all DSP parameters internally
 * from a CSPRNG; the bridge only carries the on/off contract.
 *
 * Events:
 *   - "meter"    payload: { level: Double in [0,1] }
 *   - "duration" payload: { durationMs: Long }
 */
class VoiceFxModule : Module() {
    private var recorder: AudioRecorderEngine? = null
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    override fun definition() = ModuleDefinition {
        Name("VoiceFx")

        Events("meter", "duration")

        AsyncFunction("startRecording") { opts: Map<String, Any?>, promise: expo.modules.kotlin.Promise ->
            scope.launch {
                try {
                    recorder?.let {
                        runCatching { it.cancel() }
                        recorder = null
                    }
                    // Native side ignores legacy effect params; only the on/off
                    // contract matters here. "off" USED TO BE REJECTED, on the
                    // theory that a plain memo belongs to a different recorder —
                    // that was the mistake. This module is now the app's single
                    // voice-memo recorder; "off" means capture without the
                    // anonymising DSP. Mirrors iOS.
                    val effectMap = opts["effect"] as? Map<String, Any?>
                    val bypass = (effectMap?.get("type") as? String) == "off"
                    val metering = (opts["meteringEnabled"] as? Boolean) ?: true

                    val ctx = appContext.reactContext
                        ?: throw CodedException("E_VOICEFX_NO_CONTEXT", "Missing react context", null)

                    val engine = AudioRecorderEngine(
                        context = ctx,
                        meteringEnabled = metering,
                        bypassEffect = bypass,
                        onMeter = { level -> sendEvent("meter", mapOf("level" to level)) },
                        onDuration = { ms -> sendEvent("duration", mapOf("durationMs" to ms)) },
                    )
                    engine.start()
                    recorder = engine
                    promise.resolve(null)
                } catch (e: Throwable) {
                    promise.reject("E_VOICEFX_START", e.message ?: "Unknown error", e)
                }
            }
        }

        AsyncFunction("stopRecording") { promise: expo.modules.kotlin.Promise ->
            val engine = recorder
            if (engine == null) {
                promise.reject("E_VOICEFX_NOT_RECORDING", "No active recording", null)
                return@AsyncFunction
            }
            scope.launch {
                try {
                    val outcome = engine.stop()
                    recorder = null
                    promise.resolve(
                        mapOf(
                            "uri" to outcome.fileUri,
                            "durationMs" to outcome.durationMs.toInt(),
                        )
                    )
                } catch (e: Throwable) {
                    recorder = null
                    promise.reject("E_VOICEFX_STOP", e.message ?: "Unknown error", e)
                }
            }
        }

        AsyncFunction("cancelRecording") { promise: expo.modules.kotlin.Promise ->
            scope.launch {
                try {
                    recorder?.cancel()
                    recorder = null
                    promise.resolve(null)
                } catch (e: Throwable) {
                    promise.reject("E_VOICEFX_CANCEL", e.message ?: "Unknown error", e)
                }
            }
        }

        /**
         * iOS counterpart of the AVAudioSession hand-back used by the voice-memo
         * re-acquire. Android has no shared session object to
         * deactivate: `AudioRecord` owns the input device directly and
         * `AudioRecorderEngine.cancel()` already releases it, so by the time this
         * is called the microphone is genuinely free. Resolving here — rather
         * than rejecting or omitting the method — keeps ONE re-acquire code path
         * on the JS side instead of a platform branch.
         */
        AsyncFunction("releaseAudioSession") { promise: expo.modules.kotlin.Promise ->
            promise.resolve(null)
        }

        AsyncFunction("attachToWebRTCAudio") { _: Map<String, Any?>, promise: expo.modules.kotlin.Promise ->
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Real-time call modulation lands in PR2", null)
        }

        AsyncFunction("detachFromWebRTCAudio") { promise: expo.modules.kotlin.Promise ->
            promise.resolve(null)
        }

        AsyncFunction("updateRealtimeEffect") { _: Map<String, Any?>, promise: expo.modules.kotlin.Promise ->
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Real-time call modulation lands in PR2", null)
        }

        AsyncFunction("processFile") { _: Map<String, Any?>, promise: expo.modules.kotlin.Promise ->
            promise.reject("E_VOICEFX_UNIMPLEMENTED", "Offline file processing not yet wired", null)
        }
    }
}
