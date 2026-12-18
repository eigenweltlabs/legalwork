import Foundation
import FileProvider

struct Session: Codable {
    let port: Int
    let token: String
    let certificate: Data

    static func url(_ account: String) throws -> URL {
        guard account.count == 64, account.allSatisfy(\.isHexDigit),
              let group = Bundle.main.object(forInfoDictionaryKey: "LegalStorageGroup") as? String,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { throw NSFileProviderError(.notAuthenticated) }
        return container.appendingPathComponent(account + ".json")
    }
}
