import Foundation
import UIKit

/// URLSession downloads to sandbox files (`.m4a` as resolved, no transcode).
///
/// Two paths:
///
/// - Segmented (known `contentLength`, e.g. resolved googlevideo itag 140):
///   the file is split into ranged chunks fetched by parallel data tasks on
///   a foreground session, each chunk written at its offset into a
///   preallocated temp file. googlevideo paces a non-ranged GET to ~2x
///   stream rate (measured 0.03 MiB/s, ~109 s for a 3.3 MiB song);
///   ranged chunks run 0.44-0.58 MiB/s sequential and 0.67-1.01 MiB/s
///   with 6 parallel workers (VM egress, 2026-12-21).
///   Foreground means suspension can kill it: a background-task assertion
///   buys ~30 s after backgrounding (enough for a song at segmented speed,
///   and while audio plays the app is not suspended at all). If the
///   assertion expires first, the download fails with a `downloadError`
///   event and JS retries (re-resolving on 403/410). No resume data on this
///   path — `cancelDownload` reports `resumable: false` and a retry starts
///   from byte 0.
/// - Legacy single-task (unknown length — podcasts): one `downloadTask`,
///   background session by default so it survives suspension. The app
///   delegate must forward
///   `application(_:handleEventsForBackgroundURLSession:completionHandler:)`
///   to `SonoraAudioPlugin.handleBackgroundSessionEvents` (see README).
///   Resume: cancelling with resume data (or a network failure that yields
///   resume data) persists it under Documents/.sonora-resume/; resuming
///   creates a task from that data. If resume data is missing/stale
///   (expired googlevideo URL), JS re-resolves and starts fresh; that fresh
///   start uses the segmented path when JS passes `contentLength`.
///
/// Events are buffered until the plugin bridge attaches its sink, so a
/// download that finishes after a background relaunch is not lost; JS
/// should still reconcile with `fileInfo` on launch.
final class DownloadManager: NSObject {
    static let shared = DownloadManager()
    static let backgroundIdentifier = "sonora.audio.downloads"

    // Segmented tuning. Per-connection pacing is the bottleneck, so chunk
    // size mainly trades request overhead against progress granularity and
    // tail latency; workers multiply throughput until googlevideo's
    // per-IP aggregate cap or the radio saturates.
    private static let segmentChunkBytes: Int64 = 1024 * 1024
    private static let segmentWorkers = 6
    private static let segmentMinBytes: Int64 = 512 * 1024
    private static let segmentChunkMaxAttempts = 3

    /// (eventName, payload) — set by the plugin bridge.
    var eventSink: ((String, [String: Any]) -> Void)? {
        didSet { flushPendingEvents() }
    }

    private final class Record {
        let id: String
        let destination: URL
        var httpStatus: Int?
        var cancelledByCaller = false
        var lastProgressEmit = Date.distantPast
        init(id: String, destination: URL) {
            self.id = id
            self.destination = destination
        }
    }

    /// One in-flight ranged chunk of a segmented download.
    private final class SegmentTask {
        let downloadId: String
        let chunkStart: Int64
        let chunkLength: Int64
        /// Where this chunk's bytes land in the file. Equals `chunkStart`,
        /// except 0 when the server ignored Range and sent the whole body.
        var writeBase: Int64
        var received: Int64 = 0
        var httpStatus: Int?
        /// Superseded (whole-file fallback / download already terminal):
        /// drop its data and ignore its completion.
        var ignored = false
        init(downloadId: String, chunkStart: Int64, chunkLength: Int64) {
            self.downloadId = downloadId
            self.chunkStart = chunkStart
            self.chunkLength = chunkLength
            self.writeBase = chunkStart
        }
    }

    private final class SegmentedDownload {
        let id: String
        let url: URL
        let destination: URL
        let tempDestination: URL
        let headers: [String: String]
        let totalBytes: Int64
        let chunkCount: Int
        var fileHandle: FileHandle?
        /// Chunk starts not yet launched (retries re-enter at the front).
        var pendingChunkStarts: [Int64]
        var attemptsByChunkStart: [Int64: Int] = [:]
        var activeSegments: [Int: SegmentTask] = [:] // taskIdentifier -> segment
        var completedChunks = 0
        var bytesReceived: Int64 = 0
        /// Server answered 200 to a Range request: one task is streaming
        /// the whole body from offset 0 and siblings were cancelled.
        var wholeFileMode = false
        /// Terminal transition taken (complete/error/cancel) — guards
        /// against double events from racing task completions.
        var finished = false
        var cancelledByCaller = false
        var lastProgressEmit = Date.distantPast
        var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid

