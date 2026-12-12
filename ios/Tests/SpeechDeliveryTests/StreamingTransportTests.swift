import Foundation
import XCTest
@testable import SpeechDelivery

private final class StreamStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var begin: ((StreamStub) -> Void)?
    nonisolated(unsafe) static var stopped: (() -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.begin?(self) }
    override func stopLoading() { Self.stopped?() }
    func sendStart() {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type":"application/x-ndjson", "X-Zeuxvc-Voice-Model":"gpt-live-1.1"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        let lines = "{\"type\":\"start\",\"model\":\"gpt-live-1.1\",\"rate\":24000}\n{\"type\":\"audio\",\"pcm\":\"AQACAA==\"}\n"
        client?.urlProtocol(self, didLoad: Data(lines.utf8))
    }
    func sendEnd() {
        client?.urlProtocol(self, didLoad: Data("{\"type\":\"end\"}\n".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
final class StreamingTransportTests: XCTestCase {
    private func relay() -> VoiceRelayClient {
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [StreamStub.self]
        return VoiceRelayClient(configuration: config)
    }
    func testRealURLSessionByteStreamDeliversBeforeHTTPCompletion() async throws {
        let audio = expectation(description: "audio before HTTP end")
        var connection: StreamStub?
        var received = false
        StreamStub.stopped = nil
        StreamStub.begin = { stub in connection = stub; stub.sendStart() }
        let task = Task {
            try await relay().streamSpeech(text: "Hello", endpoint: "https://relay.example/speech",
                token: String(repeating: "x", count: 40), voice: "marin") { pcm in
                    XCTAssertEqual(pcm, Data([1,0,2,0])); received = true; audio.fulfill()
                    connection?.sendEnd()
                }
        }
        await fulfillment(of: [audio], timeout: 3)
        if !received { task.cancel() }
        try await task.value
    }
    func testStopCancelsAnOpenHTTPAudioStream() async {
        let audio = expectation(description: "first audio")
        let stopped = expectation(description: "HTTP stopped")
        StreamStub.begin = { $0.sendStart() }
        StreamStub.stopped = { stopped.fulfill() }
        let task = Task {
            try await relay().streamSpeech(text: "Hello", endpoint: "https://relay.example/speech",
                token: String(repeating: "x", count: 40), voice: "cedar") { _ in audio.fulfill() }
        }
        await fulfillment(of: [audio], timeout: 3)
        task.cancel()
        await fulfillment(of: [stopped], timeout: 3)
        do { try await task.value; XCTFail("Cancelled stream must not succeed") } catch {}
        StreamStub.stopped = nil
    }
}
