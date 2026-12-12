import XCTest
@testable import SpeechDelivery

@MainActor
final class SpeechDeliveryTests: XCTestCase {
    func testStoppedRequestCannotDeliverEvenIfNetworkIgnoresCancellation() async {
        let delivery = SpeechDelivery()
        var continuation: CheckedContinuation<Data, Never>?
        var spoken = [Data]()
        var finished = 0
        let task = delivery.submit(operation: {
            await withCheckedContinuation { continuation = $0 }
        }, deliver: { spoken.append($0) }, finish: { _ in finished += 1 })
        while continuation == nil { await Task.yield() }
        delivery.cancel()
        continuation?.resume(returning: Data("old quote".utf8))
        await task.value
        XCTAssertTrue(spoken.isEmpty)
        XCTAssertEqual(finished, 0)
    }

    func testNewMessageReplacesPendingOldMessage() async {
        let delivery = SpeechDelivery()
        var continuation: CheckedContinuation<Data, Never>?
        var spoken = [Data]()
        let old = delivery.submit(operation: {
            await withCheckedContinuation { continuation = $0 }
        }, deliver: { spoken.append($0) }, finish: { _ in })
        while continuation == nil { await Task.yield() }
        let fresh = delivery.submit(operation: { Data("new quote".utf8) },
                                    deliver: { spoken.append($0) }, finish: { _ in })
        await fresh.value
        continuation?.resume(returning: Data("old quote".utf8))
        await old.value
        XCTAssertEqual(spoken, [Data("new quote".utf8)])
    }

    func testFailedVoiceDoesNotSpeakOrRetryAutomatically() async {
        let delivery = SpeechDelivery()
        var spoken = false
        var errors = 0
        let task = delivery.submit(operation: { throw URLError(.timedOut) },
                                  deliver: { _ in spoken = true }, finish: { if $0 != nil { errors += 1 } })
        await task.value
        XCTAssertFalse(spoken)
        XCTAssertEqual(errors, 1)
    }

    func testPlaybackFailureIsReportedOnce() async {
        let delivery = SpeechDelivery()
        var errors = 0
        let task = delivery.submit(operation: { Data([1]) },
                                  deliver: { _ in throw URLError(.cannotDecodeContentData) },
                                  finish: { if $0 != nil { errors += 1 } })
        await task.value
        XCTAssertEqual(errors, 1)
    }
}
