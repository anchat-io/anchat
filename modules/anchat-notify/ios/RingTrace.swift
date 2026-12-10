import Foundation

/// What the last ring pushes on this phone came to, for the app to log: a ring that did not
/// ring is otherwise indistinguishable from a push that never came.
///
/// One line per VoIP ring push, `{at_s, outcome}` (`reason` beside `ring.unopened`), the last
/// `keep` kept. The outcome is the name the PushKit handler logs (`rang`, `ring.stale`,
/// `ring.clock_skew`, `ring.unopened`, `ring.unopened_locked`, `push.tag_unknown`); the reason
/// is a fixed word. No id, no name, no tag ever goes in.
///
/// The file has no data protection: a ring before the first unlock since boot is traced too, and
/// nothing in it needs keeping from anyone. A failed write is dropped: the trace never holds up a
/// ring's report.
public enum RingTrace {
    static let keep = 20
    private static let lock = NSLock()

    private static var fileURL: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("ring-trace.json")
    }

    /// Appends one outcome. Never throws.
    public static func append(_ outcome: String, reason: String? = nil) {
        lock.lock()
        defer { lock.unlock() }
        guard let url = fileURL else { return }
        var lines = read(url)
        var line: [String: Any] = ["at_s": Int64(Date().timeIntervalSince1970), "outcome": outcome]
        if let reason = reason { line["reason"] = reason }
        lines.append(line)
        if lines.count > keep { lines.removeFirst(lines.count - keep) }
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: lines)
            try data.write(to: url, options: [.atomic, .noFileProtection])
        } catch {
            // Dropped: the ring is reported whatever the trace does.
        }
    }

    /// The lines kept so far, oldest first; the file is emptied.
    public static func take() -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        guard let url = fileURL else { return [] }
        let lines = read(url)
        try? FileManager.default.removeItem(at: url)
        return lines
    }

    private static func read(_ url: URL) -> [[String: Any]] {
        guard let data = try? Data(contentsOf: url),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
        else { return [] }
        return parsed
    }
}
