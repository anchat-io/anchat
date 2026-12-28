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
 *
 * A take ends ONCE, by whoever ends it first: the person's stop, or the system. An
 * interruption (an incoming call, Siri, an alarm), a configuration change that stopped
 * the engine (a headset or Bluetooth route mid-take) or a media-services reset stops
 * the engine under us, and the tap goes quiet with nothing said. The recorder ends the
 * take there: capture stops, the file is finished, the outcome is kept, and `onEnded`
 * tells the module. A stop after that returns the kept outcome. Nothing on this path
 * touches the audio session (no setActive, no setCategory): a call may own it now.
 */
final class AudioEngineRecorder {
    struct Outcome {
        let fileURL: URL
        let durationMs: Int
        /// The system ended the take (`onEnded`), not the person's stop.
        let endedBySystem: Bool
    }

    /// recording -> finishing -> finished. A stop or the system's end moves it once.
    private enum Phase {
        case idle
        case recording
        case finishing
        case finished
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
    /// The system ended the take; the reason: "interruption", "route_change", "media_reset".
    private let onEnded: (String) -> Void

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

    // ----- How the take ends (guarded by `lock`) -----
    private let lock = NSLock()
    private var phase: Phase = .idle
    private var systemEnded = false
    private var cancelled = false
    private var kept: Result<Outcome, Error>?
    private var waiting: [(Result<Outcome, Error>) -> Void] = []
    private var observers: [NSObjectProtocol] = []

    /// A take is running, or finishing its file.
    var isActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return phase == .recording || phase == .finishing
    }

    init(
        meteringEnabled: Bool,
        bypassEffect: Bool = false,
        onMeter: @escaping (Double) -> Void,
        onDuration: @escaping (Int) -> Void,
        onEnded: @escaping (String) -> Void
    ) throws {
        self.meteringEnabled = meteringEnabled
        self.bypassEffect = bypassEffect
        self.onMeter = onMeter
        self.onDuration = onDuration
        self.onEnded = onEnded

        let semitones = Self.randomDouble(in: -4.0 ... -2.0)
        self.pitchRatio = pow(2.0, semitones / 12.0)
        self.ringModBaseHz = Self.randomDouble(in: 60.0 ... 110.0)
        self.ringModLfoRateHz = Self.randomDouble(in: 1.0 ... 5.0)
        self.ringModLfoDepthHz = Self.randomDouble(in: 2.0 ... 7.0)
        self.wetMix = Self.randomDouble(in: 0.35 ... 0.50)
    }

    deinit {
        removeObservers()
    }

    func start() throws {
        try configureSession()
        try setupAssetWriter()
        try setupEngineTap()
        try engine.start()
        lock.lock()
        phase = .recording
        lock.unlock()
        observeSystemEnds()
    }