        init(id: String, url: URL, destination: URL,
             headers: [String: String], totalBytes: Int64) {
            self.id = id
            self.url = url
            self.destination = destination
            self.tempDestination = URL(fileURLWithPath: destination.path + ".sonora-part")
            self.headers = headers
            self.totalBytes = totalBytes
            var starts: [Int64] = []
            var start: Int64 = 0
            while start < totalBytes {
                starts.append(start)
                start += DownloadManager.segmentChunkBytes
            }
            self.pendingChunkStarts = starts
            self.chunkCount = starts.count
        }
    }

    private let lock = NSLock()
    private var recordsByTaskId: [Int: Record] = [:]
    private var taskIdByDownloadId: [String: Int] = [:]
    private var segmentedById: [String: SegmentedDownload] = [:]
    private var segmentsByTaskId: [Int: SegmentTask] = [:]
    private var pendingEvents: [(String, [String: Any])] = []
    private var backgroundCompletionHandler: (() -> Void)?

    private lazy var backgroundSession: URLSession = {
        let configuration = URLSessionConfiguration.background(
            withIdentifier: DownloadManager.backgroundIdentifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForResource = 3600
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    private lazy var foregroundSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForResource = 3600
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    /// Segmented chunks run here: foreground (fast, unpaced by the system
    /// scheduler), many connections per host, no cache in the way.
    private lazy var segmentSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 3600
        configuration.httpMaximumConnectionsPerHost = 8
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    private override init() {
        super.init()
    }

    // MARK: - Public API

    /// Start a fresh download. Throws if the id is already running.
    /// With a known `contentLength` (>= 512 KiB) the segmented parallel
    /// path is used regardless of `background`; without one, a single
    /// download task on the background (default) or foreground session.
    func start(id: String, url: URL, destination: URL,
               headers: [String: String], background: Bool,
               contentLength: Int64? = nil) throws {
        lock.lock()
        let alreadyRunning = taskIdByDownloadId[id] != nil || segmentedById[id] != nil
        lock.unlock()
        if alreadyRunning {
            throw SonoraAudioError.downloadAlreadyRunning(id)
        }
        // Upper bound too: a bogus JS contentLength must not preallocate
        // a giant temp file or chunk table. Oversize falls back to the
        // legacy single-task path.
        if let contentLength = contentLength,
           contentLength >= DownloadManager.segmentMinBytes,
           contentLength <= 1024 * 1024 * 1024 {
            try startSegmented(id: id, url: url, destination: destination,
                               headers: headers, totalBytes: contentLength)
            return
        }
        var request = URLRequest(url: url)
        for (field, value) in headers {
            request.setValue(value, forHTTPHeaderField: field)
        }
        let session = background ? backgroundSession : foregroundSession
        let task = session.downloadTask(with: request)
        register(task: task, id: id, destination: destination)
        task.resume()
    }

    /// Resume from saved resume data when present; otherwise start fresh
    /// from `url` (segmented when `contentLength` is known). Returns true
    /// when resume data was actually used.
    func resume(id: String, url: URL, destination: URL,
                headers: [String: String], background: Bool,
                contentLength: Int64? = nil) throws -> Bool {
        if let resumeData = loadResumeData(id: id) {
            lock.lock()
            let alreadyRunning = taskIdByDownloadId[id] != nil || segmentedById[id] != nil
            lock.unlock()
            if alreadyRunning {
                throw SonoraAudioError.downloadAlreadyRunning(id)
            }
            let session = background ? backgroundSession : foregroundSession
            let task = session.downloadTask(withResumeData: resumeData)
            register(task: task, id: id, destination: destination)
            task.resume()
            return true
        }
        try start(id: id, url: url, destination: destination,
                  headers: headers, background: background,
                  contentLength: contentLength)
        return false
    }

    /// Cancel a running download, optionally persisting resume data
    /// (legacy path only; segmented downloads are not resumable).
    /// Completion reports whether resume data is available afterwards.
    func cancel(id: String, saveResumeData: Bool, completion: @escaping (Bool) -> Void) {
        lock.lock()
        if let segmented = segmentedById[id] {
            segmented.cancelledByCaller = true
            let taskIdentifiers = finishSegmentedLocked(segmented)
            lock.unlock()
            cancelSegmentTasks(segmented, taskIdentifiers: taskIdentifiers)
            cleanupSegmented(segmented, keepTempFile: false)
            completion(false)
            return
        }
        let taskId = taskIdByDownloadId[id]
        let record = taskId.flatMap { recordsByTaskId[$0] }
        lock.unlock()
        guard let taskId = taskId, let record = record else {
            completion(loadResumeData(id: id) != nil)
            return
        }
        record.cancelledByCaller = true
        findTask(taskId: taskId) { [weak self] task in
            guard let self = self, let task = task else {
                completion(self?.loadResumeData(id: id) != nil)
                return
            }
            if saveResumeData {
                task.cancel { [weak self] resumeData in
                    guard let self = self else { completion(false); return }
                    if let resumeData = resumeData {
                        self.saveResumeData(resumeData, id: id)
                        completion(true)
                    } else {
                        completion(self.loadResumeData(id: id) != nil)
                    }
                }
            } else {
                task.cancel()
                self.deleteResumeData(id: id)
                completion(false)
            }
        }
    }

    /// Called from the app delegate (via the plugin class) when iOS
    /// relaunches the app for finished background downloads.
    func handleBackgroundEvents(identifier: String, completionHandler: @escaping () -> Void) {
        guard identifier == DownloadManager.backgroundIdentifier else {
            completionHandler()
            return
        }
        lock.lock()
        backgroundCompletionHandler = completionHandler
        lock.unlock()
        // Touching the session re-creates it with the same identifier so
        // the system delivers the queued delegate events to us.
        _ = backgroundSession
    }

    // MARK: - Segmented downloads

    private func startSegmented(id: String, url: URL, destination: URL,
                                headers: [String: String], totalBytes: Int64) throws {
        let download = SegmentedDownload(id: id, url: url, destination: destination,
                                         headers: headers, totalBytes: totalBytes)
        // Preallocate the temp file so chunks can write at their offsets.
        // It only becomes `destination` once every chunk has landed, so a
        // partial file is never mistaken for a finished download.
        do {
            try FileManager.default.createDirectory(
                at: destination.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: download.tempDestination.path) {
                try FileManager.default.removeItem(at: download.tempDestination)
            }
            guard FileManager.default.createFile(
                atPath: download.tempDestination.path, contents: nil) else {
                throw NSError(domain: "SonoraAudio", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "Could not create download file",
                ])
            }
            let handle = try FileHandle(forWritingTo: download.tempDestination)
            try handle.truncate(atOffset: UInt64(totalBytes))
            download.fileHandle = handle
        } catch {
            try? FileManager.default.removeItem(at: download.tempDestination)
            throw error
        }
        lock.lock()
        if segmentedById[id] != nil || taskIdByDownloadId[id] != nil {
            lock.unlock()
            cleanupSegmented(download, keepTempFile: false)
            throw SonoraAudioError.downloadAlreadyRunning(id)
        }
        segmentedById[id] = download
        launchSegmentsLocked(download)
        lock.unlock()
        beginBackgroundAssertion(for: download)
    }

    /// Launch chunk tasks up to the worker cap. Caller holds `lock`;
    /// delegate callbacks for the new tasks block on it briefly.
    private func launchSegmentsLocked(_ download: SegmentedDownload) {
        while !download.finished
            && !download.wholeFileMode
            && download.activeSegments.count < DownloadManager.segmentWorkers
            && !download.pendingChunkStarts.isEmpty {
            let chunkStart = download.pendingChunkStarts.removeFirst()
            let chunkLength = min(DownloadManager.segmentChunkBytes,
                                  download.totalBytes - chunkStart)
            download.attemptsByChunkStart[chunkStart, default: 0] += 1
            var request = URLRequest(url: download.url)
            for (field, value) in download.headers {
                request.setValue(value, forHTTPHeaderField: field)
            }
            request.setValue("bytes=\(chunkStart)-\(chunkStart + chunkLength - 1)",
                             forHTTPHeaderField: "Range")
            let task = segmentSession.dataTask(with: request)
            let segment = SegmentTask(downloadId: download.id,
                                      chunkStart: chunkStart,
                                      chunkLength: chunkLength)
            download.activeSegments[task.taskIdentifier] = segment
            segmentsByTaskId[task.taskIdentifier] = segment
            task.resume()
        }
    }

    /// Mark terminal and detach from the registries. Caller holds `lock`.
    /// Returns in-flight task identifiers to cancel after unlocking;
    /// segments are flagged so late delegate callbacks drop their data.
    private func finishSegmentedLocked(_ download: SegmentedDownload) -> [Int] {
        download.finished = true
        segmentedById.removeValue(forKey: download.id)
        let taskIdentifiers = Array(download.activeSegments.keys)
        for segment in download.activeSegments.values {
            segment.ignored = true
        }
        download.activeSegments.removeAll()
        return taskIdentifiers
    }

    /// Cancel every in-flight segment task of a download. The tasks are
    /// found through the session because SegmentTask does not retain them.
    private func cancelSegmentTasks(_ download: SegmentedDownload,
                                    taskIdentifiers: [Int]) {
        guard !taskIdentifiers.isEmpty else { return }
        let wanted = Set(taskIdentifiers)
        segmentSession.getAllTasks { tasks in
            for task in tasks where wanted.contains(task.taskIdentifier) {
                task.cancel()
            }
        }
    }

    /// Close the file handle, end the background assertion, and remove the
    /// temp file unless it was just moved into place.
    private func cleanupSegmented(_ download: SegmentedDownload, keepTempFile: Bool) {
        // Close under the lock: delegate data callbacks write under it, so
        // this cannot race an in-flight write.
        lock.lock()
        let handle = download.fileHandle
        download.fileHandle = nil
        lock.unlock()
        if let handle = handle {
            try? handle.close()
        }
        if !keepTempFile {
            try? FileManager.default.removeItem(at: download.tempDestination)
        }
        endBackgroundAssertion(for: download)
    }

    /// Terminal failure: cancel siblings, drop the temp file, emit
    /// `downloadError` with the same payload shape as the legacy path.
    private func failSegmented(_ download: SegmentedDownload, message: String,
                               httpStatus: Int?) {
        lock.lock()
        guard !download.finished else { lock.unlock(); return }
        let taskIdentifiers = Array(download.activeSegments.keys)
        _ = finishSegmentedLocked(download)
        lock.unlock()
        cancelSegmentTasks(download, taskIdentifiers: taskIdentifiers)
        cleanupSegmented(download, keepTempFile: false)
        var payload: [String: Any] = [
            "id": download.id,
            "message": message,
            "needsReresolve": httpStatus == 403 || httpStatus == 410,
            "resumable": false,
        ]
        if let httpStatus = httpStatus {
            payload["httpStatus"] = httpStatus
        }
        emit("downloadError", payload)
    }

    /// All chunks landed: move temp into place and emit `downloadComplete`.
    private func completeSegmented(_ download: SegmentedDownload) {
        lock.lock()
        guard !download.finished else { lock.unlock(); return }
        _ = finishSegmentedLocked(download)
        let handle = download.fileHandle
        download.fileHandle = nil
        lock.unlock()
        if let handle = handle {
            try? handle.close()
        }
        do {
            try FileManager.default.createDirectory(
                at: download.destination.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: download.destination.path) {
                try FileManager.default.removeItem(at: download.destination)
            }
            try FileManager.default.moveItem(at: download.tempDestination,
                                             to: download.destination)
        } catch {
            cleanupSegmented(download, keepTempFile: false)
            emit("downloadError", [
                "id": download.id,
                "message": "Could not save download: \(error.localizedDescription)",
                "needsReresolve": false,
                "resumable": false,
            ])
            return
        }
        deleteResumeData(id: download.id)
        endBackgroundAssertion(for: download)
        let bytes = (try? FileManager.default.attributesOfItem(
            atPath: download.destination.path)[.size] as? NSNumber)?.int64Value
            ?? download.totalBytes
        emit("downloadComplete", [
            "id": download.id,
            "path": download.destination.path,
            "bytes": bytes,
        ])
    }

    private func beginBackgroundAssertion(for download: SegmentedDownload) {
        DispatchQueue.main.async { [weak self, weak download] in
            guard let self = self, let download = download else { return }
            let taskId = UIApplication.shared.beginBackgroundTask(
                withName: "sonora-download-\(download.id)") { [weak self, weak download] in
                // Assertion expired while backgrounded: fail cleanly so JS
                // retries on foreground instead of hanging forever.
                guard let self = self, let download = download else { return }
                self.failSegmented(
                    download,
                    message: "Download interrupted while the app was in the background",
                    httpStatus: nil)
            }
            self.lock.lock()
            let alreadyFinished = download.finished
            if !alreadyFinished {
                download.backgroundTaskId = taskId
            }
            self.lock.unlock()
            if alreadyFinished && taskId != .invalid {
                UIApplication.shared.endBackgroundTask(taskId)
            }
        }
    }

    private func endBackgroundAssertion(for download: SegmentedDownload) {
        lock.lock()
        let taskId = download.backgroundTaskId
        download.backgroundTaskId = .invalid
        lock.unlock()
        guard taskId != .invalid else { return }
        if Thread.isMainThread {
            // The expiration handler runs on the main queue and the task
            // must be ended before it returns.
            UIApplication.shared.endBackgroundTask(taskId)
        } else {
            DispatchQueue.main.async {
                UIApplication.shared.endBackgroundTask(taskId)
            }
        }
    }

    private func segmentedProgressPayload(_ download: SegmentedDownload) -> [String: Any]? {
        let now = Date()
        let finished = download.bytesReceived >= download.totalBytes
        guard finished || now.timeIntervalSince(download.lastProgressEmit) >= 0.25 else {
            return nil
        }
        download.lastProgressEmit = now
        return [
            "id": download.id,
            "bytesWritten": download.bytesReceived,
            "totalBytes": download.totalBytes,
            "progress": download.totalBytes > 0
                ? Double(download.bytesReceived) / Double(download.totalBytes) : -1,
        ]
    }

    // MARK: - Internals

    private func register(task: URLSessionDownloadTask, id: String, destination: URL) {
        lock.lock()
        recordsByTaskId[task.taskIdentifier] = Record(id: id, destination: destination)
        taskIdByDownloadId[id] = task.taskIdentifier
        lock.unlock()
    }

    private func record(for task: URLSessionTask) -> Record? {
        lock.lock()
        defer { lock.unlock() }
        return recordsByTaskId[task.taskIdentifier]
    }

    private func removeRecord(for task: URLSessionTask) -> Record? {
        lock.lock()
        defer { lock.unlock() }
        let record = recordsByTaskId.removeValue(forKey: task.taskIdentifier)
        if let record = record {
            taskIdByDownloadId.removeValue(forKey: record.id)
        }
        return record
    }

    private func findTask(taskId: Int, completion: @escaping (URLSessionDownloadTask?) -> Void) {
        backgroundSession.getAllTasks { [weak self] backgroundTasks in
            if let match = backgroundTasks.first(where: { $0.taskIdentifier == taskId })
                as? URLSessionDownloadTask {
                completion(match)
                return
            }
            self?.foregroundSession.getAllTasks { foregroundTasks in
                completion(foregroundTasks.first(where: { $0.taskIdentifier == taskId })
                    as? URLSessionDownloadTask)
            }
        }
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        lock.lock()
        let sink = eventSink
        if sink == nil {
            pendingEvents.append((name, payload))
        }
        lock.unlock()
        sink?(name, payload)
    }

    private func flushPendingEvents() {
        lock.lock()
        let events = pendingEvents
        pendingEvents.removeAll()
        let sink = eventSink
        lock.unlock()
        guard let sink = sink else { return }
        for (name, payload) in events {
            sink(name, payload)
        }
    }

    // MARK: - Resume data persistence

    private func resumeDataUrl(id: String) -> URL {
        let sanitized = id.unicodeScalars.map { scalar -> Character in
            CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_"
                ? Character(scalar) : "_"
        }
        return PathResolver.documentsDirectory
            .appendingPathComponent(".sonora-resume", isDirectory: true)
            .appendingPathComponent(String(sanitized) + ".resume")
    }

    private func saveResumeData(_ data: Data, id: String) {
        let url = resumeDataUrl(id: id)
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: [.atomic])
    }

