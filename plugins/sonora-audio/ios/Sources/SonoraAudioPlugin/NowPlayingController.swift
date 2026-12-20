import AVFoundation
import Foundation
import MediaPlayer
import UIKit

/// Audio session, Now Playing info, remote commands, interruptions and
/// route changes. All policy (what play/pause/next actually do, event
/// emission to JS) lives in NativePlayer via these closures; this class
/// only translates system callbacks. Closures returning Bool report
/// whether the action was handled natively (echoed to JS as `handled`).
final class NowPlayingController {
    var onPlay: (() -> Bool)?
    var onPause: (() -> Bool)?
    var onTogglePlayPause: (() -> Bool)?
    var onNext: (() -> Bool)?
    var onPrevious: (() -> Bool)?
    var onSeek: ((Double) -> Bool)?
    var onSkip: ((Double) -> Bool)?
    /// phase: "began" / "ended"
    var onInterruption: ((String, Bool) -> Void)?
    /// (reason, shouldPause) — shouldPause for oldDeviceUnavailable.
    var onRouteChange: ((AVAudioSession.RouteChangeReason, Bool) -> Void)?

    private var artworkCacheKey: String?
    private var artworkImage: UIImage?
    private var artworkTask: URLSessionDataTask?
    private var observers: [NSObjectProtocol] = []
    private var remoteCommandsInstalled = false

    // MARK: - Audio session

    /// .playback category + active session: required for background audio
    /// (with UIBackgroundModes=audio in the app Info.plist) and for the
    /// lock-screen controls to bind to this app.
    func activateSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true, options: [])
        } catch {
            // Playback may still work in foreground; the player surfaces
            // item errors separately. Nothing useful to throw to JS here.
            NSLog("SonoraAudio: audio session activation failed: \(error)")
        }
    }

    func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(
            false, options: [.notifyOthersOnDeactivation])
    }

    // MARK: - Remote commands + notifications

    func installSystemHandlers() {
        guard !remoteCommandsInstalled else { return }
        remoteCommandsInstalled = true
        DispatchQueue.main.async {
            UIApplication.shared.beginReceivingRemoteControlEvents()
        }

        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true
        center.skipForwardCommand.isEnabled = true
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.isEnabled = true
        center.skipBackwardCommand.preferredIntervals = [15]
        center.seekForwardCommand.isEnabled = false
        center.seekBackwardCommand.isEnabled = false

        center.playCommand.addTarget { [weak self] _ in
            _ = self?.onPlay?()
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            _ = self?.onPause?()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            _ = self?.onTogglePlayPause?()
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            _ = self?.onNext?()
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            _ = self?.onPrevious?()
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            _ = self?.onSeek?(event.positionTime)
            return .success
        }
        center.skipForwardCommand.addTarget { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? 15
            _ = self?.onSkip?(interval)
            return .success
        }
        center.skipBackwardCommand.addTarget { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? 15
            _ = self?.onSkip?(-interval)
            return .success
        }

        let notificationCenter = NotificationCenter.default
        observers.append(notificationCenter.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] notification in
            guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
            switch type {
            case .began:
                self?.onInterruption?("began", false)
            case .ended:
                let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
                self?.onInterruption?("ended", options.contains(.shouldResume))
            @unknown default:
                break
            }
        })
        observers.append(notificationCenter.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] notification in
            guard let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else { return }
            // Headphones unplugged / Bluetooth gone: pause, per platform
            // convention. Other reasons (new device etc.) just report.
            self?.onRouteChange?(reason, reason == .oldDeviceUnavailable)
        })
    }

    // MARK: - Now Playing info

    func update(source: TrackSource?, currentTime: Double, duration: Double,
                rate: Double, playing: Bool) {
        guard let source = source else {
            clear()
            return
        }
        var info: [String: Any] = [:]
        if let title = source.title { info[MPMediaItemPropertyTitle] = title }
        if let artist = source.artist { info[MPMediaItemPropertyArtist] = artist }
        if let album = source.album { info[MPMediaItemPropertyAlbumTitle] = album }
        let effectiveDuration = duration > 0 ? duration : (source.durationHint ?? 0)
        if effectiveDuration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = effectiveDuration
        }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, currentTime)
        info[MPNowPlayingInfoPropertyPlaybackRate] = playing ? rate : 0
        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = rate
        if let image = artworkImage, artworkCacheKey == artworkKey(for: source) {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(
                boundsSize: image.size) { _ in image }
        }
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = info
        center.playbackState = playing ? .playing : .paused

        loadArtworkIfNeeded(for: source) { [weak self] in
            // Re-publish with artwork once it arrives, keeping position
            // fields from the latest call the player makes anyway; a
            // slightly stale elapsed time here is corrected on the next
            // state change / seek / periodic refresh from the player.
            self?.update(source: source, currentTime: currentTime,
                         duration: duration, rate: rate, playing: playing)
        }
    }

    func clear() {
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
        artworkTask?.cancel()
        artworkTask = nil
        artworkCacheKey = nil
        artworkImage = nil
    }

    private func artworkKey(for source: TrackSource) -> String? {
        source.artworkUrl ?? source.artworkPath
    }

    private func loadArtworkIfNeeded(for source: TrackSource, completion: @escaping () -> Void) {
        guard let key = artworkKey(for: source), key != artworkCacheKey else { return }
        artworkCacheKey = key
        artworkImage = nil
        artworkTask?.cancel()
        artworkTask = nil

        if let path = source.artworkPath {
            let url = PathResolver.resolve(path)
            if let image = UIImage(contentsOfFile: url.path) {
                artworkImage = image
                completion()
            }
            return
        }
        guard let urlString = source.artworkUrl, let url = URL(string: urlString) else { return }
        let task = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self, self.artworkCacheKey == key,
                  let data = data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard self.artworkCacheKey == key else { return }
                self.artworkImage = image
                completion()
            }
        }
        artworkTask = task
        task.resume()
    }
}
