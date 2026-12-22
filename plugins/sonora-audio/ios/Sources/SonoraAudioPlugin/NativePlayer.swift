import AVFoundation
import Foundation

/// Dual-AVPlayer playback core.
///
/// Slot model: two players, one active. `load` replaces the active slot;
/// `preloadNext` prepares the inactive slot; `crossfadeTo` ramps volumes
/// (equal-power) between slots and swaps which is active. The EQ tap is
/// installed on every item in both slots, so the outgoing tail and the
/// incoming track are processed identically.
///
/// The queue normally lives in JS (audit §7): single-track mode emits
/// `ended` / `crossfadeDue` and JS resolves + loads/crossfades the next
/// track. The optional native queue (`setQueue`) auto-advances and
/// auto-crossfades, mainly so lock-screen next/previous works while JS
/// is suspended; it only plays sources JS already resolved.
///
/// All state mutation is serialized on the main queue. Public methods
/// take completions and may be called from any thread.
final class NativePlayer {
    var eventSink: ((String, [String: Any]) -> Void)?

    let eqStore = EqSettingsStore()
    private let nowPlaying = NowPlayingController()

    private var players: [AVPlayer] = [AVPlayer(), AVPlayer()]
    private var sources: [TrackSource?] = [nil, nil]
    private var activeSlot = 0
    private var fadeGains: [Double] = [1, 0]
    private var observations: [[NSKeyValueObservation]] = [[], []]
    private var notificationTokens: [[NSObjectProtocol]] = [[], []]

    private var wantsPlayback = false
    private var desiredRate: Double = 1
    private var volume: Double = 1
    private var endedFlag = false
    private var errorFlag = false
    private var lastBuffering = false
    private var pendingStartAt: [Double?] = [nil, nil]
    private var pendingAutoplay: [Bool] = [false, false]
    private var errorEmittedForItem: ObjectIdentifier?
    private var crossfadeDueEmittedForItem: ObjectIdentifier?
    private var interruptionWasPlaying = false
    private var lastNowPlayingRefresh = Date.distantPast

    // Configuration (Sonora defaults: crossfade off, 5 s when enabled).
    private var crossfadeEnabled = false
    private var crossfadeSeconds: Double = 5
    private var timeUpdateIntervalMs: Double = 500
    /// Bounded-range resource loader for remote streams (see
    /// BoundedRangeLoader). Default on; configure can disable it.
    private var boundedRangeStreaming = true
    private var periodicObserver: Any?
    private var periodicObserverPlayer: AVPlayer?

    // Per-slot bounded-range loaders (retained here: AVAssetResourceLoader
    // holds its delegate weakly) and loader-fallback bookkeeping.
    private var loaders: [BoundedRangeLoader?] = [nil, nil]
    private var slotBecameReady: [Bool] = [false, false]
    private var slotLoaderFallbackTried: [Bool] = [false, false]

    // Crossfade ramp state.
    private var crossfadeTimer: DispatchSourceTimer?
    private var crossfadeCompletion: (() -> Void)?
    private var crossfadeFromSlot: Int?
    private var crossfadeToSlot: Int?
    private var isCrossfading: Bool { crossfadeTimer != nil }

    // Optional native queue.
    private var queue: [TrackSource] = []
    private var queueIndex = -1

    init() {
        for player in players {
            // Start as soon as the first data is decodable instead of
            // waiting until AVPlayer is confident it won't stall. With
            // googlevideo's open-ended pacing that confidence wait was
            // most of the tap-to-audio delay; the bounded-range loader
            // refills far faster than realtime, so early start does not
            // trade into stalls. On a genuinely slow link the worst
            // case is a brief buffer pause after an instant start,
            // which beats a silent multi-second wait before any audio.
            player.automaticallyWaitsToMinimizeStalling = false
            player.allowsExternalPlayback = false
        }
        wireSystemHandlers()
    }

    private var activePlayer: AVPlayer { players[activeSlot] }
    private var inactiveSlot: Int { 1 - activeSlot }
    private var activeSource: TrackSource? { sources[activeSlot] }
    private var activeItem: AVPlayerItem? { activePlayer.currentItem }

    // MARK: - Configuration

    func configure(crossfadeEnabled: Bool?, crossfadeSeconds: Double?,
                   timeUpdateIntervalMs: Double?,
                   boundedRangeStreaming: Bool? = nil,
                   completion: @escaping () -> Void) {
        onMain {
            if let crossfadeEnabled = crossfadeEnabled {
                self.crossfadeEnabled = crossfadeEnabled
                if !crossfadeEnabled { self.cancelCrossfadeInternal() }
            }
            if let crossfadeSeconds = crossfadeSeconds {
                self.crossfadeSeconds = clamp(crossfadeSeconds, 1, 12)
            }
            if let timeUpdateIntervalMs = timeUpdateIntervalMs {
                let clamped = clamp(timeUpdateIntervalMs, 250, 5000)
                if clamped != self.timeUpdateIntervalMs {
                    self.timeUpdateIntervalMs = clamped
                    self.attachPeriodicObserver()
                }
            }
            if let boundedRangeStreaming = boundedRangeStreaming {
                self.boundedRangeStreaming = boundedRangeStreaming
            }
            completion()
        }
    }

