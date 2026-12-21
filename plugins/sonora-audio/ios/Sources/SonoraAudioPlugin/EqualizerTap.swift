import AVFoundation
import Foundation
import MediaToolbox

/// 7-band EQ identical in shape to Sonora's WebAudio equalizer
/// (`src/lib/audio/equalizer.ts`): 60 Hz lowshelf, 150/400/1k/2.5k/6k
/// peaking Q 1.1, 12 kHz highshelf, gains ±12 dB, preamp −12…0 dB applied
/// as `preamp − max(0, maxGain)` of trim. WebAudio shelves use a fixed
/// slope S = 1, i.e. alpha = sin(w0)/sqrt(2); the same is used here so a
/// preset sounds the same as it did in the PWA.
///
/// Implementation: one MTAudioProcessingTap per AVPlayerItem, installed via
/// AVMutableAudioMixInputParameters.audioTapProcessor. The tap is installed
/// whether or not EQ is enabled (disabled = pass-through in the process
/// callback) so toggling EQ never requires reloading the item.
///
/// Threading: the process callback runs on a realtime audio thread. It only
/// reads an immutable settings snapshot (swapped under a lock by setEq,
/// picked up at the next buffer) and preallocated per-channel state.
/// No allocation, no logging, no locks held across sample processing
/// (the snapshot copy itself is a short locked read once per buffer).

struct EqSettings {
    var enabled: Bool = false
    var gains: [Double] = Array(repeating: 0, count: EqualizerBands.count)
    var preamp: Double = 0

    /// Linear level trim, mirroring equalizer.ts `applyGains`.
    var levelGain: Double {
        guard enabled else { return 1 }
        let trimDb = preamp - max(0, gains.max() ?? 0)
        return pow(10, trimDb / 20)
    }

    func normalized() -> EqSettings {
        var copy = self
        copy.gains = (0..<EqualizerBands.count).map { index in
            index < gains.count ? clamp(gains[index], -12, 12) : 0
        }
        copy.preamp = clamp(preamp, -12, 0)
        return copy
    }
}

enum EqualizerBands {
    enum Kind { case lowShelf, peaking, highShelf }
    struct Band { let frequency: Double; let kind: Kind; let q: Double }

    // Sonora equalizerBands, verbatim. Peaking Q 1.1 is set explicitly in
    // equalizer.ts; shelves keep the WebAudio fixed slope (see header).
    static let all: [Band] = [
        Band(frequency: 60, kind: .lowShelf, q: 0.7071067811865476),
        Band(frequency: 150, kind: .peaking, q: 1.1),
        Band(frequency: 400, kind: .peaking, q: 1.1),
        Band(frequency: 1000, kind: .peaking, q: 1.1),
        Band(frequency: 2500, kind: .peaking, q: 1.1),
        Band(frequency: 6000, kind: .peaking, q: 1.1),
        Band(frequency: 12000, kind: .highShelf, q: 0.7071067811865476),
    ]
    static var count: Int { all.count }
}

struct BiquadCoefficients {
    var b0: Double = 1, b1: Double = 0, b2: Double = 0
    var a1: Double = 0, a2: Double = 0

    /// RBJ Audio EQ Cookbook coefficients, normalized so a0 = 1.
    static func make(band: EqualizerBands.Band, gainDb: Double, sampleRate: Double) -> BiquadCoefficients {
        guard sampleRate > 0, gainDb != 0 else { return BiquadCoefficients() }
        let frequency = min(band.frequency, sampleRate * 0.45)
        let w0 = 2 * Double.pi * frequency / sampleRate
        let cosW = cos(w0)
        let alpha = sin(w0) / (2 * band.q)
        let a = pow(10, gainDb / 40)
        let sqrtA = sqrt(a)
        var b0 = 1.0, b1 = 0.0, b2 = 0.0, a0 = 1.0, a1 = 0.0, a2 = 0.0
        switch band.kind {
        case .peaking:
            b0 = 1 + alpha * a
            b1 = -2 * cosW
            b2 = 1 - alpha * a
            a0 = 1 + alpha / a
            a1 = -2 * cosW
            a2 = 1 - alpha / a
        case .lowShelf:
            let twoSqrtAAlpha = 2 * sqrtA * alpha
            b0 = a * ((a + 1) - (a - 1) * cosW + twoSqrtAAlpha)
            b1 = 2 * a * ((a - 1) - (a + 1) * cosW)
            b2 = a * ((a + 1) - (a - 1) * cosW - twoSqrtAAlpha)
            a0 = (a + 1) + (a - 1) * cosW + twoSqrtAAlpha
            a1 = -2 * ((a - 1) + (a + 1) * cosW)
            a2 = (a + 1) + (a - 1) * cosW - twoSqrtAAlpha
        case .highShelf:
            let twoSqrtAAlpha = 2 * sqrtA * alpha
            b0 = a * ((a + 1) + (a - 1) * cosW + twoSqrtAAlpha)
            b1 = -2 * a * ((a - 1) + (a + 1) * cosW)
            b2 = a * ((a + 1) + (a - 1) * cosW - twoSqrtAAlpha)
            a0 = (a + 1) - (a - 1) * cosW + twoSqrtAAlpha
            a1 = 2 * ((a - 1) - (a + 1) * cosW)
            a2 = (a + 1) - (a - 1) * cosW - twoSqrtAAlpha
        }
        return BiquadCoefficients(b0: b0 / a0, b1: b1 / a0, b2: b2 / a0,
                                  a1: a1 / a0, a2: a2 / a0)
    }
}

