import Foundation

enum VoiceRelayError: LocalizedError {
    case setupRequired, accessDenied, busy, unavailable
    var errorDescription: String? {
        switch self {
        case .setupRequired: return "Your phone is linked, but the voice service still needs its OpenAI setup."
        case .accessDenied: return "The voice service did not accept this phone's access token. Check Profile setup."
        case .busy: return "Please wait a moment, then try again."
        case .unavailable: return "Speech stopped or could not start. Please try again."
        }
    }
}

struct DraftProposal: Codable {
    var message: String
    var needs_clarification: Bool
    var question: String
}

struct VoiceRelayClient {
    private let configuration: URLSessionConfiguration
    init(configuration: URLSessionConfiguration = .ephemeral) {
        let configuration = configuration.copy() as! URLSessionConfiguration
        configuration.urlCache = nil; configuration.httpCookieStorage = nil
        self.configuration = configuration
    }
    private func endpoint(_ endpoint: String, token: String) throws -> URL {
        guard let url = URL(string: endpoint), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              token.count >= 32, token.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else { throw URLError(.badURL) }
        return url
    }
    private func post(url: URL, token: String, payload: [String: Any]) async throws -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 75
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let session = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        switch http.statusCode {
        case 401, 403: throw VoiceRelayError.accessDenied
        case 429: throw VoiceRelayError.busy
        case 503: throw VoiceRelayError.setupRequired
        case 502, 504: throw VoiceRelayError.unavailable
        default: break
        }
        guard http.statusCode == 200, !data.isEmpty, data.count <= 4_000_044 else { throw URLError(.badServerResponse) }
        return (data, http)
    }
    func speech(text: String, endpoint: String, token: String, voice: String, brief: String = "") async throws -> Data {
        let url = try self.endpoint(endpoint, token: token)
        guard ["cedar", "marin"].contains(voice), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.unicodeScalars.count <= 2000, brief.unicodeScalars.count <= 4000 else { throw URLError(.badURL) }
        var payload: [String: Any] = ["text": text, "voice": voice]
        if !brief.isEmpty { payload["brief"] = brief }
        let (data, http) = try await post(url: url, token: token, payload: payload)
        guard http.mimeType == "audio/wav", http.value(forHTTPHeaderField: "X-Zeuxvc-Voice-Model") == "gpt-live-1.1" else { throw URLError(.badServerResponse) }
        return data
    }
    func streamSpeech(text: String, endpoint: String, token: String, voice: String, brief: String = "",
                      onAudio: @escaping @MainActor (Data) throws -> Void) async throws {
        let url = try self.endpoint(endpoint, token: token)
        guard ["cedar", "marin"].contains(voice), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.unicodeScalars.count <= 2000, brief.unicodeScalars.count <= 4000 else { throw URLError(.badURL) }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 75
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        var payload: [String: Any] = ["text": text, "voice": voice, "stream": true]
        if !brief.isEmpty { payload["brief"] = brief }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let session = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        try await withTaskCancellationHandler(operation: {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            switch http.statusCode {
            case 401, 403: throw VoiceRelayError.accessDenied
            case 429: throw VoiceRelayError.busy
            case 503: throw VoiceRelayError.setupRequired
            case 200: break
            default: throw VoiceRelayError.unavailable
            }
            guard http.mimeType == "application/x-ndjson",
                  http.value(forHTTPHeaderField: "X-Zeuxvc-Voice-Model") == "gpt-live-1.1" else { throw URLError(.badServerResponse) }
            var decoder = VoiceStreamDecoder()
            for try await line in bytes.lines {
                try Task.checkCancellation()
                if let pcm = try decoder.receive(line) { try await onAudio(pcm) }
            }
            try Task.checkCancellation()
            try decoder.finish()
        }, onCancel: { session.invalidateAndCancel() })
    }
    func polish(text: String, brief: String, recent: [String], endpoint: String, token: String) async throws -> DraftProposal {
        let url = try self.endpoint(endpoint, token: token).deletingLastPathComponent().appendingPathComponent("draft")
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.unicodeScalars.count <= 2000,
              brief.unicodeScalars.count <= 4000, recent.count <= 4,
              recent.allSatisfy({ $0.unicodeScalars.count <= 500 }) else { throw URLError(.badURL) }
        let (data, http) = try await post(url: url, token: token, payload: ["text": text, "brief": brief, "recent": recent])
        guard http.mimeType == "application/json", data.count <= 16_000 else { throw URLError(.badServerResponse) }
        let draft = try JSONDecoder().decode(DraftProposal.self, from: data)
        guard draft.message.unicodeScalars.count <= 2000,
              draft.needs_clarification ? draft.message.isEmpty && !draft.question.isEmpty : !draft.message.isEmpty else { throw URLError(.badServerResponse) }
        return draft
    }
}

struct VoiceStreamDecoder {
    private struct Event: Decodable {
        let type: String
        var model: String?
        var rate: Int?
        var pcm: String?
    }
    private var started = false, ended = false
    private var total = 0
    mutating func receive(_ line: String) throws -> Data? {
        guard !ended, !line.isEmpty, line.utf8.count <= 140_000 else { throw VoiceRelayError.unavailable }
        let event = try JSONDecoder().decode(Event.self, from: Data(line.utf8))
        switch event.type {
        case "start":
            guard !started, event.model == "gpt-live-1.1", event.rate == 24000 else { throw VoiceRelayError.unavailable }
            started = true
        case "audio":
            guard started, let encoded = event.pcm, let pcm = Data(base64Encoded: encoded),
                  !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= 96_000 else { throw VoiceRelayError.unavailable }
            total += pcm.count
            guard total <= 4_000_000 else { throw VoiceRelayError.unavailable }
            return pcm
        case "end":
            guard started, total > 0 else { throw VoiceRelayError.unavailable }
            ended = true
        default: throw VoiceRelayError.unavailable
        }
        return nil
    }
    func finish() throws {
        guard ended else { throw VoiceRelayError.unavailable }
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
