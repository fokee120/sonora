import Foundation

/// Internal value types shared by the plugin bridge, player and downloads.
/// Nothing in this file imports Capacitor, so it stays unit-testable.

struct TrackSource {
    var url: URL
    var id: String?
    var title: String?
    var artist: String?
    var album: String?
    var artworkUrl: String?
    var artworkPath: String?
    var durationHint: Double?
    /// Exact remote stream size when JS knows it (resolver
    /// contentLength); feeds the bounded-range loader's content info.
    var contentLength: Int64? = nil
    /// Remote stream container type (e.g. audio/mp4) for the loader.
    var mimeType: String? = nil

    var isFile: Bool { url.isFileURL }
}

enum SonoraAudioError: Error {
    case missingSource
    case invalidUrl(String)
    case downloadAlreadyRunning(String)
    case httpStatus(Int)

    var message: String {
        switch self {
        case .missingSource:
            return "Either url or path is required"
        case .invalidUrl(let value):
            return "Invalid url: \(value)"
        case .downloadAlreadyRunning(let id):
            return "Download already running: \(id)"
        case .httpStatus(let status):
            return "HTTP \(status)"
        }
    }
}

enum PathResolver {
    /// App Documents directory. Downloads and relative paths live here so
    /// they survive in the app container and are visible to Files if the
    /// app enables file sharing (not required by this plugin).
    static var documentsDirectory: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    /// Absolute paths pass through; relative paths resolve under Documents.
    static func resolve(_ path: String) -> URL {
        if path.hasPrefix("/") {
            return URL(fileURLWithPath: path)
        }
        return documentsDirectory.appendingPathComponent(path)
    }

    /// Build a TrackSource from bridge options. `url` wins over `path` when
    /// both are present; a `file://` url is treated as a local file.
    static func source(from options: [String: Any]) throws -> TrackSource {
        let resolvedUrl: URL
        if let urlString = options["url"] as? String, !urlString.isEmpty {
            guard let url = URL(string: urlString) else {
                throw SonoraAudioError.invalidUrl(urlString)
            }
            resolvedUrl = url
        } else if let path = options["path"] as? String, !path.isEmpty {
            resolvedUrl = resolve(path)
        } else {
            throw SonoraAudioError.missingSource
        }
        return TrackSource(
            url: resolvedUrl,
            id: options["id"] as? String,
            title: options["title"] as? String,
            artist: options["artist"] as? String,
            album: options["album"] as? String,
            artworkUrl: options["artworkUrl"] as? String,
            artworkPath: options["artworkPath"] as? String,
            durationHint: doubleValue(options["duration"]),
            contentLength: (options["contentLength"] as? NSNumber)
                .map { $0.int64Value }
                .flatMap { $0 > 0 ? $0 : nil },
            mimeType: options["mimeType"] as? String)
    }

    static func doubleValue(_ value: Any?) -> Double? {
        if let number = value as? NSNumber { return number.doubleValue }
        if let double = value as? Double { return double }
        if let int = value as? Int { return Double(int) }
        return nil
    }

    static func boolValue(_ value: Any?) -> Bool? {
        if let number = value as? NSNumber { return number.boolValue }
        return value as? Bool
    }
}

func clamp(_ value: Double, _ lower: Double, _ upper: Double) -> Double {
    min(upper, max(lower, value))
}
