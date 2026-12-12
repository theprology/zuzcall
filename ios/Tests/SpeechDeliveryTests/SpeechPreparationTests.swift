import XCTest
@testable import SpeechDelivery

@MainActor
final class SpeechPreparationTests: XCTestCase {
    func testReadyClipIsReusedWithoutAnotherNetworkCall() async throws {
        let prep = SpeechPreparation()
        var calls = 0, ready = false
        prep.onStateChange = { if case .ready = $0 { ready = true } }
        prep.prepare(key: ["hello", "cedar"], delay: 0, minimumInterval: 0) {
            calls += 1; return Data("approved".utf8)
        }
        while !ready { await Task.yield() }
        let task = try XCTUnwrap(prep.takeReady(key: ["hello", "cedar"]))
        let data = try await task.value
        XCTAssertEqual(data, Data("approved".utf8)); XCTAssertEqual(calls, 1)
        XCTAssertNil(prep.take(key: ["hello", "cedar"]))
    }

    func testEditedOrDifferentVoiceCannotUseOldAudio() async throws {
        for replacement in [["changed", "cedar"], ["hello", "marin"]] {
            let prep = SpeechPreparation()
            var ready = false
            prep.onStateChange = { if case .ready = $0 { ready = true } }
            prep.prepare(key: ["hello", "cedar"], delay: 0, minimumInterval: 0) { Data([1]) }
            while !ready { await Task.yield() }
            XCTAssertNil(prep.take(key: replacement))
        }
    }

    func testStopDiscardsLateResultEvenWhenNetworkIgnoresCancellation() async {
        let prep = SpeechPreparation()
        var continuation: CheckedContinuation<Data, Never>?
        var becameReady = false, completed = false
        prep.onStateChange = { if case .ready = $0 { becameReady = true } }
        prep.prepare(key: ["hello"], delay: 0, minimumInterval: 0) {
            let result = await withCheckedContinuation { continuation = $0 }
            completed = true; return result
        }
        while continuation == nil { await Task.yield() }
        prep.cancel(); continuation?.resume(returning: Data([1]))
        while !completed { await Task.yield() }
        await Task.yield()
        XCTAssertFalse(becameReady); XCTAssertNil(prep.take(key: ["hello"]))
    }

    func testTapDoesNotWaitForAnUnstartedDebounce() {
        let prep = SpeechPreparation()
        prep.prepare(key: ["hello"], delay: 20) { XCTFail("must not start"); return Data() }
        XCTAssertNil(prep.take(key: ["hello"]))
    }

    func testTapTakesInFlightPreparationRatherThanStartingAgain() async throws {
        let prep = SpeechPreparation()
        var continuation: CheckedContinuation<Data, Never>?
        var calls = 0
        prep.prepare(key: ["hello"], delay: 0, minimumInterval: 0) {
            calls += 1
            return await withCheckedContinuation { continuation = $0 }
        }
        while continuation == nil { await Task.yield() }
        let task = try XCTUnwrap(prep.take(key: ["hello"]))
        // Clearing the editor after Speak must not cancel the transferred request.
        prep.cancel(); continuation?.resume(returning: Data([42]))
        let result = try await task.value
        XCTAssertEqual(result, Data([42])); XCTAssertEqual(calls, 1)
    }
}
