import Foundation
import AVFoundation
import Security

/**
 * AudioEngineRecorder — captures mic audio, applies the Anonymous effect
 * with two anti-reversibility DSP layers, and encodes to AAC/m4a.
 *
 * Pipeline (per input block):
 *   1. Resample (random pitch ratio in [-4, -2] semitones)
 *   2. Ring modulator with LFO-wobbled carrier (defeats fixed-carrier
 *      demodulation attacks)
 *   3. Resample to output rate (44.1k) → soft tanh limiter → AAC encode
 *
 * All randomized parameters are generated per recording from SecRandomCopyBytes
 * and never leave this object. They are not persisted, logged, or returned.
 */
final class AudioEngineRecorder {
    struct Outcome {
        let fileURL: URL
        let durationMs: Int
    }

    private let meteringEnabled: Bool
    /**
     * When true, capture and encode WITHOUT the anonymising DSP — a plain voice
     * memo.
     *
     * This module is now the app's ONLY voice-memo recorder, masked or not. The
     * reason is measured, not aesthetic: the expo-audio recorder produced silent
     * takes on device (constant ~57 KB files regardless of duration, metering flat
     * at zero, `isRecording` reporting true) while this path never failed once in
     * the same session. Its `prepare()` hardcodes `mode: .default` and inherits
     * whatever category options the last `setAudioMode` happened to store, and
     * NONE of that is reachable from JS — so the session it records on is not
     * something the app can specify. configureSession() below states the session
     * it wants, every take: that is single ownership.
     */
    private let bypassEffect: Bool
    private let onMeter: (Double) -> Void
    private let onDuration: (Int) -> Void

    private let engine = AVAudioEngine()
    private var assetWriter: AVAssetWriter?
    private var assetWriterInput: AVAssetWriterInput?
    private var fileURL: URL = URL(fileURLWithPath: NSTemporaryDirectory())

    private let outputSampleRate: Double = 44_100.0
    private var inputSampleRate: Double = 44_100.0

    // ----- Per-recording randomized parameters -----
    private let pitchRatio: Double           // resampling ratio (random pitch)
    private let ringModBaseHz: Double        // ring modulator carrier center
    private let ringModLfoRateHz: Double     // LFO rate that wobbles the carrier
    private let ringModLfoDepthHz: Double    // LFO depth (Hz peak deviation)
    private let wetMix: Double               // wet/dry mix

    // ----- DSP state -----
    private var resamplerInputCursor: Double = 0
    private var ringModPhaseFrames: Double = 0
    /// Phase accumulator for the carrier oscillator. Required because the
    /// carrier's instantaneous frequency varies (LFO wobble), so we cannot
    /// derive its phase as `2π·f·t` — we must integrate f over time.
    private var ringModCarrierPhase: Double = 0

    private var lastEmittedDurationMs: Int = -1
    private var encodedFrameCount: Int64 = 0
    private var stopping = false

    private let processingQueue = DispatchQueue(label: "io.anchat.voicefx.recorder", qos: .userInitiated)

    private(set) var isActive: Bool = false

    init(
        meteringEnabled: Bool,
        bypassEffect: Bool = false,
        onMeter: @escaping (Double) -> Void,
        onDuration: @escaping (Int) -> Void
    ) throws {
        self.meteringEnabled = meteringEnabled
        self.bypassEffect = bypassEffect
        self.onMeter = onMeter
        self.onDuration = onDuration

        let semitones = Self.randomDouble(in: -4.0 ... -2.0)
        self.pitchRatio = pow(2.0, semitones / 12.0)
        self.ringModBaseHz = Self.randomDouble(in: 60.0 ... 110.0)
        self.ringModLfoRateHz = Self.randomDouble(in: 1.0 ... 5.0)
        self.ringModLfoDepthHz = Self.randomDouble(in: 2.0 ... 7.0)
        self.wetMix = Self.randomDouble(in: 0.35 ... 0.50)
    }

    func start() throws {
        try configureSession()
        try setupAssetWriter()
        try setupEngineTap()
        try engine.start()
        isActive = true
    }