/// Shared, lock-protected settings read by every item's tap (both players,
/// so crossfade tails are EQ'd identically).
final class EqSettingsStore {
    private let lock = NSLock()
    private var settings = EqSettings()
    private var generation = 0

    func update(_ newSettings: EqSettings) {
        lock.lock()
        settings = newSettings.normalized()
        generation += 1
        lock.unlock()
    }

    func current() -> EqSettings {
        lock.lock()
        defer { lock.unlock() }
        return settings
    }

    func snapshot() -> (settings: EqSettings, generation: Int) {
        lock.lock()
        defer { lock.unlock() }
        return (settings, generation)
    }
}

/// Per-item DSP state. Retained by the tap via clientInfo; released in the
/// tap finalize callback.
final class EqualizerProcessor {
    private let store: EqSettingsStore
    private var sampleRate: Double = 0
    private var channelCount: Int = 0
    private var isFloatFormat = false
    private var isNonInterleaved = false
    private var coefficients: [BiquadCoefficients] = []
    private var appliedGeneration = -1
    private var wasEnabled = false
    private var levelGain: Double = 1
    // Direct-form-I state, [channel][band] flattened.
    private var x1: [Double] = [], x2: [Double] = []
    private var y1: [Double] = [], y2: [Double] = []

    init(store: EqSettingsStore) {
        self.store = store
    }

