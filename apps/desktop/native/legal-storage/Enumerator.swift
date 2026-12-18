import Foundation
import FileProvider
import CryptoKit

// LegalStorage has no change cursor. Diff successful listings, including the
// folders that have previously been opened, without downloading their files.
// A failed request never becomes an empty snapshot.
private struct Snapshot: Codable {
    let anchor: Data
    let entries: [Entry]
}
private actor History {
    static let shared = History()

    func watch(_ container: Identifier, in directory: URL) throws -> Set<String> {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("folders.json")
        var keys: Set<String> = ["root"]
        if FileManager.default.fileExists(atPath: file.path) {
            keys = try JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: file))
        }
        if container.key.hasPrefix("d_") && keys.insert(container.key).inserted {
            try JSONEncoder().encode(keys).write(to: file, options: .atomic)
        }
        return keys
    }

    func read(_ path: URL) throws -> [Snapshot] {
        guard FileManager.default.fileExists(atPath: path.path) else { return [] }
        return try JSONDecoder().decode([Snapshot].self, from: Data(contentsOf: path))
    }

    func record(_ entries: [Entry], at path: URL, from anchor: Data? = nil) throws -> NSFileProviderSyncAnchor {
        let history = try read(path)
        if let latest = history.last, latest.entries == entries { return NSFileProviderSyncAnchor(latest.anchor) }
        let next = Snapshot(anchor: Data(UUID().uuidString.utf8), entries: entries)
        let previous = history.first { $0.anchor == anchor } ?? history.last
        try JSONEncoder().encode([previous, next].compactMap { $0 }).write(to: path, options: .atomic)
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

    private func listing() async throws -> [Entry] {
        let keys = try await History.shared.watch(container, in: bridge.directory)
        if container == .trashContainer { return [] }
        if container != .workingSet { return try await bridge.call("list", id: container) }
        var entries = [String: Entry]()
        for key in keys.sorted() {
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
                    _ = try await History.shared.watch(container, in: bridge.directory)
                    completionHandler(try await History.shared.record([], at: path))
                }
            } catch { completionHandler(nil) }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        Task {
            do {
                guard let old = try await History.shared.read(path).first(where: { $0.anchor == anchor.rawValue })
                else { throw NSFileProviderError(.syncAnchorExpired) }
                let current = try await listing()
                let next = try await History.shared.record(current, at: path, from: anchor.rawValue)
                var removed = Dictionary(old.entries.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
                let updated = current.filter { removed.removeValue(forKey: $0.id) != $0 }
                if !removed.isEmpty { observer.didDeleteItems(withIdentifiers: removed.keys.map(Identifier.from)) }
                if !updated.isEmpty { observer.didUpdate(updated.map(Item.init)) }
                observer.finishEnumeratingChanges(upTo: next, moreComing: false)
            } catch { observer.finishEnumeratingWithError(error) }
        }
    }
}