    func stop(_ completion: @escaping (Result<Outcome, Error>) -> Void) {
        guard isActive else {
            completion(.failure(NSError(domain: "VoiceFx", code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Recorder is not active"])))
            return
        }
        stopping = true
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()

        processingQueue.async { [weak self] in
            guard let self = self else { return }
            self.assetWriterInput?.markAsFinished()

            let writer = self.assetWriter
            writer?.finishWriting {
                self.isActive = false
                if let err = writer?.error {
                    DispatchQueue.main.async { completion(.failure(err)) }
                    return
                }
                let durationMs = Int(Double(self.encodedFrameCount) / self.outputSampleRate * 1000.0)
                let outcome = Outcome(fileURL: self.fileURL, durationMs: durationMs)
                DispatchQueue.main.async { completion(.success(outcome)) }
            }
        }
    }

    func cancel() throws {
        stopping = true
        if engine.isRunning {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        assetWriterInput?.markAsFinished()
        let writer = assetWriter
        writer?.cancelWriting()
        try? FileManager.default.removeItem(at: fileURL)
        isActive = false
    }

    // MARK: - Setup

    private func configureSession() throws {
        let session = AVAudioSession.sharedInstance()
        var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
        if #available(iOS 17.0, *) {
            options.insert(.allowBluetoothHFP)
        } else {
            options.insert(.allowBluetooth)
        }
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
        try session.setActive(true, options: [])
    }

    private func setupAssetWriter() throws {
        let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        fileURL = cacheDir.appendingPathComponent("voice_memo_\(UUID().uuidString).m4a")

        let writer = try AVAssetWriter(outputURL: fileURL, fileType: .m4a)

        let outputSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: outputSampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 64_000
        ]
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: outputSettings)
        input.expectsMediaDataInRealTime = true
        writer.add(input)

        guard writer.startWriting() else {
            throw writer.error ?? NSError(domain: "VoiceFx", code: -2,
                userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter failed to start"])
        }
        writer.startSession(atSourceTime: .zero)
        self.assetWriter = writer
        self.assetWriterInput = input
    }

    private func setupEngineTap() throws {
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputSampleRate = format.sampleRate
        guard format.channelCount > 0, format.sampleRate > 0 else {
            throw NSError(domain: "VoiceFx", code: -3,
                userInfo: [NSLocalizedDescriptionKey: "Invalid input format"])
        }

        let bufferFrames = AVAudioFrameCount(format.sampleRate * 0.1)
        inputNode.installTap(onBus: 0, bufferSize: bufferFrames, format: format) { [weak self] buffer, _ in
            self?.processInputBuffer(buffer)
        }
    }

    // MARK: - DSP

    private func processInputBuffer(_ buffer: AVAudioPCMBuffer) {
        guard !stopping, let writerInput = self.assetWriterInput else { return }
        guard let inputData = buffer.floatChannelData else { return }
        let frameCount = Int(buffer.frameLength)
        if frameCount == 0 { return }

        var mono = [Float](repeating: 0, count: frameCount)
        let channels = Int(buffer.format.channelCount)
        if channels == 1 {
            mono.withUnsafeMutableBufferPointer { dst in
                dst.baseAddress!.update(from: inputData[0], count: frameCount)
            }
        } else {
            for i in 0..<frameCount {
                var sum: Float = 0
                for c in 0..<channels { sum += inputData[c][i] }
                mono[i] = sum / Float(channels)
            }
        }

        if meteringEnabled {
            var sumSquares: Float = 0
            for s in mono { sumSquares += s * s }
            let rms = sqrt(sumSquares / Float(frameCount))
            let db = 20.0 * log10(max(Double(rms), 1e-7))
            let normalized = max(0.0, min(1.0, (db + 60.0) / 60.0))
            DispatchQueue.main.async { [weak self] in self?.onMeter(normalized) }
        }

        // ----- The anonymising DSP. Skipped entirely for a plain memo (bypass),
        // where `stage` is simply the captured mono signal. Everything below the
        // branch — resample to the output rate, encode, duration — is shared, so
        // a plain memo and a masked one travel the exact same capture path and
        // differ only in whether these three layers ran. -----
        var stage: [Float]

        if bypassEffect {
            stage = mono
        } else {
            // ----- Layer 1: Resampling pitch shift -----
            let ratio = pitchRatio
            let availableInput = Double(frameCount)
            let firstOutputCursor = resamplerInputCursor
            stage = []
            stage.reserveCapacity(Int(availableInput / ratio) + 4)

            var cursor = firstOutputCursor
            while cursor + 1.0 < firstOutputCursor + availableInput {
                let localIndex = cursor - firstOutputCursor
                let i0 = Int(floor(localIndex))
                let i1 = min(i0 + 1, frameCount - 1)
                let frac = Float(localIndex - Double(i0))
                stage.append(mono[i0] * (1 - frac) + mono[i1] * frac)
                cursor += ratio
            }
            resamplerInputCursor = cursor - availableInput
            if resamplerInputCursor < 0 { resamplerInputCursor = 0 }

            if stage.isEmpty { return }

            // ----- Layer 2: Ring modulator with LFO-wobbled carrier -----
            // The instantaneous carrier frequency drifts around its base, defeating
            // the standard "multiply by known carrier" demodulation attack. Phase
            // is accumulated per-sample (∫f dt) — computing sin(2π·f·t) directly
            // would produce a runaway frequency error because f itself varies.
            let twoPiOverSr = 2.0 * Double.pi / inputSampleRate
            let mixWet = Float(wetMix)
            let mixDry = Float(1.0 - wetMix)
            let lfo = 2.0 * Double.pi * ringModLfoRateHz / inputSampleRate
            for i in 0..<stage.count {
                let t = ringModPhaseFrames + Double(i)
                let f = ringModBaseHz + ringModLfoDepthHz * sin(lfo * t)
                ringModCarrierPhase += twoPiOverSr * f
                let carrier = Float(sin(ringModCarrierPhase))
                let dry = stage[i]
                stage[i] = dry * mixDry + dry * carrier * mixWet
            }
            ringModPhaseFrames += Double(stage.count)

            // ----- Soft tanh limiter — protects encoder from clipping when random
            // params land near upper bounds. Smooth, no harsh distortion. -----
            for i in 0..<stage.count {
                stage[i] = tanh(stage[i] * 1.2) * 0.95
            }
        }

        if stage.isEmpty { return }

        // ----- Layer 4: Resample to outputSampleRate (44.1k) -----
        var encodedSamples = stage
        if abs(inputSampleRate - outputSampleRate) > 1.0 {
            let outRatio = inputSampleRate / outputSampleRate
            var resampled: [Float] = []
            resampled.reserveCapacity(Int(Double(stage.count) / outRatio) + 1)
            var idx = 0.0
            while idx < Double(stage.count - 1) {
                let i0 = Int(floor(idx))
                let i1 = min(i0 + 1, stage.count - 1)
                let f = Float(idx - Double(i0))
                resampled.append(stage[i0] * (1 - f) + stage[i1] * f)
                idx += outRatio
            }
            encodedSamples = resampled
        }

        if let sampleBuffer = makeSampleBuffer(for: encodedSamples) {
            if writerInput.isReadyForMoreMediaData {
                writerInput.append(sampleBuffer)
            }
            encodedFrameCount += Int64(encodedSamples.count)
        }

        let durationMs = Int(Double(encodedFrameCount) / outputSampleRate * 1000.0)
        if durationMs - lastEmittedDurationMs >= 100 {
            lastEmittedDurationMs = durationMs
            DispatchQueue.main.async { [weak self] in self?.onDuration(durationMs) }
        }
    }

    private func makeSampleBuffer(for samples: [Float]) -> CMSampleBuffer? {
        let frameCount = samples.count
        if frameCount == 0 { return nil }

        var asbd = AudioStreamBasicDescription(
            mSampleRate: outputSampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 32,
            mReserved: 0
        )

        var formatDesc: CMAudioFormatDescription?
        let status = CMAudioFormatDescriptionCreate(allocator: kCFAllocatorDefault,
            asbd: &asbd, layoutSize: 0, layout: nil, magicCookieSize: 0,
            magicCookie: nil, extensions: nil, formatDescriptionOut: &formatDesc)
        guard status == noErr, let fmt = formatDesc else { return nil }

        let pts = CMTime(value: encodedFrameCount, timescale: CMTimeScale(outputSampleRate))

        var blockBuffer: CMBlockBuffer?
        let dataBytes = frameCount * MemoryLayout<Float>.size
        let copyStatus = CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault,
            memoryBlock: nil, blockLength: dataBytes, blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil, offsetToData: 0, dataLength: dataBytes,
            flags: 0, blockBufferOut: &blockBuffer)
        guard copyStatus == kCMBlockBufferNoErr, let bb = blockBuffer else { return nil }

        _ = samples.withUnsafeBufferPointer { src -> Void in
            CMBlockBufferReplaceDataBytes(with: src.baseAddress!,
                blockBuffer: bb, offsetIntoDestination: 0, dataLength: dataBytes)
        }

        var sampleBuffer: CMSampleBuffer?
        let bbCreate = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
            allocator: kCFAllocatorDefault, dataBuffer: bb, formatDescription: fmt,
            sampleCount: CMItemCount(frameCount), presentationTimeStamp: pts,
            packetDescriptions: nil, sampleBufferOut: &sampleBuffer)
        guard bbCreate == noErr else { return nil }
        return sampleBuffer
    }

    // MARK: - CSPRNG helpers

    private static func randomDouble(in range: ClosedRange<Double>) -> Double {
        var u: UInt64 = 0
        let result = withUnsafeMutableBytes(of: &u) { bytes -> Int32 in
            SecRandomCopyBytes(kSecRandomDefault, bytes.count, bytes.baseAddress!)
        }
        // Fall back to arc4random if Security framework fails (extremely unlikely).
        let raw: UInt64 = result == errSecSuccess ? u : (UInt64(arc4random()) << 32 | UInt64(arc4random()))
        let unit = Double(raw) / Double(UInt64.max)
        return range.lowerBound + unit * (range.upperBound - range.lowerBound)
    }
}