    func prepare(format: AudioStreamBasicDescription) {
        sampleRate = format.mSampleRate
        channelCount = Int(format.mChannelsPerFrame)
        isFloatFormat = format.mFormatID == kAudioFormatLinearPCM
            && (format.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        isNonInterleaved = (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let stateCount = max(1, channelCount) * EqualizerBands.count
        x1 = Array(repeating: 0, count: stateCount)
        x2 = Array(repeating: 0, count: stateCount)
        y1 = Array(repeating: 0, count: stateCount)
        y2 = Array(repeating: 0, count: stateCount)
        appliedGeneration = -1 // force coefficient rebuild at this rate
        wasEnabled = false
    }

    func unprepare() {
        sampleRate = 0
        channelCount = 0
    }

    /// Process in place. Unsupported formats (non-float PCM) pass through
    /// untouched rather than risking corruption; AVPlayer's tap format is
    /// Float32 in practice, but this must be verified on device.
    func process(bufferList: UnsafeMutablePointer<AudioBufferList>, frames: Int) {
        let (settings, generation) = store.snapshot()
        guard settings.enabled, isFloatFormat, sampleRate > 0, frames > 0 else {
            wasEnabled = settings.enabled && isFloatFormat
            return
        }
        if generation != appliedGeneration {
            coefficients = EqualizerBands.all.enumerated().map { index, band in
                BiquadCoefficients.make(band: band, gainDb: settings.gains[index],
                                        sampleRate: sampleRate)
            }
            levelGain = settings.levelGain
            appliedGeneration = generation
            if !wasEnabled {
                // State froze while bypassed; restart clean to avoid a
                // transient from stale history.
                for index in x1.indices { x1[index] = 0; x2[index] = 0; y1[index] = 0; y2[index] = 0 }
            }
        }
        wasEnabled = true
        guard coefficients.count == EqualizerBands.count else { return }

        let buffers = UnsafeMutableAudioBufferListPointer(bufferList)
        // Resolve (base pointer, stride, channels) for both layouts.
        var channelPointers: [UnsafeMutablePointer<Float>] = []
        var stride = 1
        if isNonInterleaved {
            for buffer in buffers {
                guard let data = buffer.mData else { return }
                // One buffer per channel in non-interleaved layout.
                for _ in 0..<max(1, Int(buffer.mNumberChannels)) {
                    channelPointers.append(data.assumingMemoryBound(to: Float.self))
                }
            }
        } else {
            guard let first = buffers.first, let data = first.mData else { return }
            stride = max(1, channelCount)
            let base = data.assumingMemoryBound(to: Float.self)
            for channel in 0..<stride {
                channelPointers.append(base + channel)
            }
        }
        let channels = min(channelPointers.count, channelCount > 0 ? channelCount : channelPointers.count)
        guard channels > 0, channels <= 8 else { return }

        let gain = Float(levelGain)
        for channel in 0..<channels {
            let pointer = channelPointers[channel]
            let stateBase = channel * EqualizerBands.count
            for frame in 0..<frames {
                var sample = Double(pointer[frame * stride])
                for band in 0..<EqualizerBands.count {
                    let c = coefficients[band]
                    let s = stateBase + band
                    let out = c.b0 * sample + c.b1 * x1[s] + c.b2 * x2[s]
                        - c.a1 * y1[s] - c.a2 * y2[s]
                    x2[s] = x1[s]; x1[s] = sample
                    y2[s] = y1[s]; y1[s] = out
                    sample = out
                }
                pointer[frame * stride] = Float(sample) * gain
            }
        }
    }
}

enum EqualizerTapFactory {
    /// Create a tap bound to a fresh processor reading `store`.
    /// Returns nil if MediaToolbox refuses; caller then plays without EQ.
    static func makeTap(store: EqSettingsStore) -> MTAudioProcessingTap? {
        let processor = EqualizerProcessor(store: store)
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: Unmanaged.passRetained(processor).toOpaque(),
            `init`: { _, clientInfo, tapStorageOut in
                // Storage is the retained processor; finalize balances it.
                tapStorageOut.pointee = clientInfo
            },
            finalize: { tap in
                if let storage = MTAudioProcessingTapGetStorage(tap) {
                    Unmanaged<EqualizerProcessor>.fromOpaque(storage).release()
                }
            },
            prepare: { tap, _, processingFormat in
                guard let storage = MTAudioProcessingTapGetStorage(tap) else { return }
                let processor = Unmanaged<EqualizerProcessor>.fromOpaque(storage).takeUnretainedValue()
                processor.prepare(format: processingFormat.pointee)
            },
            unprepare: { tap in
                guard let storage = MTAudioProcessingTapGetStorage(tap) else { return }
                Unmanaged<EqualizerProcessor>.fromOpaque(storage).takeUnretainedValue().unprepare()
            },
            process: { tap, numberFrames, _, bufferListInOut, numberFramesOut, flagsOut in
                let status = MTAudioProcessingTapGetSourceAudio(
                    tap, numberFrames, bufferListInOut, flagsOut, nil, numberFramesOut)
                guard status == noErr,
                      let storage = MTAudioProcessingTapGetStorage(tap) else { return }
                let processor = Unmanaged<EqualizerProcessor>.fromOpaque(storage).takeUnretainedValue()
                processor.process(bufferList: bufferListInOut, frames: Int(numberFramesOut.pointee))
            })
        var tap: MTAudioProcessingTap?
        let status = MTAudioProcessingTapCreate(
            kCFAllocatorDefault, &callbacks,
            kMTAudioProcessingTapCreationFlag_PreEffects, &tap)
        guard status == noErr, let tap = tap else {
            // Balance the passRetained above; the tap never took ownership.
            Unmanaged.passUnretained(processor).release()
            return nil
        }
        // Create rule +1; ARC balances it once audioTapProcessor retains.
        return tap
    }

    /// Install the EQ tap on an item. The asset's audio track must be
    /// loaded first (AVURLAsset.loadTracks), which the player does before
    /// calling this. Returns false when there is no audio track or the tap
    /// could not be created — playback continues without EQ.
    @discardableResult
    static func install(on item: AVPlayerItem, store: EqSettingsStore) -> Bool {
        guard let track = item.asset.tracks(withMediaType: .audio).first,
              let tap = makeTap(store: store) else {
            return false
        }
        let parameters = AVMutableAudioMixInputParameters(track: track)
        parameters.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [parameters]
        item.audioMix = mix
        return true
    }
}
