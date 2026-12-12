import Foundation
import XCTest
@testable import SpeechDelivery

private final class RelayStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let (response, data) = try Self.handler!(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@MainActor
final class VoiceRelayClientTests: XCTestCase {
    private let token = String(repeating: "x", count: 40)
    private func client() -> VoiceRelayClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RelayStub.self]
        return VoiceRelayClient(configuration: config)
    }
    private func response(_ status: Int = 200, type: String = "audio/wav") -> HTTPURLResponse {
        HTTPURLResponse(url: URL(string: "https://relay.example/speech")!, statusCode: status,
                        httpVersion: "HTTP/1.1", headerFields: ["Content-Type": type, "X-Zeuxvc-Voice-Model": "gpt-live-1.1"])!
    }
    func testOnlyAuthoredTextCallBriefAndChosenVoiceAreSentWithAuthentication() async throws {
        var received: URLRequest?
        let response = response()
        RelayStub.handler = { request in received = request; return (response, Data([1, 2, 3])) }
        let text = "Hello. Quote is £120."
        let result = try await client().speech(text: text, endpoint: "https://relay.example/speech", token: token, voice: "marin", brief: "Client needs help with a leaking tap.")
        XCTAssertEqual(result, Data([1, 2, 3]))
        let request = try XCTUnwrap(received)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        // URLSession may expose its upload body as a stream to URLProtocol.
        let body: Data
        if let direct = request.httpBody { body = direct }
        else {
            let stream = try XCTUnwrap(request.httpBodyStream)
            stream.open(); defer { stream.close() }
            var collected = Data(), buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                collected.append(contentsOf: buffer.prefix(count))
            }
            body = collected
        }
        let payload = try JSONSerialization.jsonObject(with: body) as? [String: String]
        XCTAssertEqual(payload, ["text": text, "voice": "marin", "brief": "Client needs help with a leaking tap."])
    }
    func testInsecureURLsAndInvalidCredentialsNeverReachNetwork() async {
        var requests = 0
        let response = response()
        RelayStub.handler = { _ in requests += 1; return (response, Data([1])) }
        for endpoint in ["http://relay.example/speech", "https://user:pass@relay.example/speech", "https://relay.example/speech?token=secret", "https://relay.example/speech#token"] {
            do { _ = try await client().speech(text: "Hello", endpoint: endpoint, token: token, voice: "cedar"); XCTFail("Accepted invalid URL") }
            catch {}
        }
        for badToken in ["short", token + "\r\nHeader: value"] {
            do { _ = try await client().speech(text: "Hello", endpoint: "https://relay.example/speech", token: badToken, voice: "cedar"); XCTFail("Accepted invalid token") }
            catch {}
        }
        XCTAssertEqual(requests, 0)
    }
    func testErrorsRedirectsAndNonAudioNeverBecomeSpeech() async {
        for (status, type, data) in [(401, "application/json", Data([1])), (302, "audio/wav", Data([1])), (200, "application/json", Data([1])), (200, "audio/wav", Data())] {
            let response = response(status, type: type)
            RelayStub.handler = { _ in (response, data) }
            do { _ = try await client().speech(text: "Hello", endpoint: "https://relay.example/speech", token: token, voice: "cedar"); XCTFail("Accepted invalid audio response") }
            catch {}
        }
    }
    func testVoiceAndUnicodeLengthAreValidatedBeforeTransmission() async {
        var requests = 0
        let response = response()
        RelayStub.handler = { _ in requests += 1; return (response, Data([1])) }
        for (text, voice) in [("Hello", "coral"), (" ", "cedar"), (String(repeating: "👨‍👩‍👧‍👦", count: 300), "marin")] {
            do { _ = try await client().speech(text: text, endpoint: "https://relay.example/speech", token: token, voice: voice); XCTFail("Accepted invalid message") }
            catch {}
        }
        XCTAssertEqual(requests, 0)
    }
    func testSetupRequiredIsDistinguishedFromAnInvalidPhoneToken() async {
        for (status, expected) in [(503, "OpenAI setup"), (401, "access token")] {
            let response = response(status, type: "application/json")
            RelayStub.handler = { _ in (response, Data("{}".utf8)) }
            do {
                _ = try await client().speech(text: "Hello", endpoint: "https://relay.example/speech", token: token, voice: "cedar")
                XCTFail("Expected setup failure")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains(expected))
            }
        }
    }

    func testAnOlderVoiceModelCannotPassAsGPTLive() async {
        let response = HTTPURLResponse(url: URL(string: "https://relay.example/speech")!, statusCode: 200,
            httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "audio/wav", "X-Zeuxvc-Voice-Model": "gpt-4o-mini-tts"])!
        RelayStub.handler = { _ in (response, Data([1, 2, 3])) }
        do {
            _ = try await client().speech(text: "Hello", endpoint: "https://relay.example/speech", token: token, voice: "cedar")
            XCTFail("Accepted a different voice model")
        } catch {}
    }

}

