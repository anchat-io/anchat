package expo.modules.voicefx

import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.os.Build
import java.io.File
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tanh

/**
 * AudioRecorderEngine (Android) — captures mic audio, applies the Anonymous
 * effect with two anti-reversibility DSP layers, and encodes to AAC/m4a.
 *
 * Pipeline (per input block):
 *   1. Resample (random pitch ratio in [-4, -2] semitones)
 *   2. Ring modulator with LFO-wobbled carrier (defeats fixed-carrier
 *      demodulation attacks)
 *   3. Soft tanh limiter → AAC encode
 *
 * All randomized parameters are generated per recording from SecureRandom and
 * never leave this object. Mirrors iOS AudioEngineRecorder line-by-line.
 */
class AudioRecorderEngine(
    private val context: Context,
    private val meteringEnabled: Boolean,
    /**
     * When true, capture and encode WITHOUT the anonymising DSP — a plain voice
     * memo. This module is the app's only voice-memo recorder now, masked or not;
     * see the iOS AudioEngineRecorder comment for why the expo-audio recorder was
     * dropped.
     */
    private val bypassEffect: Boolean = false,
    private val onMeter: (Double) -> Unit,
    private val onDuration: (Long) -> Unit,
) {
    data class Outcome(val fileUri: String, val durationMs: Long)

    private val sampleRate = 44_100

    // ----- Per-recording randomized parameters -----
    private val pitchRatio: Double
    private val ringModBaseHz: Double
    private val ringModLfoRateHz: Double
    private val ringModLfoDepthHz: Double
    private val wetMix: Double

    init {
        val rng = SecureRandom()
        val semitones = randomDouble(rng, -4.0, -2.0)
        pitchRatio = 2.0.pow(semitones / 12.0)
        ringModBaseHz = randomDouble(rng, 60.0, 110.0)
        ringModLfoRateHz = randomDouble(rng, 1.0, 5.0)
        ringModLfoDepthHz = randomDouble(rng, 2.0, 7.0)
        wetMix = randomDouble(rng, 0.35, 0.50)
    }

    private val active = AtomicBoolean(false)
    private val cancelled = AtomicBoolean(false)
    private var captureThread: Thread? = null

    private lateinit var audioRecord: AudioRecord
    private lateinit var encoder: MediaCodec
    private lateinit var muxer: MediaMuxer
    private var trackIndex: Int = -1
    private var muxerStarted = false

    private val outputFile = File(
        context.cacheDir,
        "voice_memo_${UUID.randomUUID()}.m4a",
    )

    // ----- DSP state -----
    private var resamplerCursor = 0.0
    private var ringModPhaseFrames = 0L
    /**
     * Phase accumulator for the carrier oscillator. Required because the
     * carrier's instantaneous frequency varies (LFO wobble), so we cannot
     * derive its phase as 2π·f·t — we must integrate f over time.
     */
    private var ringModCarrierPhase = 0.0

    @Volatile private var encodedFrameCount: Long = 0L
    private var lastDurationEmittedMs: Long = -1

    fun start() {
        if (active.get()) throw IllegalStateException("Recorder is already active")

        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) throw IllegalStateException("AudioRecord.getMinBufferSize failed: $minBuf")
        val recordBufferBytes = max(minBuf, sampleRate * 2 / 5) // ~200ms

        // MIC source: plain audio recording. VOICE_COMMUNICATION is reserved for VoIP and on
        // some Android versions triggers privacy indicators / brief activity-state churn that
        // backgrounds the app momentarily, which in turn fires the biometric re-auth gate.
        audioRecord = AudioRecord(
            MediaRecorder.AudioSource.MIC,
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            recordBufferBytes,
        )
        if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
            audioRecord.release()
            throw IllegalStateException("AudioRecord failed to initialize")
        }

        val format = MediaFormat.createAudioFormat(
            MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, 1
        ).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, 64_000)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16 * 1024)
        }
        encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        encoder.start()

        muxer = MediaMuxer(outputFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

        active.set(true)
        cancelled.set(false)
        audioRecord.startRecording()

        captureThread = Thread({ runCaptureLoop() }, "voice-fx-capture").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
    }

    suspend fun stop(): Outcome {
        if (!active.get()) throw IllegalStateException("Recorder is not active")
        active.set(false)
        captureThread?.join(2_000)

        try {
            encoder.signalEndOfInputStream()
        } catch (_: Throwable) {
            // Pre-input-surface encoders use queueInputBuffer with EOS instead — handled in loop.
        }
        drainEncoder(endOfStream = true)

        try { audioRecord.stop() } catch (_: Throwable) {}
        try { audioRecord.release() } catch (_: Throwable) {}
        try { encoder.stop() } catch (_: Throwable) {}
        try { encoder.release() } catch (_: Throwable) {}
        if (muxerStarted) {
            try { muxer.stop() } catch (_: Throwable) {}
        }
        try { muxer.release() } catch (_: Throwable) {}

        val durationMs = (encodedFrameCount * 1000.0 / sampleRate).toLong()
        val uri = "file://${outputFile.absolutePath}"
        return Outcome(uri, durationMs)
    }

    fun cancel() {
        cancelled.set(true)
        active.set(false)
        captureThread?.join(1_000)
        try { audioRecord.stop() } catch (_: Throwable) {}
        try { audioRecord.release() } catch (_: Throwable) {}
        try { encoder.stop() } catch (_: Throwable) {}
        try { encoder.release() } catch (_: Throwable) {}
        try { if (muxerStarted) muxer.stop() } catch (_: Throwable) {}
        try { muxer.release() } catch (_: Throwable) {}
        outputFile.delete()
    }

    // -----------------------------------------------------------------
    // Capture + DSP loop
    // -----------------------------------------------------------------
    private fun runCaptureLoop() {
        val pcmBuf = ShortArray(sampleRate / 5) // ~200ms slices
        try {
            while (active.get() && !cancelled.get()) {
                val read = audioRecord.read(pcmBuf, 0, pcmBuf.size)
                if (read <= 0) continue

                val mono = FloatArray(read)
                for (i in 0 until read) {
                    mono[i] = pcmBuf[i] / 32768.0f
                }

                if (meteringEnabled) {
                    var sumSq = 0.0f
                    for (s in mono) sumSq += s * s
                    val rms = sqrt(sumSq / read.toDouble())
                    val db = 20.0 * log10(max(rms, 1e-7))
                    val normalized = max(0.0, min(1.0, (db + 60.0) / 60.0))
                    onMeter(normalized)
                }

                // ----- The anonymising DSP. Skipped entirely for a plain memo
                // (bypass), where `stage` is simply the captured mono signal.
                // Everything below the branch is shared, so a plain memo and a
                // masked one travel the same capture path. Mirrors iOS. -----
                val stage: MutableList<Float>

                if (bypassEffect) {
                    stage = ArrayList(read)
                    for (i in 0 until read) stage.add(mono[i])
                } else {
                    // ----- Layer 1: Resampling pitch shift -----
                    val ratio = pitchRatio
                    val firstCursor = resamplerCursor
                    val available = read.toDouble()
                    stage = ArrayList((available / ratio).toInt() + 4)
                    var c = firstCursor
                    while (c + 1.0 < firstCursor + available) {
                        val local = c - firstCursor
                        val i0 = floor(local).toInt()
                        val i1 = min(i0 + 1, read - 1)
                        val frac = (local - i0).toFloat()
                        stage.add(mono[i0] * (1 - frac) + mono[i1] * frac)
                        c += ratio
                    }
                    resamplerCursor = c - available
                    if (resamplerCursor < 0) resamplerCursor = 0.0

                    if (stage.isEmpty()) continue

                    // ----- Layer 2: Ring modulator with LFO-wobbled carrier -----
                    // Phase accumulated per-sample (∫f dt) — see iOS comment.
                    val twoPiOverSr = 2.0 * PI / sampleRate
                    val mixWet = wetMix.toFloat()
                    val mixDry = (1.0 - wetMix).toFloat()
                    val lfo = 2.0 * PI * ringModLfoRateHz / sampleRate
                    for (i in stage.indices) {
                        val t = (ringModPhaseFrames + i).toDouble()
                        val f = ringModBaseHz + ringModLfoDepthHz * sin(lfo * t)
                        ringModCarrierPhase += twoPiOverSr * f
                        val carrier = sin(ringModCarrierPhase).toFloat()
                        val dry = stage[i]
                        stage[i] = dry * mixDry + dry * carrier * mixWet
                    }
                    ringModPhaseFrames += stage.size

                    // ----- Soft tanh limiter — protects encoder from clipping when
                    // random params land near upper bounds. Smooth, no harsh distortion.
                    for (i in stage.indices) {
                        stage[i] = tanh(stage[i] * 1.2f) * 0.95f
                    }
                }

                if (stage.isEmpty()) continue

                // float → short PCM
                val pcm = ShortArray(stage.size)
                for (i in stage.indices) {
                    val v = (stage[i] * 32767.0f).toInt()
                    pcm[i] = max(Short.MIN_VALUE.toInt(), min(Short.MAX_VALUE.toInt(), v)).toShort()
                }

                feedEncoder(pcm)
                drainEncoder(endOfStream = false)

                encodedFrameCount += stage.size
                val durationMs = (encodedFrameCount * 1000.0 / sampleRate).toLong()
                if (durationMs - lastDurationEmittedMs >= 100) {
                    lastDurationEmittedMs = durationMs
                    onDuration(durationMs)
                }
            }
        } catch (t: Throwable) {
            android.util.Log.e("VoiceFx", "Capture loop crashed", t)
        }
    }

    private fun feedEncoder(pcm: ShortArray) {
        val bytes = ByteArray(pcm.size * 2)
        var bi = 0
        for (s in pcm) {
            bytes[bi++] = (s.toInt() and 0xFF).toByte()
            bytes[bi++] = ((s.toInt() shr 8) and 0xFF).toByte()
        }

        var offset = 0
        while (offset < bytes.size) {
            val idx = encoder.dequeueInputBuffer(10_000)
            if (idx < 0) break
            val buf: ByteBuffer = encoder.getInputBuffer(idx) ?: break
            buf.clear()
            val toWrite = min(buf.capacity(), bytes.size - offset)
            buf.put(bytes, offset, toWrite)
            val ptsUs = (encodedFrameCount * 1_000_000L / sampleRate)
            encoder.queueInputBuffer(idx, 0, toWrite, ptsUs, 0)
            offset += toWrite
        }
    }

    private fun drainEncoder(endOfStream: Boolean) {
        if (endOfStream) {
            val idx = encoder.dequeueInputBuffer(10_000)
            if (idx >= 0) {
                val ptsUs = (encodedFrameCount * 1_000_000L / sampleRate)
                encoder.queueInputBuffer(idx, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            }
        }

        val info = MediaCodec.BufferInfo()
        loop@ while (true) {
            val outIdx = encoder.dequeueOutputBuffer(info, if (endOfStream) 10_000 else 0)
            when {
                outIdx == MediaCodec.INFO_TRY_AGAIN_LATER -> if (!endOfStream) break@loop
                outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    if (muxerStarted) throw IllegalStateException("Encoder format changed twice")
                    val fmt = encoder.outputFormat
                    trackIndex = muxer.addTrack(fmt)
                    muxer.start()
                    muxerStarted = true
                }
                outIdx >= 0 -> {
                    val out = encoder.getOutputBuffer(outIdx)
                    if (out != null && info.size > 0 && muxerStarted &&
                        (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                        out.position(info.offset)
                        out.limit(info.offset + info.size)
                        muxer.writeSampleData(trackIndex, out, info)
                    }
                    encoder.releaseOutputBuffer(outIdx, false)
                    if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break@loop
                }
            }
            if (Build.VERSION.SDK_INT < 21 && outIdx < 0 && !endOfStream) break
        }
    }

    private fun randomDouble(rng: SecureRandom, lo: Double, hi: Double): Double =
        lo + rng.nextDouble() * (hi - lo)
}