    private func loadResumeData(id: String) -> Data? {
        try? Data(contentsOf: resumeDataUrl(id: id))
    }

    private func deleteResumeData(id: String) {
        try? FileManager.default.removeItem(at: resumeDataUrl(id: id))
    }
}

extension DownloadManager: URLSessionDataDelegate {
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        lock.lock()
        guard let segment = segmentsByTaskId[dataTask.taskIdentifier],
              let download = segmentedById[segment.downloadId],
              !download.finished, !segment.ignored else {
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 200
        if status >= 400 {
            // Error body (e.g. 403 from an expired googlevideo URL) must
            // not be written into the file. didCompleteWithError reports it.
            segment.httpStatus = status
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        if status == 200 && segment.chunkLength < download.totalBytes {
            // Range ignored: this task is streaming the whole body. Keep
            // it as the single writer from offset 0, cancel the siblings.
            if download.wholeFileMode {
                segment.ignored = true
                lock.unlock()
                completionHandler(.cancel)
                return
            }
            download.wholeFileMode = true
            segment.writeBase = 0
            download.bytesReceived = 0
            download.completedChunks = 0
            var siblingIds: [Int] = []
            for (taskId, sibling) in download.activeSegments
            where taskId != dataTask.taskIdentifier {
                sibling.ignored = true
                siblingIds.append(taskId)
            }
            lock.unlock()
            cancelSegmentTasks(download, taskIdentifiers: siblingIds)
            completionHandler(.allow)
            return
        }
        lock.unlock()
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive data: Data) {
        var progressPayload: [String: Any]?
        var writeError: Error?
        var failedDownload: SegmentedDownload?
        lock.lock()
        if let segment = segmentsByTaskId[dataTask.taskIdentifier],
           let download = segmentedById[segment.downloadId],
           !download.finished, !segment.ignored, segment.httpStatus == nil,
           let handle = download.fileHandle {
            do {
                try handle.seek(toOffset: UInt64(segment.writeBase + segment.received))
                try handle.write(contentsOf: data)
                segment.received += Int64(data.count)
                download.bytesReceived += Int64(data.count)
                progressPayload = segmentedProgressPayload(download)
            } catch {
                writeError = error
                failedDownload = download
            }
        }
        lock.unlock()
        if let progressPayload = progressPayload {
            emit("downloadProgress", progressPayload)
        }
        if let writeError = writeError, let failedDownload = failedDownload {
            failSegmented(failedDownload,
                          message: "Could not save download: \(writeError.localizedDescription)",
                          httpStatus: nil)
        }
    }
}

extension DownloadManager: URLSessionDownloadDelegate {
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        guard let record = record(for: downloadTask) else { return }
        let now = Date()
        let finished = totalBytesExpectedToWrite > 0
            && totalBytesWritten >= totalBytesExpectedToWrite
        guard finished || now.timeIntervalSince(record.lastProgressEmit) >= 0.25 else { return }
        record.lastProgressEmit = now
        let progress = totalBytesExpectedToWrite > 0
            ? Double(totalBytesWritten) / Double(totalBytesExpectedToWrite) : -1
        emit("downloadProgress", [
            "id": record.id,
            "bytesWritten": totalBytesWritten,
            "totalBytes": totalBytesExpectedToWrite,
            "progress": progress,
        ])
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard let record = record(for: downloadTask) else { return }
        if let response = downloadTask.response as? HTTPURLResponse,
           response.statusCode >= 400 {
            // Error body (e.g. 403 from an expired googlevideo URL) must
            // not land in the library as if it were audio.
            record.httpStatus = response.statusCode
            return
        }
        let destination = record.destination
        do {
            try FileManager.default.createDirectory(
                at: destination.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.removeItem(at: destination)
            }
            try FileManager.default.moveItem(at: location, to: destination)
            let bytes = (try? FileManager.default.attributesOfItem(
                atPath: destination.path)[.size] as? NSNumber)?.int64Value ?? 0
            deleteResumeData(id: record.id)
            emit("downloadComplete", [
                "id": record.id,
                "path": destination.path,
                "bytes": bytes,
            ])
        } catch {
            record.httpStatus = nil
            emit("downloadError", [
                "id": record.id,
                "message": "Could not save download: \(error.localizedDescription)",
                "needsReresolve": false,
                "resumable": false,
            ])
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didCompleteWithError error: Error?) {
        // Segmented chunk tasks share this delegate method. They are the
        // only data tasks (legacy downloads are download tasks) — the
        // type check matters because taskIdentifier is unique only
        // within a session, and three sessions share this delegate.
        if task is URLSessionDataTask {
            lock.lock()
            let segment = segmentsByTaskId.removeValue(forKey: task.taskIdentifier)
            lock.unlock()
            if let segment = segment {
                segmentDidComplete(segment, taskIdentifier: task.taskIdentifier, error: error)
            }
            return
        }
        guard let record = removeRecord(for: task) else { return }
        if let httpStatus = record.httpStatus {
            emit("downloadError", [
                "id": record.id,
                "message": "HTTP \(httpStatus)",
                "httpStatus": httpStatus,
                "needsReresolve": httpStatus == 403 || httpStatus == 410,
                "resumable": false,
            ])
            return
        }
        guard let error = error else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            // Caller-initiated cancel: cancelDownload already reported
            // resumability. No error event for an intentional cancel.
            if record.cancelledByCaller { return }
        }
        var resumable = false
        if let resumeData = nsError.userInfo[NSURLSessionDownloadTaskResumeData] as? Data {
            saveResumeData(resumeData, id: record.id)
            resumable = true
        }
        emit("downloadError", [
            "id": record.id,
            "message": error.localizedDescription,
            "needsReresolve": false,
            "resumable": resumable,
        ])
    }

