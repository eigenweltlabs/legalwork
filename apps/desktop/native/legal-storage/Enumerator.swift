import Foundation
import FileProvider
import CryptoKit

// A direct Finder request always lists that folder. Background work is
// independent of the number of folders the user has ever opened.
struct FinderRefreshPlan {
    private(set) var folders: [String]
    private var cursor = 0

    init(_ saved: [String]) {
        folders = saved.filter { $0.hasPrefix("d_") }
    }

    mutating func opened(_ key: String) -> Bool {
        guard key.hasPrefix("d_"), key != folders.last else { return false }
        if let position = folders.firstIndex(of: key) { folders.remove(at: position) }
        folders.append(key)
        return true
    }

    mutating func next() -> [String] {
        guard let recent = folders.last else { return ["root"] }
        guard folders.count > 1 else { return ["root", recent] }
        let index = cursor % (folders.count - 1)
        cursor = index + 1
        return ["root", recent, folders[index]]
    }
}

struct Snapshot: Codable {
    let anchor: Data
    let entries: [Entry]
}
actor History {
    static let shared = History()
    private var plans = [URL: FinderRefreshPlan]()

    func watch(_ container: Identifier, in directory: URL) throws -> [String] {
        let file = directory.appendingPathComponent("folders.json")
        if plans[file] == nil {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let saved = FileManager.default.fileExists(atPath: file.path)
                ? try JSONDecoder().decode([String].self, from: Data(contentsOf: file)) : []
            plans[file] = FinderRefreshPlan(saved)
        }
        if container == .workingSet { return plans[file]!.next() }
        if plans[file]!.opened(container.key) {
            try JSONEncoder().encode(plans[file]!.folders).write(to: file, options: .atomic)
        }
        return [container.key]
    }

    func read(_ path: URL) throws -> [Snapshot] {
        guard FileManager.default.fileExists(atPath: path.path) else { return [] }
        return try JSONDecoder().decode([Snapshot].self, from: Data(contentsOf: path))
    }

    // Finder has already removed these files. If a user restores one before
    // the next sync, even an identical revision must be announced as new.
    // Append just the ID, without walking folders or rewriting the snapshot.
    func deleted(_ id: String, in directory: URL) throws {
        let log = directory.appendingPathComponent("deleted")
        let data = Data((id + "\n").utf8)
        if !FileManager.default.fileExists(atPath: log.path) {
            try data.write(to: log, options: .atomic)
            return
        }
        let file = try FileHandle(forWritingTo: log)
        defer { try? file.close() }
        try file.seekToEnd()
        try file.write(contentsOf: data)
    }

    private func deletions(in directory: URL) throws -> Set<String> {
        let log = directory.appendingPathComponent("deleted")
        guard FileManager.default.fileExists(atPath: log.path) else { return [] }
        return Set(try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map(String.init))
    }

    func baseline(at path: URL, from anchor: NSFileProviderSyncAnchor, workingSet: Bool) throws -> (Snapshot, Set<String>) {
        guard let old = try read(path).first(where: { $0.anchor == anchor.rawValue })
        else { throw NSFileProviderError(.syncAnchorExpired) }
        let deleted = workingSet ? try deletions(in: path.deletingLastPathComponent()) : []
        if deleted.isEmpty { return (old, []) }
        return (Snapshot(anchor: old.anchor, entries: old.entries.filter { !deleted.contains($0.id) }), deleted)
    }

    func record(_ entries: [Entry], at path: URL, from baseline: Snapshot? = nil,
                acknowledged: Set<String> = []) throws -> NSFileProviderSyncAnchor {
        let previous = try baseline ?? read(path).last
        if acknowledged.isEmpty, let previous, previous.entries == entries { return NSFileProviderSyncAnchor(previous.anchor) }
        let next = Snapshot(anchor: Data(UUID().uuidString.utf8), entries: entries)
        try JSONEncoder().encode([previous, next].compactMap { $0 }).write(to: path, options: .atomic)
        if !acknowledged.isEmpty {
            // Keep deletes that arrived during the network request. A failed
            // listing never consumes the log.
            let directory = path.deletingLastPathComponent()
            let log = directory.appendingPathComponent("deleted")
            let remaining = try deletions(in: directory).subtracting(acknowledged)
            if remaining.isEmpty { try? FileManager.default.removeItem(at: log) }
            else { try Data((remaining.joined(separator: "\n") + "\n").utf8).write(to: log, options: .atomic) }
        }
        return NSFileProviderSyncAnchor(next.anchor)
    }
}

final class Enumerator: NSObject, NSFileProviderEnumerator {
    let bridge: Bridge
    let container: Identifier
    let path: URL
    init(bridge: Bridge, container: Identifier) {
        self.bridge = bridge
        self.container = container
        let key = SHA256.hash(data: Data(container.key.utf8)).description.suffix(64)
        path = bridge.directory.appendingPathComponent(String(key) + ".json")
    }
    func invalidate() {}

    private func listing(previous: [Entry]? = nil) async throws -> [Entry] {
        let keys = try await History.shared.watch(container, in: bridge.directory)
        if container == .trashContainer { return [] }
        if container != .workingSet { return try await bridge.call("list", id: container) }
        // Unvisited folders are unchanged, never deletions. A failed
        // request never becomes an empty snapshot.
        let prior: [Entry]
        if let previous { prior = previous }
        else { prior = try await History.shared.read(path).last?.entries ?? [] }
        var entries = [String: Entry]()
        for entry in prior where !keys.contains(entry.parent) { entries[entry.id] = entry }
        for key in keys {
            do {
                let children: [Entry] = try await bridge.call("list", id: .from(key))
                for child in children { entries[child.id] = child }
            } catch let error as NSFileProviderError where error.code == .noSuchItem && key != "root" {
                continue
            }
        }
        return entries.values.sorted { $0.id < $1.id }
    }

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        Task {
            do {
                let entries = try await listing()
                _ = try await History.shared.record(entries, at: path)
                observer.didEnumerate(entries.map(Item.init))
                observer.finishEnumerating(upTo: nil)
            } catch { observer.finishEnumeratingWithError(error) }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        Task {
            do {
                if let last = try await History.shared.read(path).last {
                    completionHandler(NSFileProviderSyncAnchor(last.anchor))
                } else {
                    try FileManager.default.createDirectory(at: bridge.directory, withIntermediateDirectories: true)
                    completionHandler(try await History.shared.record([], at: path))
                }
            } catch { completionHandler(nil) }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        Task {
            do {
                let (old, deleted) = try await History.shared.baseline(at: path, from: anchor, workingSet: container == .workingSet)
                let current = try await listing(previous: old.entries)
                let next = try await History.shared.record(current, at: path, from: old, acknowledged: deleted)
                var removed = Dictionary(old.entries.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
                let updated = current.filter { removed.removeValue(forKey: $0.id) != $0 }
                if !removed.isEmpty { observer.didDeleteItems(withIdentifiers: removed.keys.map(Identifier.from)) }
                if !updated.isEmpty { observer.didUpdate(updated.map(Item.init)) }
                observer.finishEnumeratingChanges(upTo: next, moreComing: false)
            } catch { observer.finishEnumeratingWithError(error) }
        }
    }
}
