import Foundation
import FileProvider
import UniformTypeIdentifiers
import CryptoKit

typealias Identifier = NSFileProviderItemIdentifier
extension Identifier {
    var key: String { self == .rootContainer ? "root" : rawValue }
    static func from(_ key: String) -> Identifier { key == "root" ? .rootContainer : Identifier(key) }
}

struct Entry: Codable, Equatable {
    let id, parent, name, modified, sha: String
    let writable, folder: Bool
    let size: Int64
}

final class Item: NSObject, NSFileProviderItem {
    let entry: Entry
    init(_ entry: Entry) { self.entry = entry }
    var itemIdentifier: Identifier { .from(entry.id) }
    var parentItemIdentifier: Identifier { .from(entry.parent) }
    var filename: String { entry.name }
    var documentSize: NSNumber? { entry.folder ? nil : NSNumber(value: entry.size) }
    var contentType: UTType {
        if entry.folder { return .folder }
        return UTType(filenameExtension: (filename as NSString).pathExtension) ?? .data
    }
    var contentModificationDate: Date? {
        let parser = ISO8601DateFormatter()
        parser.formatOptions.insert(.withFractionalSeconds)
        return parser.date(from: entry.modified) ?? ISO8601DateFormatter().date(from: entry.modified)
    }
    var capabilities: NSFileProviderItemCapabilities {
        if !entry.writable { return .allowsReading }
        if itemIdentifier == .rootContainer { return [.allowsReading, .allowsAddingSubItems] }
        if entry.folder { return [.allowsReading, .allowsAddingSubItems, .allowsRenaming, .allowsReparenting] }
        return [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting]
    }
    var itemVersion: NSFileProviderItemVersion {
        let metadata = [entry.parent, entry.name, entry.modified, String(entry.writable)].joined(separator: "\0")
        return NSFileProviderItemVersion(contentVersion: Data(entry.sha.utf8),
            metadataVersion: Data(SHA256.hash(data: Data(metadata.utf8))))
    }
}

private final class Pin: NSObject, URLSessionTaskDelegate {
    let certificate: Data
    init(_ certificate: Data) { self.certificate = certificate }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first, SecCertificateCopyData(leaf) as Data == certificate
        else { return completionHandler(.cancelAuthenticationChallenge, nil) }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct Bridge {
    let account: String
    let directory: URL

    func call<T: Decodable>(_ action: String, id: Identifier = .rootContainer, sha: Data = Data(),
                            item: NSFileProviderItem? = nil, upload: URL? = nil, download: URL? = nil) async throws -> T {
        try Task.checkCancellation()
        guard let endpoint = try? Session.url(account), let data = try? Data(contentsOf: endpoint),
              let config = try? JSONDecoder().decode(Session.self, from: data),
              let url = URL(string: "https://127.0.0.1:\(config.port)/")
        else { throw NSFileProviderError(.serverUnreachable) }
        let parameters = ["action": action, "id": id.key, "parent": item?.parentItemIdentifier.key ?? "root",
                          "name": item?.filename ?? "", "sha": String(decoding: sha, as: UTF8.self)]
        var request = URLRequest(url: url, timeoutInterval: 300)
        request.httpMethod = "POST"
        request.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        request.setValue(try JSONEncoder().encode(parameters).base64EncodedString(), forHTTPHeaderField: "X-LegalStorage")
        let session = URLSession(configuration: .ephemeral, delegate: Pin(config.certificate), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        func check(_ response: URLResponse) throws -> HTTPURLResponse {
            guard let http = response as? HTTPURLResponse else { throw NSFileProviderError(.serverUnreachable) }
            switch http.statusCode {
            case 200: return http
            case 401: throw NSFileProviderError(.notAuthenticated)
            case 403: throw CocoaError(.fileWriteNoPermission)
            case 404: throw NSFileProviderError(.noSuchItem)
            case 409: throw NSFileProviderError(.versionNoLongerAvailable)
            case 413: throw NSFileProviderError(.insufficientQuota)
            case 400: throw CocoaError(.fileWriteInvalidFileName)
            default: throw NSFileProviderError(.serverUnreachable)
            }
        }
        do {
            if let destination = download {
                let (local, response) = try await session.download(for: request)
                let header = try check(response).value(forHTTPHeaderField: "X-LegalStorage")
                guard let header, let bytes = Data(base64Encoded: header) else { throw NSFileProviderError(.serverUnreachable) }
                let result = try JSONDecoder().decode(T.self, from: bytes)
                try FileManager.default.moveItem(at: local, to: destination)
                return result
            }
            let result: (Data, URLResponse)
            if let source = upload { result = try await session.upload(for: request, fromFile: source) }
            else { result = try await session.data(for: request) }
            _ = try check(result.1)
            return try JSONDecoder().decode(T.self, from: result.0)
        } catch is URLError { throw NSFileProviderError(.serverUnreachable) }
    }
}

private func providerTask(_ action: @escaping () async throws -> Void, fail: @escaping (Error) -> Void) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    let task = Task {
        do { try await action() } catch { fail(error) }
        progress.completedUnitCount = 1
    }
    progress.cancellationHandler = { task.cancel() }
    return progress
}

@objc(LegalStorageProvider)
final class Provider: NSObject, NSFileProviderReplicatedExtension {
    let domain: NSFileProviderDomain
    let bridge: Bridge
    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        let account = domain.identifier.rawValue
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        self.bridge = Bridge(account: account, directory: base.appendingPathComponent(String(SHA256.hash(data: Data(account.utf8)).description.suffix(64))))
        super.init()
    }
    func invalidate() {}
    func enumerator(for containerItemIdentifier: Identifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        Enumerator(bridge: bridge, container: containerItemIdentifier)
    }
    func item(for identifier: Identifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        providerTask({ [bridge] in completionHandler(Item(try await bridge.call("item", id: identifier)), nil) },
                fail: { completionHandler(nil, $0) })
    }

