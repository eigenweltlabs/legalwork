import Foundation
import FileProvider

// Keep registration in the app that actually contains the extension. Never
// put session data on the command line or hand the provider an account token.
@main
struct Host {
    @MainActor static func main() async {
        do { try await run() }
        catch {
            FileHandle.standardError.write(Data("\((error as NSError).domain) \((error as NSError).code)\n".utf8))
            exit(1)
        }
    }

    @MainActor static func run() async throws {
        guard CommandLine.arguments.count == 3 else { throw CocoaError(.fileReadUnknown) }
        let action = CommandLine.arguments[1]
        let account = CommandLine.arguments[2]
        let endpoint = try Session.url(account)
        if action == "pause" || action == "remove" {
            if FileManager.default.fileExists(atPath: endpoint.path) { try FileManager.default.removeItem(at: endpoint) }
            if action == "pause" { return }
        }
        let identifier = NSFileProviderDomainIdentifier(account)
        let existing = try await NSFileProviderManager.domains().first { $0.identifier == identifier }
        if action == "status" {
            print(existing.map { $0.userEnabled ? "enabled" : "disabled" } ?? "missing")
            return
        }
        if action == "remove" {
            if let domain = existing { _ = try await NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData) }
            return
        }
        let domain = existing ?? NSFileProviderDomain(identifier: identifier, displayName: "LegalStorage")
        if action == "connect" {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            let session = try JSONDecoder().decode(Session.self, from: input)
            try JSONEncoder().encode(session).write(to: endpoint, options: .atomic)
            if existing == nil { try await NSFileProviderManager.add(domain) }
        }
        guard let manager = NSFileProviderManager(for: domain) else { throw NSFileProviderError(.providerNotFound) }
        try await manager.signalEnumerator(for: .workingSet)
        try await manager.signalEnumerator(for: .rootContainer)
    }
}
