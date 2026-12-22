import AVFoundation
import Foundation

/// Bounded-range streaming loader for remote (googlevideo) audio.
///
/// Why this exists: googlevideo paces an open-ended range request
/// (`Range: bytes=X-`, or a plain GET — exactly what AVPlayer sends for
/// a progressive file) to roughly 2x realtime, while a bounded range
/// (`bytes=X-Y`) is served at full speed. Measured 2026-12-21 against
/// itag-140 URLs: non-ranged GET ~0.03 MiB/s, sequential bounded ranges
/// ~0.58 MiB/s, parallel bounded ranges ~1.01 MiB/s (Spotless measured
/// the same shape: 32 KB/s open-ended vs 9.4 MB/s bounded). At 128 kbit/s
/// playback even the sequential bounded rate is ~35x realtime, so the
/// buffer fills in seconds and seeks land immediately instead of
/// waiting on a throttled stream.
///
/// How: the asset URL's scheme is rewritten to `sonora-stream`, so every
/// byte AVPlayer wants arrives here as an `AVAssetResourceLoadingRequest`.
/// Each request is answered by fetching upstream in bounded chunks
/// (1 MiB, the download path's proven chunk size) and streaming the
/// bytes through as they arrive — first-byte latency is one round trip,
/// never a whole chunk. Arbitrary offsets (seeks, sidx probes) are just
/// new requests at new offsets. Content information comes from the
/// resolver's contentLength when JS supplied it, else from the first
/// upstream `Content-Range`.
///
/// Failure behaviour: HTTP errors finish the loading request with an
/// error and record `httpErrorStatus`, which NativePlayer surfaces as
/// the existing needsReresolve error (403/410 = expired/IP-bound URL).
/// A loader failure before the item is ready makes NativePlayer retry
/// once with the raw URL, so a loader bug degrades to today's behaviour
/// instead of breaking playback. Chunk tasks carry a 20 s inactivity
/// timeout, so a stalled connection errors out rather than hanging.
///
/// Threading: resource-loader callbacks and URLSession delegate
/// callbacks are both serialized on one private queue; all mutable
/// state lives there. `httpErrorStatus` / `didRespondWithData` are the
/// only cross-thread reads and go through a lock — never `queue.sync`,
/// which deadlocks if a caller ever runs on the loader queue itself
/// (e.g. an item-failure KVO delivered synchronously from
/// `finishLoading`).
final class BoundedRangeLoader: NSObject, AVAssetResourceLoaderDelegate,
                                URLSessionDataDelegate {
    static let scheme = "sonora-stream"
    static let chunkBytes: Int64 = 1024 * 1024

    private let upstreamURL: URL
    private let mimeType: String?
    /// Total stream length; seeded from the resolver, learned from
    /// `Content-Range` when not supplied. Loader-queue only.
    private var totalLength: Int64?

    private let queue = DispatchQueue(label: "sonora.bounded-range-loader")
    private var session: URLSession?
    private var pending: [ObjectIdentifier: PendingRequest] = [:]
    private var byTask: [Int: PendingRequest] = [:]
    private var invalidated = false
    private let stateLock = NSLock()
    private var _httpErrorStatus: Int?
    private var _didRespondWithData = false

    /// Last upstream HTTP error status (403/410 = re-resolve), if any.
    var httpErrorStatus: Int? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _httpErrorStatus
    }
    /// True once any byte has been handed to AVPlayer.
    var didRespondWithData: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _didRespondWithData
    }
    private func recordHttpErrorStatus(_ status: Int) {
        stateLock.lock()
        _httpErrorStatus = status
        stateLock.unlock()
    }
    private func recordRespondedWithData() {
        stateLock.lock()
        _didRespondWithData = true
        stateLock.unlock()
    }
    /// Queue AVFoundation must call the resource-loader delegate on,
    /// so its callbacks serialize with the URLSession delegate's.
    var delegateQueue: DispatchQueue { queue }

    init(upstreamURL: URL, contentLength: Int64?, mimeType: String?) {
        self.upstreamURL = upstreamURL
        self.mimeType = mimeType
        // Sanity-cap the seeded length: a bogus resolver value must not
        // become a content-length AVPlayer trusts (or chunk math overflows).
        self.totalLength = contentLength.flatMap {
            $0 > 0 && $0 <= 2 * 1024 * 1024 * 1024 ? $0 : nil
        }
        super.init()
        let configuration = URLSessionConfiguration.default
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 3600
        configuration.httpMaximumConnectionsPerHost = 2
        // Partial-content responses must never be served from URLCache
        // at the wrong offset; googlevideo URLs are single-purpose.
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        delegateQueue.underlyingQueue = queue
        session = URLSession(configuration: configuration,
                             delegate: self, delegateQueue: delegateQueue)
    }

    /// Asset URL AVPlayer should open for this loader's upstream.
    func assetURL() -> URL? {
        Self.loaderURL(for: upstreamURL)
    }

    /// Cancel everything. The owning slot is being torn down; pending
    /// requests are finished with a cancellation error (a no-op if
    /// AVFoundation already cancelled them).
    func invalidate() {
        queue.async {
            self.invalidated = true
            let all = Array(self.pending.values)
            self.pending.removeAll()
            self.byTask.removeAll()
            for request in all {
                // finishLoading exactly once per request: AVFoundation
                // raises on a second call.
                let alreadyFinished = request.finished
                request.finished = true
                request.task?.cancel()
                if !alreadyFinished && !request.loadingRequest.isCancelled {
                    request.loadingRequest.finishLoading(
                        with: NSError(domain: NSURLErrorDomain,
                                      code: NSURLErrorCancelled))
                }
            }
            self.session?.invalidateAndCancel()
            self.session = nil
        }
    }

    // MARK: - Pure helpers (unit-tested)

    /// Rewrite an http(s) URL to the loader scheme, preserving host,
    /// path and query. Nil for non-http(s) URLs (local files never
    /// go through the loader).
    static func loaderURL(for upstream: URL) -> URL? {
        guard upstream.scheme == "https" || upstream.scheme == "http",
              var components = URLComponents(url: upstream,
                                             resolvingAgainstBaseURL: false)
        else { return nil }
        components.scheme = scheme
        return components.url
    }

    /// UTI for the content-information response.
    static func contentType(forMimeType mimeType: String?) -> String {
        switch mimeType?.lowercased() {
        case "audio/mpeg", "audio/mp3":
            return "public.mp3"
        default:
            // itag 140 (the resolver's pick) is AAC in an MP4 container.
            return "com.apple.m4a-audio"
        }
    }

    /// Total length from a `Content-Range` header value
    /// (`bytes 0-1048575/3456789`, or `bytes */3456789` on a 416).
    static func totalLength(fromContentRange value: String?) -> Int64? {
        guard let value = value,
              let slash = value.lastIndex(of: "/") else { return nil }
        let total = value[value.index(after: slash)...]
            .trimmingCharacters(in: .whitespaces)
        guard let parsed = Int64(total), parsed > 0 else { return nil }
        return parsed
    }

    /// Inclusive byte range for the next upstream chunk: bounded by
    /// chunk size, bytes still owed to AVPlayer, and known total.
    /// Nil when nothing is owed / offset is at or past EOF.
    static func chunkRange(offset: Int64, remaining: Int64?,
                           totalLength: Int64?) -> ClosedRange<Int64>? {
        guard offset >= 0 else { return nil }
        var length = chunkBytes
        if let remaining = remaining {
            if remaining <= 0 { return nil }
            length = min(length, remaining)
        }
        if let totalLength = totalLength {
            if offset >= totalLength { return nil }
            length = min(length, totalLength - offset)
        }
        guard length > 0 else { return nil }
        return offset...(offset + length - 1)
    }

    // MARK: - AVAssetResourceLoaderDelegate

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        // Called on `queue` (set as the delegate queue in NativePlayer).
        guard !invalidated else { return false }
        let request = PendingRequest(loadingRequest: loadingRequest)
        pending[ObjectIdentifier(loadingRequest)] = request

        if let dataRequest = loadingRequest.dataRequest {
            request.nextOffset = dataRequest.currentOffset
            if dataRequest.requestsAllDataToEndOfResource {
                request.remaining = nil
            } else {
                let end = dataRequest.requestedOffset
                    + Int64(dataRequest.requestedLength)
                request.remaining = max(0, end - dataRequest.currentOffset)
            }
        } else {
            // Content-information-only request. Answer from the known
            // total if we have it; otherwise probe one byte to learn it.
            request.probeOnly = true
            request.nextOffset = 0
            request.remaining = 1
        }

        if totalLength != nil {
            fillContentInformation(request)
            if request.probeOnly {
                finish(request, error: nil)
                return true
            }
        }
        if request.remaining == 0 {
            finish(request, error: nil)
            return true
        }
        startNextChunk(request)
        return true
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        guard let request = pending.removeValue(
            forKey: ObjectIdentifier(loadingRequest)) else { return }
        request.finished = true
        if let task = request.task {
            byTask.removeValue(forKey: task.taskIdentifier)
            task.cancel()
        }
        // Never finishLoading after a cancel.
    }

    // MARK: - Chunk fetching (loader queue only)

    private func startNextChunk(_ request: PendingRequest) {
        guard !request.finished, !invalidated else { return }
        guard let range = Self.chunkRange(offset: request.nextOffset,
                                          remaining: request.remaining,
                                          totalLength: totalLength) else {
            // Nothing owed, or offset at/past EOF: an empty finish is
            // how AVPlayer learns the resource ended here.
            if totalLength != nil { fillContentInformation(request) }
            finish(request, error: nil)
            return
        }
        guard let session = session else {
            finish(request, error: NSError(domain: NSURLErrorDomain,
                                           code: NSURLErrorCancelled))
            return
        }
        request.chunkRange = range
        request.chunkBytesReceived = 0
        var urlRequest = URLRequest(url: upstreamURL)
        urlRequest.setValue("bytes=\(range.lowerBound)-\(range.upperBound)",
                            forHTTPHeaderField: "Range")
        urlRequest.timeoutInterval = 20
        let task = session.dataTask(with: urlRequest)
        request.task = task
        byTask[task.taskIdentifier] = request
        task.resume()
    }

    private func fillContentInformation(_ request: PendingRequest) {
        guard !request.contentInfoFilled,
              let info = request.loadingRequest.contentInformationRequest
        else { return }
        request.contentInfoFilled = true
        info.contentType = Self.contentType(forMimeType: mimeType)
        if let totalLength = totalLength {
            info.contentLength = totalLength
        }
        info.isByteRangeAccessSupported = true
    }

    private func finish(_ request: PendingRequest, error: Error?) {
        guard !request.finished else { return }
        request.finished = true
        pending.removeValue(forKey: ObjectIdentifier(request.loadingRequest))
        if let task = request.task {
            byTask.removeValue(forKey: task.taskIdentifier)
            request.task = nil
        }
        guard !request.loadingRequest.isCancelled else { return }
        if let error = error {
            request.loadingRequest.finishLoading(with: error)
        } else {
            request.loadingRequest.finishLoading()
        }
    }

    private func httpError(_ status: Int) -> NSError {
        NSError(domain: "SonoraAudioHTTP", code: status,
                userInfo: [NSLocalizedDescriptionKey: "HTTP \(status)"])
    }

    // MARK: - URLSessionDataDelegate (serialized on `queue`)

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let request = byTask[dataTask.taskIdentifier],
              !request.finished else {
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.allow)
            return
        }
        if let learned = Self.totalLength(
            fromContentRange: http.value(forHTTPHeaderField: "Content-Range")) {
            totalLength = learned
        }
        switch http.statusCode {
        case 206:
            fillContentInformation(request)
            if request.probeOnly {
                completionHandler(.cancel)
                finish(request, error: nil)
            } else {
                completionHandler(.allow)
            }
        case 200:
            // Server ignored Range and is sending the whole file. Only
            // usable from offset 0; stream it and stop once AVPlayer
            // has what it asked for. At any other offset the bytes
            // would land at the wrong position — fail instead (the
            // raw-URL fallback covers a server that does this).
            if totalLength == nil, http.expectedContentLength > 0 {
                totalLength = http.expectedContentLength
            }
            fillContentInformation(request)
            if request.nextOffset == 0 {
                request.rangeIgnored = true
                if request.probeOnly {
                    completionHandler(.cancel)
                    finish(request, error: nil)
                } else {
                    completionHandler(.allow)
                }
            } else {
                completionHandler(.cancel)
                finish(request, error: httpError(200))
            }
        case 416:
            // Offset past EOF; total learned from Content-Range above.
            completionHandler(.cancel)
            if totalLength != nil { fillContentInformation(request) }
            finish(request, error: nil)
        default:
            recordHttpErrorStatus(http.statusCode)
            completionHandler(.cancel)
            finish(request, error: httpError(http.statusCode))
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive data: Data) {
        guard let request = byTask[dataTask.taskIdentifier],
              !request.finished,
              !request.loadingRequest.isCancelled,
              let dataRequest = request.loadingRequest.dataRequest else {
            // Probe-only or cancelled request: stop the upstream task
            // instead of streaming bytes nobody will consume.
            dataTask.cancel()
            return
        }
        var chunk = data
        if let remaining = request.remaining, Int64(chunk.count) > remaining {
            chunk = chunk.prefix(Int(remaining))
        }
        guard !chunk.isEmpty else { return }
        dataRequest.respond(with: chunk)
        recordRespondedWithData()
        request.nextOffset += Int64(chunk.count)
        request.chunkBytesReceived += Int64(chunk.count)
        if let remaining = request.remaining {
            request.remaining = remaining - Int64(chunk.count)
            if request.remaining == 0 {
                dataTask.cancel()
                finish(request, error: nil)
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didCompleteWithError error: Error?) {
        guard let request = byTask.removeValue(forKey: task.taskIdentifier),
              !request.finished else { return }
        request.task = nil
        if let error = error as NSError? {
            if error.domain == NSURLErrorDomain,
               error.code == NSURLErrorCancelled {
                return // we cancelled it ourselves after satisfying AVPlayer
            }
            finish(request, error: error)
            return
        }
        // Chunk completed cleanly.
        if request.remaining == 0 {
            finish(request, error: nil)
            return
        }
        if let totalLength = totalLength, request.nextOffset >= totalLength {
            finish(request, error: nil)
            return
        }
        if request.rangeIgnored {
            // Whole-file response ended: that was EOF by definition.
            finish(request, error: nil)
            return
        }
        if request.chunkBytesReceived == 0 {
            // Clean completion with no bytes and more owed: retrying
            // the same offset would loop forever. Surface an error;
            // NativePlayer's raw-URL fallback / JS re-resolve recovers.
            finish(request, error: NSError(
                domain: NSURLErrorDomain, code: NSURLErrorZeroByteResource))
            return
        }
        startNextChunk(request)
    }

    /// One AVFoundation loading request being answered chunk by chunk.
    private final class PendingRequest {
        let loadingRequest: AVAssetResourceLoadingRequest
        var nextOffset: Int64 = 0
        /// Bytes still owed; nil = everything to end of resource.
        var remaining: Int64?
        var probeOnly = false
        var rangeIgnored = false
        var contentInfoFilled = false
        var finished = false
        var task: URLSessionDataTask?
        var chunkRange: ClosedRange<Int64>?
        var chunkBytesReceived: Int64 = 0

        init(loadingRequest: AVAssetResourceLoadingRequest) {
            self.loadingRequest = loadingRequest
        }
    }
}