    func fetchContents(for itemIdentifier: Identifier, version requestedVersion: NSFileProviderItemVersion?,
                       request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        providerTask({ [bridge, domain] in
            guard let manager = NSFileProviderManager(for: domain) else { throw NSFileProviderError(.providerNotFound) }
            let url = try manager.temporaryDirectoryURL().appendingPathComponent(UUID().uuidString)
            let sha: Data
            if let version = requestedVersion { sha = version.contentVersion }
            else {
                let current: Entry = try await bridge.call("item", id: itemIdentifier)
                sha = Data(current.sha.utf8)
            }
            let entry: Entry = try await bridge.call("read", id: itemIdentifier, sha: sha, download: url)
            completionHandler(url, Item(entry), nil)
        }, fail: { completionHandler(nil, nil, $0) })
    }

    func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderCreateItemOptions, request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        providerTask({ [bridge] in
            let folder = itemTemplate.contentType == .folder
            if !folder && url == nil { throw CocoaError(.fileReadNoSuchFile) }
            let entry: Entry = try await bridge.call(folder ? "mkdir" : "create", item: itemTemplate, upload: url)
            completionHandler(Item(entry), [], false, nil)
        }, fail: { completionHandler(nil, [], false, $0) })
    }

    func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion,
                    changedFields fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderModifyItemOptions, request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        providerTask({ [bridge] in
            let id = item.itemIdentifier
            let moved = !fields.intersection([.filename, .parentItemIdentifier]).isEmpty
            if moved {
                let entry: Entry = try await bridge.call("rename", id: id, sha: version.contentVersion, item: item)
                completionHandler(Item(entry), fields.intersection(.contents), false, nil)
            } else if fields.contains(.contents) {
                guard let url else { throw CocoaError(.fileReadNoSuchFile) }
                let entry: Entry = try await bridge.call("write", id: id, sha: version.contentVersion, item: item, upload: url)
                completionHandler(Item(entry), [], false, nil)
            } else {
                completionHandler(Item(try await bridge.call("item", id: id)), [], false, nil)
            }
        }, fail: { completionHandler(nil, [], false, $0) })
    }

    func deleteItem(identifier: Identifier, baseVersion version: NSFileProviderItemVersion,
                    options: NSFileProviderDeleteItemOptions, request: NSFileProviderRequest,
                    completionHandler: @escaping (Error?) -> Void) -> Progress {
        providerTask({ [bridge] in
            let _: [String: String] = try await bridge.call("trash", id: identifier, sha: version.contentVersion)
            // The server already committed the delete. A local metadata
            // failure must not make Finder attempt to delete the file again.
            try? await History.shared.deleted(identifier.key, in: bridge.directory)
            completionHandler(nil)
        }, fail: { completionHandler($0) })
    }
}
