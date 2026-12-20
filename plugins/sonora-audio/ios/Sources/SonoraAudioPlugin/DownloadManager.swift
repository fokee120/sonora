import Foundation

/// URLSession downloads to sandbox files (`.m4a` as resolved, no transcode).
///
/// - Background session by default: downloads continue while the app is
///   suspended. The app delegate must forward
///   `application(_:handleEventsForBackgroundURLSession:completionHandler:)`
///   to `SonoraAudioPlugin.handleBackgroundSessionEvents` (see README).
/// - Resume: cancelling with resume data (or a network failure that yields
///   resume data) persists it under Documents/.sonora-resume/; resuming
///   creates a task from that data, which URLSession continues with a
///   ranged request internally. If resume data is missing/stale (expired
///   googlevideo URL), JS re-resolves and starts fresh.
/// - Events are buffered until the plugin bridge attaches its sink, so a
///   download that finishes after a background relaunch is not lost; JS
///   should still reconcile with `fileInfo` on launch.
final class DownloadManager: NSObject {
    static let shared = DownloadManager()
    static let backgroundIdentifier = "sonora.audio.downloads"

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

    private let lock = NSLock()
    private var recordsByTaskId: [Int: Record] = [:]
    private var taskIdByDownloadId: [String: Int] = [:]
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

    private override init() {
        super.init()
    }

    // MARK: - Public API

    /// Start a fresh download. Throws if the id is already running.
    func start(id: String, url: URL, destination: URL,
               headers: [String: String], background: Bool) throws {
        lock.lock()
        let alreadyRunning = taskIdByDownloadId[id] != nil
        lock.unlock()
        if alreadyRunning {
            throw SonoraAudioError.downloadAlreadyRunning(id)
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
    /// from `url`. Returns true when resume data was actually used.
    func resume(id: String, url: URL, destination: URL,
                headers: [String: String], background: Bool) throws -> Bool {
        if let resumeData = loadResumeData(id: id) {
            lock.lock()
            let alreadyRunning = taskIdByDownloadId[id] != nil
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
                  headers: headers, background: background)
        return false
    }

    /// Cancel a running download, optionally persisting resume data.
    /// Completion reports whether resume data is available afterwards.
    func cancel(id: String, saveResumeData: Bool, completion: @escaping (Bool) -> Void) {
        lock.lock()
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