    // MARK: - Loading / crossfade

    func load(source: TrackSource, autoplay: Bool, startAt: Double?,
              completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.queue = []
            self.queueIndex = -1
            self.loadInternal(source: source, autoplay: autoplay, startAt: startAt)
            completion(self.stateDict())
        }
    }

    private func loadInternal(source: TrackSource, autoplay: Bool, startAt: Double?) {
        cancelCrossfadeInternal()
        // Advance-to-preloaded fast path: JS preloads the next queue
        // track into the inactive slot while the current one plays, and
        // the resolver cache hands back the identical URL on advance.
        // Promote the already-buffering item instead of clearing it and
        // opening the stream cold. A failed preload (e.g. its URL 403'd
        // while waiting) is not promoted; the cold path below retries.
        if let preloaded = sources[inactiveSlot],
           preloaded.url == source.url, preloaded.id == source.id,
           let item = players[inactiveSlot].currentItem,
           item.status != .failed {
            promotePreloaded(source: source, autoplay: autoplay, startAt: startAt)
            return
        }
        clearSlot(inactiveSlot)
        fadeGains = activeSlot == 0 ? [1, 0] : [0, 1]
        endedFlag = false
        errorFlag = false
        wantsPlayback = autoplay
        setupSlot(activeSlot, source: source, autoplay: autoplay, startAt: startAt)
        attachPeriodicObserver()
        emitState()
    }

    /// Swap the preloaded inactive slot to active without rebuilding
    /// its item: buffered data, EQ tap and loader all carry over.
    private func promotePreloaded(source: TrackSource, autoplay: Bool,
                                  startAt: Double?) {
        let fromSlot = activeSlot
        let toSlot = inactiveSlot
        players[fromSlot].pause()
        clearSlot(fromSlot)
        activeSlot = toSlot
        sources[toSlot] = source // refresh metadata
        endedFlag = false
        errorFlag = false
        wantsPlayback = autoplay
        fadeGains[fromSlot] = 0
        fadeGains[toSlot] = 1
        applyVolumes()
        pendingStartAt[toSlot] = startAt
        pendingAutoplay[toSlot] = autoplay
        attachPeriodicObserver()
        if autoplay {
            nowPlaying.installSystemHandlers()
            nowPlaying.activateSession()
        }
        if let item = players[toSlot].currentItem, item.status == .readyToPlay {
            slotBecameReady[toSlot] = true
            applyPendingStart(slot: toSlot, item: item)
        }
        // Not ready yet: itemStatusChanged applies the pending start;
        // a JS play() in the meantime is honoured by AVPlayer as soon
        // as data arrives.
        refreshNowPlaying()
        emitState()
        emitTimeUpdate()
    }

    func preloadNext(source: TrackSource, completion: @escaping () -> Void) {
        onMain {
            if !self.isCrossfading {
                let slot = self.inactiveSlot
                if let existing = self.sources[slot],
                   existing.url == source.url, existing.id == source.id,
                   let item = self.players[slot].currentItem,
                   item.status != .failed {
                    // Already prepared: keep the buffered item, refresh
                    // metadata only. JS re-preloads on every queue
                    // change; rebuilding would throw the buffer away.
                    self.sources[slot] = source
                } else {
                    self.fadeGains[slot] = 0
                    self.setupSlot(slot, source: source,
                                   autoplay: false, startAt: nil)
                }
            }
            completion()
        }
    }

    func crossfadeTo(source: TrackSource, seconds: Double?, startAt: Double?,
                     completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.crossfadeInternal(source: source, seconds: seconds, startAt: startAt) {
                completion(self.stateDict())
            }
        }
    }

    private func crossfadeInternal(source: TrackSource, seconds: Double?,
                                   startAt: Double?, completion: @escaping () -> Void) {
        let requested = seconds ?? crossfadeSeconds
        let duration = crossfadeEnabled ? clamp(requested, 0, 12) : 0
        guard duration > 0.05, activeItem != nil, wantsPlayback else {
            // Disabled / zero-length / paused: hard switch, keep play state.
            let autoplay = wantsPlayback
            loadInternal(source: source, autoplay: autoplay, startAt: startAt)
            completion()
            return
        }
        cancelCrossfadeInternal()

        let fromSlot = activeSlot
        let toSlot = inactiveSlot
        let preloaded = sources[toSlot]
        let reusePreload = preloaded != nil
            && preloaded!.url == source.url
            && preloaded!.id == source.id
            && players[toSlot].currentItem != nil
        if reusePreload {
            sources[toSlot] = source // refresh metadata
            if let startAt = startAt, startAt > 0 {
                seek(player: players[toSlot], to: startAt) {}
            }
        } else {
            setupSlot(toSlot, source: source, autoplay: false, startAt: startAt)
        }

        fadeGains[fromSlot] = 1
        fadeGains[toSlot] = 0
        applyVolumes()
        nowPlaying.activateSession()
        players[toSlot].play()
        if desiredRate != 1 { players[toSlot].rate = Float(desiredRate) }

        crossfadeFromSlot = fromSlot
        crossfadeToSlot = toSlot
        crossfadeCompletion = completion
        endedFlag = false
        errorFlag = false

        // Equal-power ramp at 20 Hz. (Sonora's WebAudio crossfade used
        // linear gain ramps; equal-power avoids the mid-fade loudness dip
        // and is the one deliberate deviation, noted in the README.)
        let startTime = Date()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            let progress = min(1, Date().timeIntervalSince(startTime) / duration)
            let angle = progress * Double.pi / 2
            self.fadeGains[fromSlot] = cos(angle)
            self.fadeGains[toSlot] = sin(angle)
            self.applyVolumes()
            if progress >= 1 {
                self.finishCrossfade()
            }
        }
        crossfadeTimer = timer
        timer.resume()
        emitState()
    }

    private func finishCrossfade() {
        guard let fromSlot = crossfadeFromSlot, let toSlot = crossfadeToSlot else { return }
        crossfadeTimer?.cancel()
        crossfadeTimer = nil
        let completion = crossfadeCompletion
        crossfadeCompletion = nil
        crossfadeFromSlot = nil
        crossfadeToSlot = nil

        players[fromSlot].pause()
        clearSlot(fromSlot)
        activeSlot = toSlot
        fadeGains[fromSlot] = 0
        fadeGains[toSlot] = 1
        applyVolumes()
        attachPeriodicObserver()
        refreshNowPlaying()
        emitState()
        emitTimeUpdate()
        completion?()
    }

    func cancelCrossfade(completion: @escaping () -> Void) {
        onMain {
            self.cancelCrossfadeInternal()
            completion()
        }
    }

    /// Abort a ramp, keeping the outgoing player as active.
    private func cancelCrossfadeInternal() {
        guard isCrossfading, let fromSlot = crossfadeFromSlot,
              let toSlot = crossfadeToSlot else { return }
        crossfadeTimer?.cancel()
        crossfadeTimer = nil
        let completion = crossfadeCompletion
        crossfadeCompletion = nil
        crossfadeFromSlot = nil
        crossfadeToSlot = nil
        players[toSlot].pause()
        clearSlot(toSlot)
        fadeGains[fromSlot] = 1
        fadeGains[toSlot] = 0
        applyVolumes()
        completion?()
    }

    // MARK: - Transport

    func play(completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.playInternal()
            completion(self.stateDict())
        }
    }

    private func playInternal() {
        guard activeItem != nil else { return }
        nowPlaying.installSystemHandlers()
        nowPlaying.activateSession()
        wantsPlayback = true
        if endedFlag {
            endedFlag = false
            seek(player: activePlayer, to: 0) {}
        }
        activePlayer.play()
        if desiredRate != 1 { activePlayer.rate = Float(desiredRate) }
        refreshNowPlaying()
        emitState()
    }

    func pause(completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.pauseInternal()
            completion(self.stateDict())
        }
    }

    private func pauseInternal() {
        wantsPlayback = false
        activePlayer.pause()
        if isCrossfading { cancelCrossfadeInternal() }
        refreshNowPlaying()
        emitState()
        emitTimeUpdate()
    }

    func stop(completion: @escaping () -> Void) {
        onMain {
            self.cancelCrossfadeInternal()
            self.wantsPlayback = false
            self.queue = []
            self.queueIndex = -1
            self.clearSlot(0)
            self.clearSlot(1)
            self.detachPeriodicObserver()
            self.nowPlaying.clear()
            self.nowPlaying.deactivateSession()
            self.emitState()
            completion()
        }
    }

    func seekTo(seconds: Double, completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.seek(player: self.activePlayer, to: max(0, seconds)) {
                self.refreshNowPlaying()
                self.emitTimeUpdate()
                completion(self.stateDict())
            }
        }
    }

    private func seek(player: AVPlayer, to seconds: Double,
                      completion: @escaping () -> Void) {
        // 0.25 s tolerance: exact seeks on remote fMP4 can stall while
        // AVPlayer hunts the fragment; this is inaudible for music.
        let target = CMTime(seconds: seconds, preferredTimescale: 600)
        let tolerance = CMTime(seconds: 0.25, preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: tolerance,
                    toleranceAfter: tolerance) { _ in
            DispatchQueue.main.async { completion() }
        }
    }

    func setRate(_ rate: Double, completion: @escaping () -> Void) {
        onMain {
            self.desiredRate = clamp(rate, 0.25, 4)
            if self.wantsPlayback {
                self.activePlayer.rate = Float(self.desiredRate)
                if self.isCrossfading, let toSlot = self.crossfadeToSlot {
                    self.players[toSlot].rate = Float(self.desiredRate)
                }
            }
            self.refreshNowPlaying()
            completion()
        }
    }

    func setVolume(_ newVolume: Double, completion: @escaping () -> Void) {
        onMain {
            self.volume = clamp(newVolume, 0, 1)
            self.applyVolumes()
            completion()
        }
    }

    func getState(completion: @escaping ([String: Any]) -> Void) {
        onMain { completion(self.stateDict()) }
    }

    // MARK: - Native queue (optional)

    func setQueue(tracks: [TrackSource], startIndex: Int, autoplay: Bool,
                  completion: @escaping ([String: Any]) -> Void) {
        onMain {
            self.queue = tracks
            if tracks.isEmpty {
                self.queueIndex = -1
                completion(self.stateDict())
                return
            }
            self.queueIndex = min(max(0, startIndex), tracks.count - 1)
            self.loadInternal(source: tracks[self.queueIndex],
                              autoplay: autoplay, startAt: nil)
            completion(self.stateDict())
        }
    }

    func next(crossfadeSeconds: Double?, completion: @escaping ([String: Any]) -> Void) {
        onMain {
            _ = self.advanceQueue(by: 1, crossfadeSeconds: crossfadeSeconds)
            completion(self.stateDict())
        }
    }

    func previous(crossfadeSeconds: Double?, completion: @escaping ([String: Any]) -> Void) {
        onMain {
            if self.currentTime() > 3, self.activeItem != nil {
                // Standard behaviour: previous restarts a track that has
                // been playing a while.
                self.seek(player: self.activePlayer, to: 0) {
                    self.refreshNowPlaying()
                    self.emitTimeUpdate()
                }
            } else {
                _ = self.advanceQueue(by: -1, crossfadeSeconds: crossfadeSeconds)
            }
            completion(self.stateDict())
        }
    }

    /// Returns false when there is no native queue or no adjacent track.
    @discardableResult
    private func advanceQueue(by delta: Int, crossfadeSeconds: Double?) -> Bool {
        guard !queue.isEmpty else { return false }
        let target = queueIndex + delta
        guard target >= 0, target < queue.count else { return false }
        queueIndex = target
        let source = queue[target]
        if wantsPlayback && crossfadeEnabled {
            crossfadeInternal(source: source,
                              seconds: crossfadeSeconds ?? self.crossfadeSeconds,
                              startAt: nil) {}
        } else {
            loadInternal(source: source, autoplay: wantsPlayback, startAt: nil)
        }
        return true
    }

    // MARK: - Now Playing metadata

    func setNowPlaying(title: String?, artist: String?, album: String?,
                       artworkUrl: String?, artworkPath: String?,
                       duration: Double?, completion: @escaping () -> Void) {
        onMain {
            if var source = self.sources[self.activeSlot] {
                if let title = title { source.title = title }
                if let artist = artist { source.artist = artist }
                if let album = album { source.album = album }
                if let artworkUrl = artworkUrl { source.artworkUrl = artworkUrl }
                if let artworkPath = artworkPath { source.artworkPath = artworkPath }
                if let duration = duration { source.durationHint = duration }
                self.sources[self.activeSlot] = source
            }
            self.refreshNowPlaying()
            completion()
        }
    }

    private func refreshNowPlaying() {
        lastNowPlayingRefresh = Date()
        nowPlaying.update(source: activeSource, currentTime: currentTime(),
                          duration: duration(), rate: desiredRate,
                          playing: isPlaying())
    }

    // MARK: - Slot setup / observation

    private func setupSlot(_ slot: Int, source: TrackSource,
                           autoplay: Bool, startAt: Double?,
                           forcePlain: Bool = false) {
        clearSlotObservations(slot)
        loaders[slot]?.invalidate()
        loaders[slot] = nil
        slotBecameReady[slot] = false
        if !forcePlain { slotLoaderFallbackTried[slot] = false }
        sources[slot] = source
        pendingStartAt[slot] = startAt
        pendingAutoplay[slot] = autoplay

        // Remote streams go through the bounded-range loader so
        // AVPlayer never makes the open-ended requests googlevideo
        // paces to ~2x realtime. Local files and the fallback retry
        // open the URL directly.
        let asset: AVURLAsset
        if boundedRangeStreaming, !forcePlain, !source.isFile,
           let loader = makeLoader(for: source),
           let assetURL = loader.assetURL() {
            loaders[slot] = loader
            asset = AVURLAsset(url: assetURL)
            asset.resourceLoader.setDelegate(loader, queue: loader.delegateQueue)
        } else {
            asset = AVURLAsset(url: source.url)
        }
        let item = AVPlayerItem(asset: asset)
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = true
        // Forward-buffer target: stall insurance on flaky networks and
        // preload depth for the inactive slot (~160 KB at 128 kbit/s).
        // Start latency is governed by automaticallyWaitsToMinimizeStalling
        // (off), not by this — audio starts on first decodable data and
        // the bounded-range loader refills far faster than realtime.
        item.preferredForwardBufferDuration = 10
        let player = players[slot]
        player.replaceCurrentItem(with: item)
        player.volume = Float(volume * fadeGains[slot])
        observe(slot: slot, player: player, item: item)

        // EQ tap needs the audio track loaded. Install before autoplay
        // where possible; if track loading is slow the item may start
        // without EQ and gain it moments later (audioMix can be set
        // during playback). Failure = play without EQ, never block.
        asset.loadTracks(withMediaType: .audio) { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self = self,
                      self.players[slot].currentItem === item else { return }
                EqualizerTapFactory.install(on: item, store: self.eqStore)
            }
        }

        if autoplay {
            nowPlaying.installSystemHandlers()
            nowPlaying.activateSession()
            // Actual play() happens on readyToPlay (see itemStatusChanged)
            // so startAt is applied first; but if the item is already
            // ready (local file), status may not change again.
            if item.status == .readyToPlay {
                slotBecameReady[slot] = true
                applyPendingStart(slot: slot, item: item)
            }
        }
        if slot == activeSlot {
            refreshNowPlaying()
        }
    }

    private func applyPendingStart(slot: Int, item: AVPlayerItem) {
        let startAt = pendingStartAt[slot]
        let autoplay = pendingAutoplay[slot]
        pendingStartAt[slot] = nil
        pendingAutoplay[slot] = false
        let begin = { [weak self] in
            guard let self = self, self.players[slot].currentItem === item else { return }
            if autoplay && slot == self.activeSlot {
                self.wantsPlayback = true
                self.players[slot].play()
                if self.desiredRate != 1 {
                    self.players[slot].rate = Float(self.desiredRate)
                }
            }
            if slot == self.activeSlot {
                self.refreshNowPlaying()
                self.emitState()
                self.emitTimeUpdate()
            }
        }
        if let startAt = startAt, startAt > 0 {
            seek(player: players[slot], to: startAt, completion: begin)
        } else {
            begin()
        }
    }

    private func observe(slot: Int, player: AVPlayer, item: AVPlayerItem) {
        var slotObservations: [NSKeyValueObservation] = []
        slotObservations.append(item.observe(\.status, options: [.new]) { [weak self] item, _ in
            DispatchQueue.main.async { self?.itemStatusChanged(slot: slot, item: item) }
        })
        slotObservations.append(item.observe(\.isPlaybackBufferEmpty, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.bufferingChanged(slot: slot) }
        })
        slotObservations.append(item.observe(\.isPlaybackLikelyToKeepUp, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.bufferingChanged(slot: slot) }
        })
        slotObservations.append(player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.bufferingChanged(slot: slot) }
        })
        observations[slot] = slotObservations

        let center = NotificationCenter.default
        var tokens: [NSObjectProtocol] = []
        tokens.append(center.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification,
            object: item, queue: .main) { [weak self] _ in
            self?.itemEnded(slot: slot, item: item)
        })
        tokens.append(center.addObserver(
            forName: AVPlayerItem.failedToPlayToEndTimeNotification,
            object: item, queue: .main) { [weak self] notification in
            let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            self?.itemFailed(slot: slot, item: item, error: error)
        })
        tokens.append(center.addObserver(
            forName: AVPlayerItem.playbackStalledNotification,
            object: item, queue: .main) { [weak self] _ in
            self?.bufferingChanged(slot: slot, forceBuffering: true)
        })
        notificationTokens[slot] = tokens
    }

    private func clearSlotObservations(_ slot: Int) {
        observations[slot].forEach { $0.invalidate() }
        observations[slot] = []
        notificationTokens[slot].forEach { NotificationCenter.default.removeObserver($0) }
        notificationTokens[slot] = []
    }

    private func clearSlot(_ slot: Int) {
        clearSlotObservations(slot)
        loaders[slot]?.invalidate()
        loaders[slot] = nil
        slotBecameReady[slot] = false
        slotLoaderFallbackTried[slot] = false
        players[slot].pause()
        players[slot].replaceCurrentItem(with: nil)
        sources[slot] = nil
        pendingStartAt[slot] = nil
        pendingAutoplay[slot] = false
    }

    /// Bounded-range loader for a remote source, or nil when the URL
    /// is not http(s) (local files never use the loader).
    private func makeLoader(for source: TrackSource) -> BoundedRangeLoader? {
        guard BoundedRangeLoader.loaderURL(for: source.url) != nil else {
            return nil
        }
        return BoundedRangeLoader(upstreamURL: source.url,
                                  contentLength: source.contentLength,
                                  mimeType: source.mimeType)
    }

    // MARK: - Item events

    private func itemStatusChanged(slot: Int, item: AVPlayerItem) {
        guard players[slot].currentItem === item else { return }
        switch item.status {
        case .readyToPlay:
            slotBecameReady[slot] = true
            if pendingAutoplay[slot] || pendingStartAt[slot] != nil {
                applyPendingStart(slot: slot, item: item)
            } else if slot == activeSlot {
                refreshNowPlaying()
                emitState()
                emitTimeUpdate()
            }
        case .failed:
            itemFailed(slot: slot, item: item, error: item.error)
        default:
            if slot == activeSlot { emitState() }
        }
    }

    private func bufferingChanged(slot: Int, forceBuffering: Bool = false) {
        guard slot == activeSlot else { return }
        let buffering = forceBuffering || isBuffering()
        if buffering != lastBuffering {
            lastBuffering = buffering
            var payload: [String: Any] = ["buffering": buffering]
            if let id = activeSource?.id { payload["id"] = id }
            if buffering, let reason = activePlayer.reasonForWaitingToPlay?.rawValue {
                payload["reason"] = reason
            }
            emit("buffering", payload)
        }
        emitState()
    }

    private func itemEnded(slot: Int, item: AVPlayerItem) {
        guard players[slot].currentItem === item else { return }
        if isCrossfading {
            if slot == crossfadeFromSlot {
                finishCrossfade() // outgoing ran out mid-ramp
            }
            return
        }
        guard slot == activeSlot else { return }
        if !queue.isEmpty, advanceQueue(by: 1, crossfadeSeconds: nil) {
            return
        }
        wantsPlayback = false
        endedFlag = true
        var payload: [String: Any] = [:]
        if let id = activeSource?.id { payload["id"] = id }
        emit("ended", payload)
        refreshNowPlaying()
        emitState()
        emitTimeUpdate()
    }

    private func itemFailed(slot: Int, item: AVPlayerItem, error: Error?) {
        guard players[slot].currentItem === item else { return }
        let itemId = ObjectIdentifier(item)
        guard errorEmittedForItem != itemId else { return }
        errorEmittedForItem = itemId

        let source = sources[slot]
        let position = slot == activeSlot ? currentTime() : 0

        // Bounded-range loader safety net: if a loader-backed item
        // fails before ever becoming ready, retry the same source once
        // with the raw URL before surfacing an error. A loader bug then
        // degrades to the old open-ended behaviour instead of breaking
        // playback; a genuinely dead URL (403) fails the retry too and
        // still reaches JS as needsReresolve, one round trip later.
        if slot == activeSlot, !isCrossfading,
           loaders[slot] != nil, !slotBecameReady[slot],
           !slotLoaderFallbackTried[slot],
           let source = source, !source.isFile {
            slotLoaderFallbackTried[slot] = true
            let autoplay = pendingAutoplay[slot] || wantsPlayback
            let startAt = pendingStartAt[slot]
                ?? (position > 0.5 ? position : nil)
            wantsPlayback = autoplay
            setupSlot(slot, source: source, autoplay: autoplay,
                      startAt: startAt, forcePlain: true)
            emitState()
            return
        }

        if isCrossfading && slot == crossfadeToSlot {
            // Incoming failed (classic expired-URL 403): keep the
            // outgoing track playing and let JS re-resolve + retry.
            cancelCrossfadeInternal()
        } else if slot == activeSlot {
            errorFlag = true
            wantsPlayback = false
        } else {
            return // preloaded item failed quietly; JS retries on demand
        }

        let nsError = error as NSError?
        var payload: [String: Any] = [
            "message": error?.localizedDescription ?? "Playback failed",
            "needsReresolve": false,
            "currentTime": position,
        ]
        if let id = source?.id { payload["id"] = id }
        if let nsError = nsError {
            payload["domain"] = nsError.domain
            payload["code"] = nsError.code
        }
        // The item error log carries the real HTTP status for network
        // failures — this is how a googlevideo 403/410 is detected.
        // Loader-backed items report the upstream status directly.
        if let status = loaders[slot]?.httpErrorStatus
            ?? httpStatus(from: item, error: nsError) {
            payload["httpStatus"] = status
            payload["needsReresolve"] = status == 403 || status == 410
            emit("error", payload)
            emitState()
            return
        }
        // No status in the log: probe with a 1-byte range request before
        // reporting, so JS still gets needsReresolve for expired URLs.
        // The probe is a fresh request; a 403 here can also mean the IP
        // changed since resolve, which is exactly the re-resolve case.
        guard let source = source, !source.isFile else {
            emit("error", payload)
            emitState()
            return
        }
        var request = URLRequest(url: source.url)
        request.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        request.timeoutInterval = 10
        URLSession.shared.dataTask(with: request) { [weak self] _, response, _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                var finalPayload = payload
                if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                    finalPayload["httpStatus"] = http.statusCode
                    finalPayload["needsReresolve"] =
                        http.statusCode == 403 || http.statusCode == 410
                }
                self.emit("error", finalPayload)
                self.emitState()
            }
        }.resume()
    }

    private func httpStatus(from item: AVPlayerItem, error: NSError?) -> Int? {
        if let event = item.errorLog()?.events.last, event.errorStatusCode > 0 {
            return event.errorStatusCode
        }
        // Walk the underlying-error chain for an HTTP-flavoured code.
        var current = error
        while let candidate = current {
            if candidate.domain == NSURLErrorDomain,
               candidate.code == NSURLErrorUserAuthenticationRequired {
                return 401
            }
            current = candidate.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return nil
    }

    // MARK: - Periodic updates

    private func attachPeriodicObserver() {
        detachPeriodicObserver()
        let interval = CMTime(seconds: timeUpdateIntervalMs / 1000,
                              preferredTimescale: 600)
        periodicObserverPlayer = activePlayer
        periodicObserver = activePlayer.addPeriodicTimeObserver(
            forInterval: interval, queue: .main) { [weak self] _ in
            self?.periodicTick()
        }
    }

    private func detachPeriodicObserver() {
        if let observer = periodicObserver, let player = periodicObserverPlayer {
            player.removeTimeObserver(observer)
        }
        periodicObserver = nil
        periodicObserverPlayer = nil
    }

    private func periodicTick() {
        guard activeItem != nil else { return }
        emitTimeUpdate()
        if Date().timeIntervalSince(lastNowPlayingRefresh) >= 5 {
            refreshNowPlaying()
        }
        // Crossfade window handling.
        let total = duration()
        guard total > 0, wantsPlayback, !isCrossfading, crossfadeEnabled else { return }
        let remaining = total - currentTime()
        guard remaining > 0, remaining <= crossfadeSeconds + 0.25 else { return }
        if !queue.isEmpty {
            if remaining <= crossfadeSeconds {
                _ = advanceQueue(by: 1, crossfadeSeconds: crossfadeSeconds)
            }
        } else if let item = activeItem,
                  crossfadeDueEmittedForItem != ObjectIdentifier(item) {
            crossfadeDueEmittedForItem = ObjectIdentifier(item)
            var payload: [String: Any] = ["remaining": remaining]
            if let id = activeSource?.id { payload["id"] = id }
            emit("crossfadeDue", payload)
        }
    }

    // MARK: - System handlers (remote / interruption / route)

    private func wireSystemHandlers() {
        nowPlaying.onPlay = { [weak self] in
            guard let self = self else { return false }
            self.playInternal()
            self.emitRemoteCommand("play", handled: true)
            return true
        }
        nowPlaying.onPause = { [weak self] in
            guard let self = self else { return false }
            self.pauseInternal()
            self.emitRemoteCommand("pause", handled: true)
            return true
        }
        nowPlaying.onTogglePlayPause = { [weak self] in
            guard let self = self else { return false }
            if self.isPlaying() { self.pauseInternal() } else { self.playInternal() }
            self.emitRemoteCommand("togglePlayPause", handled: true)
            return true
        }
        nowPlaying.onNext = { [weak self] in
            guard let self = self else { return false }
            let handled = self.advanceQueue(by: 1, crossfadeSeconds: nil)
            self.emitRemoteCommand("next", handled: handled)
            return handled
        }
        nowPlaying.onPrevious = { [weak self] in
            guard let self = self else { return false }
            var handled = false
            if self.currentTime() > 3, self.activeItem != nil {
                self.seek(player: self.activePlayer, to: 0) {
                    self.refreshNowPlaying()
                    self.emitTimeUpdate()
                }
                handled = true
            } else {
                handled = self.advanceQueue(by: -1, crossfadeSeconds: nil)
            }
            self.emitRemoteCommand("previous", handled: handled)
            return handled
        }
        nowPlaying.onSeek = { [weak self] position in
            guard let self = self else { return false }
            self.seek(player: self.activePlayer, to: max(0, position)) {
                self.refreshNowPlaying()
                self.emitTimeUpdate()
            }
            self.emitRemoteCommand("seek", handled: true, position: position)
            return true
        }
        nowPlaying.onSkip = { [weak self] interval in
            guard let self = self else { return false }
            let target = max(0, self.currentTime() + interval)
            self.seek(player: self.activePlayer, to: target) {
                self.refreshNowPlaying()
                self.emitTimeUpdate()
            }
            self.emitRemoteCommand(interval >= 0 ? "skipForward" : "skipBackward",
                                   handled: true, position: abs(interval))
            return true
        }
        nowPlaying.onInterruption = { [weak self] phase, shouldResume in
            guard let self = self else { return }
            if phase == "began" {
                self.interruptionWasPlaying = self.wantsPlayback && self.isPlaying()
                if self.interruptionWasPlaying {
                    self.activePlayer.pause()
                    if self.isCrossfading { self.cancelCrossfadeInternal() }
                }
                self.emit("interruption", [
                    "phase": "began",
                    "shouldResume": false,
                    "wasPlaying": self.interruptionWasPlaying,
                ])
                self.refreshNowPlaying()
                self.emitState()
            } else {
                let resume = shouldResume && self.interruptionWasPlaying
                if resume {
                    self.nowPlaying.activateSession()
                    self.activePlayer.play()
                    if self.desiredRate != 1 {
                        self.activePlayer.rate = Float(self.desiredRate)
                    }
                }
                self.emit("interruption", [
                    "phase": "ended",
                    "shouldResume": shouldResume,
                    "wasPlaying": self.interruptionWasPlaying,
                ])
                self.interruptionWasPlaying = false
                self.refreshNowPlaying()
                self.emitState()
            }
        }
        nowPlaying.onRouteChange = { [weak self] reason, shouldPause in
            guard let self = self else { return }
            var paused = false
            if shouldPause && self.isPlaying() {
                self.pauseInternal()
                paused = true
            }
            self.emit("routeChange", [
                "reason": Int(reason.rawValue),
                "reasonName": self.routeReasonName(reason),
                "paused": paused,
            ])
        }
    }

    private func routeReasonName(_ reason: AVAudioSession.RouteChangeReason) -> String {
        switch reason {
        case .unknown: return "unknown"
        case .newDeviceAvailable: return "newDeviceAvailable"
        case .oldDeviceUnavailable: return "oldDeviceUnavailable"
        case .categoryChange: return "categoryChange"
        case .override: return "override"
        case .wakeFromSleep: return "wakeFromSleep"
        case .noSuitableRouteForCategory: return "noSuitableRouteForCategory"
        case .routeConfigurationChange: return "routeConfigurationChange"
        @unknown default: return "unknown"
        }
    }

    private func emitRemoteCommand(_ command: String, handled: Bool,
                                   position: Double? = nil) {
        var payload: [String: Any] = ["command": command, "handled": handled]
        if let position = position { payload["position"] = position }
        emit("remoteCommand", payload)
    }

    // MARK: - State helpers

    private func isPlaying() -> Bool {
        activePlayer.timeControlStatus == .playing
    }

    private func isBuffering() -> Bool {
        guard wantsPlayback, activeItem != nil else { return false }
        if activePlayer.timeControlStatus == .waitingToPlayAtSpecifiedRate {
            return true
        }
        return activeItem?.isPlaybackBufferEmpty == true
            && activeItem?.isPlaybackLikelyToKeepUp == false
    }

    private func currentTime() -> Double {
        let seconds = activePlayer.currentTime().seconds
        return seconds.isFinite ? max(0, seconds) : 0
    }

    private func duration() -> Double {
        if let item = activeItem {
            let seconds = item.duration.seconds
            if seconds.isFinite, seconds > 0 { return seconds }
        }
        return activeSource?.durationHint ?? 0
    }

    private func bufferedEnd() -> Double {
        guard let item = activeItem else { return 0 }
        let now = currentTime()
        var best = 0.0
        for value in item.loadedTimeRanges {
            let range = value.timeRangeValue
            let start = range.start.seconds
            let end = start + range.duration.seconds
            guard start.isFinite, end.isFinite else { continue }
            if start <= now + 1, end > best { best = end }
        }
        return best
    }

    private func stateName() -> String {
        guard activeItem != nil else { return "idle" }
        if errorFlag { return "error" }
        if endedFlag { return "ended" }
        if activeItem?.status == .unknown { return "loading" }
        if isBuffering() { return "buffering" }
        if isPlaying() { return "playing" }
        return "paused"
    }

    private func stateDict() -> [String: Any] {
        var dict: [String: Any] = [
            "state": stateName(),
            "currentTime": currentTime(),
            "duration": duration(),
            "buffered": bufferedEnd(),
            "playing": isPlaying(),
            "buffering": isBuffering(),
            "rate": desiredRate,
            "volume": volume,
            "queueIndex": queueIndex,
            "queueLength": queue.count,
        ]
        if let id = activeSource?.id { dict["id"] = id }
        return dict
    }

    private func applyVolumes() {
        for slot in 0..<players.count {
            players[slot].volume = Float(volume * fadeGains[slot])
        }
    }

    private func emitState() {
        emit("stateChange", stateDict())
    }

    private func emitTimeUpdate() {
        guard activeItem != nil else { return }
        var payload: [String: Any] = [
            "currentTime": currentTime(),
            "duration": duration(),
            "buffered": bufferedEnd(),
            "playing": isPlaying(),
        ]
        if let id = activeSource?.id { payload["id"] = id }
        emit("timeUpdate", payload)
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        eventSink?(name, payload)
    }

    private func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }
}