    /// Ends the take, or joins the end already under way: every caller gets the one outcome.
    func stop(_ completion: @escaping (Result<Outcome, Error>) -> Void) {
        lock.lock()
        switch phase {
        case .idle:
            lock.unlock()
            completion(.failure(NSError(domain: "VoiceFx", code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Recorder is not active"])))
            return
        case .finished:
            let result = kept ?? .failure(Self.cancelledError)
            lock.unlock()
            DispatchQueue.main.async { completion(result) }
            return
        case .finishing:
            waiting.append(completion)
            lock.unlock()
            return
        case .recording:
            phase = .finishing
            waiting.append(completion)
            lock.unlock()
        }
        endCapture()
        finishFile()
    }

    func cancel() throws {
        lock.lock()
        let was = phase
        phase = .finished
        cancelled = true
        kept = .failure(Self.cancelledError)
        let callers = waiting
        waiting = []
        lock.unlock()
        removeObservers()
        if was == .recording {
            endCapture()
            assetWriterInput?.markAsFinished()
            assetWriter?.cancelWriting()
        }
        // A file still finishing is removed when it settles (`settle`).
        if was != .finishing {
            try? FileManager.default.removeItem(at: fileURL)
        }
        let result: Result<Outcome, Error> = .failure(Self.cancelledError)
        if !callers.isEmpty {
            DispatchQueue.main.async { callers.forEach { $0(result) } }
        }
    }

    // MARK: - The end of a take

    private static let cancelledError = NSError(domain: "VoiceFx", code: -4,
        userInfo: [NSLocalizedDescriptionKey: "Recording was cancelled"])

    /// The system stopped the engine: the take ends here, once, and the module is told.
    private func endBySystem(_ reason: String) {
        lock.lock()
        guard phase == .recording else {
            lock.unlock()
            return
        }
        phase = .finishing
        systemEnded = true
        lock.unlock()
        endCapture()
        finishFile()
        DispatchQueue.main.async { [weak self] in self?.onEnded(reason) }
    }

    /// No more buffers: the tap removed and the engine stopped. The session is left as it is.
    private func endCapture() {
        stopping = true
        removeObservers()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    private func finishFile() {
        // Held strongly until the file is settled: a cancel landing while it finishes, or the
        // module letting the recorder go, must not leave the writer open or its file behind.
        processingQueue.async { [self] in
            self.lock.lock()
            let bySystem = self.systemEnded
            self.lock.unlock()
            // Ended by the system before any sound was captured: nothing to keep, no file.
            if bySystem && self.encodedFrameCount == 0 {
                self.assetWriter?.cancelWriting()
                try? FileManager.default.removeItem(at: self.fileURL)
                self.settle(.success(Outcome(fileURL: self.fileURL, durationMs: 0, endedBySystem: true)))
                return
            }
            guard let writer = self.assetWriter else {
                self.settle(.failure(NSError(domain: "VoiceFx", code: -5,
                    userInfo: [NSLocalizedDescriptionKey: "Recorder has no file"])))
                return
            }
            self.assetWriterInput?.markAsFinished()
            writer.finishWriting {
                if let err = writer.error {
                    // A partial file is not a memo: it is not left in the caches.
                    try? FileManager.default.removeItem(at: self.fileURL)
                    self.settle(.failure(err))
                    return
                }
                let durationMs = Int(Double(self.encodedFrameCount) / self.outputSampleRate * 1000.0)
                self.settle(.success(Outcome(fileURL: self.fileURL, durationMs: durationMs,
                    endedBySystem: bySystem)))
            }
        }
    }

    /// The take's one outcome, kept for a stop that comes later, and handed to every stop waiting.
    private func settle(_ outcome: Result<Outcome, Error>) {
        lock.lock()
        let wasCancelled = cancelled
        let result: Result<Outcome, Error> = wasCancelled ? .failure(Self.cancelledError) : outcome
        phase = .finished
        kept = result
        let callers = waiting
        waiting = []
        lock.unlock()
        if wasCancelled {
            try? FileManager.default.removeItem(at: fileURL)
        }
        DispatchQueue.main.async { callers.forEach { $0(result) } }
    }

    /// The three ways the system stops the engine under a take.
    private func observeSystemEnds() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        var added: [NSObjectProtocol] = []
        added.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
            object: session, queue: .main) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            // `.ended` is not watched: the take is over by then.
            self?.endBySystem("interruption")
        })
        added.append(center.addObserver(forName: .AVAudioEngineConfigurationChange,
            object: engine, queue: .main) { [weak self] _ in
            // A route the engine could not keep (a headset, Bluetooth): it stopped itself.
            guard let self = self, !self.engine.isRunning else { return }
            self.endBySystem("route_change")
        })
        added.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification,
            object: session, queue: .main) { [weak self] _ in
            self?.endBySystem("media_reset")
        })
        lock.lock()
        observers = added
        lock.unlock()
    }

    private func removeObservers() {
        lock.lock()
        let held = observers
        observers = []
        lock.unlock()
        held.forEach { NotificationCenter.default.removeObserver($0) }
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

