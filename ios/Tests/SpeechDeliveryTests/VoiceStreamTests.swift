import XCTest
@testable import SpeechDelivery

final class VoiceStreamTests: XCTestCase {
    let start = #"{"type":"start","model":"gpt-live-1.1","rate":24000}"#
    func testPCMIsDeliveredBeforeEndAndRequiresExplicitEnd() throws {
        var decoder = VoiceStreamDecoder()
        XCTAssertNil(try decoder.receive(start))
        XCTAssertEqual(try decoder.receive(#"{"type":"audio","pcm":"AQACAA=="}"#), Data([1,0,2,0]))
        XCTAssertThrowsError(try decoder.finish())
        XCTAssertNil(try decoder.receive(#"{"type":"end"}"#))
        XCTAssertNoThrow(try decoder.finish())
        XCTAssertThrowsError(try decoder.receive(#"{"type":"audio","pcm":"AQA="}"#))
    }
    func testWrongModelOrUnstartedAudioCannotReachPlayer() {
        for line in [#"{"type":"start","model":"other","rate":24000}"#,
                     #"{"type":"start","model":"gpt-live-1.1","rate":48000}"#,
                     #"{"type":"audio","pcm":"AQA="}"#] {
            var decoder = VoiceStreamDecoder()
            XCTAssertThrowsError(try decoder.receive(line))
        }
    }
    func testFailureTruncationAndInvalidPCMStopTheStream() throws {
        for line in [#"{"type":"audio","pcm":"AQ=="}"#, #"{"type":"audio","pcm":"invalid!"}"#,
                     #"{"type":"error"}"#, #"{"type":"start","model":"gpt-live-1.1","rate":24000}"#] {
            var decoder = VoiceStreamDecoder(); _ = try decoder.receive(start)
            XCTAssertThrowsError(try decoder.receive(line))
        }
        var decoder = VoiceStreamDecoder(); _ = try decoder.receive(start)
        XCTAssertThrowsError(try decoder.receive(#"{"type":"end"}"#))
    }
}
