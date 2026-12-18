import Foundation
import FileProvider

@main
struct FinderTests {
    static func main() async throws {
        var empty = FinderRefreshPlan([])
        precondition(empty.next() == ["root"])
        var plan = FinderRefreshPlan(["root"] + (1...1000).map { "d_\($0)" })
        precondition(!plan.opened("root"))
        var seen = Set<String>()
        for _ in 1...999 {
            let keys = plan.next()
            precondition(keys.count == 3 && keys[0] == "root" && keys[1] == "d_1000")
            seen.formUnion(keys)
        }
        precondition(seen.count == 1001)
        precondition(plan.opened("d_551") && plan.next()[1] == "d_551" && plan.folders.count == 1000)

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("working.json")
        let entries = ["f_a", "f_b", "f_c"].map {
            Entry(id: $0, parent: "d_1", name: $0, modified: "unchanged", sha: "same", writable: true, folder: false, size: 1)
        }
        let history = History()
        let anchor = try await history.record(entries, at: path)
        try await history.deleted("f_a", in: directory)
        // The same server revision has already been restored. Losing the
        // provider process or retrying a failed listing must not hide it.
        let restarted = History()
        let (before, ids) = try await restarted.baseline(at: path, from: anchor, workingSet: true)
        precondition(ids == ["f_a"] && before.entries == Array(entries.dropFirst()))
        let (_, retry) = try await restarted.baseline(at: path, from: anchor, workingSet: true)
        precondition(ids == retry)

        try await restarted.deleted("f_b", in: directory)
        let next = try await restarted.record(entries, at: path, from: before, acknowledged: ids)
        precondition(next.rawValue != anchor.rawValue)
        let (later, pending) = try await restarted.baseline(at: path, from: next, workingSet: true)
        precondition(pending == ["f_b"] && later.entries == [entries[0], entries[2]])
        let final = try await restarted.record(later.entries, at: path, from: later, acknowledged: pending)
        let (saved, cleared) = try await restarted.baseline(at: path, from: final, workingSet: true)
        precondition(cleared.isEmpty && saved.entries == later.entries)
    }
}
