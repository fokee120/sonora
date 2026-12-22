import AVFoundation
import Capacitor
import Foundation

/// Capacitor bridge for SonoraAudio. Thin by design: argument parsing,
/// promise resolution and event forwarding only — all behaviour lives in
/// NativePlayer / DownloadManager / EqualizerTap.
///
/// Method list must stay in exact sync with src/definitions.ts; a method
/// missing from `pluginMethods` compiles fine and fails only when JS
/// calls it.
@objc(SonoraAudioPlugin)
public class SonoraAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SonoraAudioPlugin"
    public let jsName = "SonoraAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "load", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "preloadNext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "crossfadeTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelCrossfade", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seekTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "next", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "previous", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEq", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getEq", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setNowPlaying", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "download", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fileInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "probe", returnType: CAPPluginReturnPromise),
    ]

    private let player = NativePlayer()

    /// Forward from AppDelegate:
    /// `application(_:handleEventsForBackgroundURLSession:completionHandler:)`.
    /// Static because iOS may relaunch the app for background downloads
    /// before any plugin instance exists.
    public static func handleBackgroundSessionEvents(
        identifier: String, completionHandler: @escaping () -> Void
    ) {
        DownloadManager.shared.handleBackgroundEvents(
            identifier: identifier, completionHandler: completionHandler)
    }

    override public func load() {
        player.eventSink = { [weak self] name, payload in
            self?.notifyListeners(name, data: payload)
        }
        DownloadManager.shared.eventSink = { [weak self] name, payload in
            self?.notifyListeners(name, data: payload)
        }
    }

    // MARK: - Configuration / transport

    @objc func configure(_ call: CAPPluginCall) {
        player.configure(
            crossfadeEnabled: call.getBool("crossfadeEnabled"),
            crossfadeSeconds: call.getDouble("crossfadeSeconds"),
            timeUpdateIntervalMs: call.getDouble("timeUpdateIntervalMs"),
            boundedRangeStreaming: call.getBool("boundedRangeStreaming")) {
            call.resolve()
        }
    }

    @objc func load(_ call: CAPPluginCall) {
        guard let source = source(from: call) else { return }
        player.load(source: source,
                    autoplay: call.getBool("autoplay") ?? false,
                    startAt: call.getDouble("startAt")) { state in
            call.resolve(state)
        }
    }

    @objc func preloadNext(_ call: CAPPluginCall) {
        guard let source = source(from: call) else { return }
        player.preloadNext(source: source) { call.resolve() }
    }

    @objc func crossfadeTo(_ call: CAPPluginCall) {
        guard let source = source(from: call) else { return }
        player.crossfadeTo(source: source,
                           seconds: call.getDouble("seconds"),
                           startAt: call.getDouble("startAt")) { state in
            call.resolve(state)
        }
    }

    @objc func cancelCrossfade(_ call: CAPPluginCall) {
        player.cancelCrossfade { call.resolve() }
    }

    @objc func play(_ call: CAPPluginCall) {
        player.play { call.resolve($0) }
    }

    @objc func pause(_ call: CAPPluginCall) {
        player.pause { call.resolve($0) }
    }

    @objc func stop(_ call: CAPPluginCall) {
        player.stop { call.resolve() }
    }

    @objc func seekTo(_ call: CAPPluginCall) {
        guard let seconds = call.getDouble("seconds") else {
            call.reject("seconds is required")
            return
        }
        player.seekTo(seconds: seconds) { call.resolve($0) }
    }

    @objc func setRate(_ call: CAPPluginCall) {
        guard let rate = call.getDouble("rate") else {
            call.reject("rate is required")
            return
        }
        player.setRate(rate) { call.resolve() }
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        guard let volume = call.getDouble("volume") else {
            call.reject("volume is required")
            return
        }
        player.setVolume(volume) { call.resolve() }
    }

    @objc func getState(_ call: CAPPluginCall) {
        player.getState { call.resolve($0) }
    }

    // MARK: - Native queue

    @objc func setQueue(_ call: CAPPluginCall) {
        let rawTracks = call.options["tracks"] as? [[String: Any]] ?? []
        var tracks: [TrackSource] = []
        for raw in rawTracks {
            do {
                tracks.append(try PathResolver.source(from: raw))
            } catch let error as SonoraAudioError {
                call.reject(error.message)
                return
            } catch {
                call.reject(error.localizedDescription)
                return
            }
        }
        player.setQueue(tracks: tracks,
                        startIndex: call.getInt("startIndex") ?? 0,
                        autoplay: call.getBool("autoplay") ?? false) { state in
            call.resolve(state)
        }
    }

    @objc func next(_ call: CAPPluginCall) {
        player.next(crossfadeSeconds: call.getDouble("crossfadeSeconds")) {
            call.resolve($0)
        }
    }

    @objc func previous(_ call: CAPPluginCall) {
        player.previous(crossfadeSeconds: call.getDouble("crossfadeSeconds")) {
            call.resolve($0)
        }
    }

    // MARK: - EQ / Now Playing

    @objc func setEq(_ call: CAPPluginCall) {
        let rawGains = call.options["gains"] as? [Any] ?? []
        let gains = rawGains.map { PathResolver.doubleValue($0) ?? 0 }
        let settings = EqSettings(
            enabled: call.getBool("enabled") ?? false,
            gains: gains,
            preamp: call.getDouble("preamp") ?? 0)
        player.eqStore.update(settings)
        call.resolve()
    }

    @objc func getEq(_ call: CAPPluginCall) {
        let settings = player.eqStore.current()
        call.resolve([
            "enabled": settings.enabled,
            "gains": settings.gains,
            "preamp": settings.preamp,
        ])
    }

    @objc func setNowPlaying(_ call: CAPPluginCall) {
        player.setNowPlaying(
            title: call.getString("title"),
            artist: call.getString("artist"),
            album: call.getString("album"),
            artworkUrl: call.getString("artworkUrl"),
            artworkPath: call.getString("artworkPath"),
            duration: call.getDouble("duration")) {
            call.resolve()
        }
    }

    // MARK: - Downloads / files

    @objc func download(_ call: CAPPluginCall) {
        guard let options = downloadOptions(from: call) else { return }
        do {
            try DownloadManager.shared.start(
                id: options.id, url: options.url, destination: options.destination,
                headers: options.headers, background: options.background,
                contentLength: options.contentLength)
            call.resolve(["id": options.id, "path": options.destination.path])
        } catch let error as SonoraAudioError {
            call.reject(error.message)
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc func cancelDownload(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("id is required")
            return
        }
        DownloadManager.shared.cancel(
            id: id, saveResumeData: call.getBool("saveResumeData") ?? true) { resumable in
            call.resolve(["resumable": resumable])
        }
    }

    @objc func resumeDownload(_ call: CAPPluginCall) {
        guard let options = downloadOptions(from: call) else { return }
        do {
            let resumed = try DownloadManager.shared.resume(
                id: options.id, url: options.url, destination: options.destination,
                headers: options.headers, background: options.background,
                contentLength: options.contentLength)
            call.resolve([
                "id": options.id,
                "path": options.destination.path,
                "resumed": resumed,
            ])
        } catch let error as SonoraAudioError {
            call.reject(error.message)
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc func fileInfo(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            call.reject("path is required")
            return
        }
        let url = PathResolver.resolve(path)
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        let bytes = (attributes?[.size] as? NSNumber)?.int64Value ?? 0
        call.resolve([
            "path": url.path,
            "exists": attributes != nil,
            "bytes": bytes,
        ])
    }

    @objc func deleteFile(_ call: CAPPluginCall) {
        guard let path = call.getString("path") else {
            call.reject("path is required")
            return
        }
        let url = PathResolver.resolve(path)
        // Refuse to delete outside Documents: JS passes track paths, and a
        // bug there must not become arbitrary sandbox deletion.
        let documents = PathResolver.documentsDirectory.path
        guard url.path.hasPrefix(documents + "/") else {
            call.reject("path is outside the app Documents directory")
            return
        }
        let deleted = (try? FileManager.default.removeItem(at: url)) != nil
        call.resolve(["deleted": deleted])
    }

    @objc func probe(_ call: CAPPluginCall) {
        guard let source = source(from: call) else { return }
        let asset = AVURLAsset(url: source.url)
        asset.loadValuesAsynchronously(forKeys: ["duration"]) {
            var duration = 0.0
            var error: NSError?
            if asset.statusOfValue(forKey: "duration", error: &error) == .loaded {
                let seconds = asset.duration.seconds
                if seconds.isFinite { duration = seconds }
            }
            var bytes: Int64 = 0
            if source.isFile,
               let attributes = try? FileManager.default.attributesOfItem(
                   atPath: source.url.path) {
                bytes = (attributes[.size] as? NSNumber)?.int64Value ?? 0
            }
            if duration <= 0, let probeError = error {
                call.reject("Could not probe media: \(probeError.localizedDescription)")
            } else {
                call.resolve(["duration": duration, "bytes": bytes])
            }
        }
    }

    // MARK: - Argument parsing

    private func source(from call: CAPPluginCall) -> TrackSource? {
        do {
            // Capacitor 8 types options as [AnyHashable: Any]; keys are strings.
            let options = Dictionary(uniqueKeysWithValues: call.options.compactMap { entry in
                (entry.key as? String).map { ($0, entry.value) }
            })
            return try PathResolver.source(from: options)
        } catch let error as SonoraAudioError {
            call.reject(error.message)
            return nil
        } catch {
            call.reject(error.localizedDescription)
            return nil
        }
    }

    private struct DownloadOptions {
        let id: String
        let url: URL
        let destination: URL
        let headers: [String: String]
        let background: Bool
        let contentLength: Int64?
    }

    private func downloadOptions(from call: CAPPluginCall) -> DownloadOptions? {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.reject("id is required")
            return nil
        }
        guard let urlString = call.getString("url"),
              let url = URL(string: urlString) else {
            call.reject("A valid url is required")
            return nil
        }
        guard let path = call.getString("path"), !path.isEmpty else {
            call.reject("path is required")
            return nil
        }
        var headers: [String: String] = [:]
        if let rawHeaders = call.options["headers"] as? [String: Any] {
            for (field, value) in rawHeaders {
                if let string = value as? String {
                    headers[field] = string
                }
            }
        }
        // Known total size opts into the segmented parallel download;
        // absent/unknown keeps the single background-session task.
        let contentLength = (call.options["contentLength"] as? NSNumber)?.int64Value
        return DownloadOptions(
            id: id,
            url: url,
            destination: PathResolver.resolve(path),
            headers: headers,
            background: call.getBool("background") ?? true,
            contentLength: contentLength.flatMap { $0 > 0 ? $0 : nil })
    }
}