    private func segmentDidComplete(_ segment: SegmentTask, taskIdentifier: Int,
                                    error: Error?) {
        lock.lock()
        guard let download = segmentedById[segment.downloadId],
              !download.finished, !segment.ignored else {
            lock.unlock()
            return
        }
        download.activeSegments.removeValue(forKey: taskIdentifier)
        if download.cancelledByCaller {
            lock.unlock()
            return
        }
        if let httpStatus = segment.httpStatus {
            lock.unlock()
            failSegmented(download, message: "HTTP \(httpStatus)",
                          httpStatus: httpStatus)
            return
        }
        let expected = download.wholeFileMode ? download.totalBytes : segment.chunkLength
        let succeeded = error == nil && segment.received == expected
        if succeeded {
            download.completedChunks += 1
            let allDone = download.wholeFileMode
                || download.completedChunks >= download.chunkCount
            if !allDone {
                launchSegmentsLocked(download)
            }
            lock.unlock()
            if allDone {
                completeSegmented(download)
            }
            return
        }
        // Transient failure or short read: retry the chunk a bounded
        // number of times before failing the whole download. A cancelled
        // task here means the system/network dropped it, not the caller
        // (caller cancel sets finished first).
        let attempts = download.attemptsByChunkStart[segment.chunkStart] ?? 1
        if !download.wholeFileMode && attempts < DownloadManager.segmentChunkMaxAttempts {
            // Bytes this attempt wrote will be overwritten by the retry;
            // un-count them so progress stays honest.
            download.bytesReceived -= segment.received
            download.pendingChunkStarts.insert(segment.chunkStart, at: 0)
            launchSegmentsLocked(download)
            lock.unlock()
            return
        }
        lock.unlock()
        let message = error?.localizedDescription
            ?? "Download ended early (\(segment.received) of \(expected) bytes)"
        failSegmented(download, message: message, httpStatus: nil)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        lock.lock()
        let handler = backgroundCompletionHandler
        backgroundCompletionHandler = nil
        lock.unlock()
        if let handler = handler {
            DispatchQueue.main.async { handler() }
        }
    }
}
