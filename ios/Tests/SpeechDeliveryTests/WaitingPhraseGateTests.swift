import XCTest
@testable import SpeechDelivery
final class WaitingPhraseGateTests: XCTestCase {
    func testAtMostOnePerMessageAndCooldownAcrossClears() {
        var gate = WaitingPhraseGate()
        let now = Date()
        XCTAssertTrue(gate.consume(enabled: true, activeCall: true, appActive: true, busy: false, now: now))
        XCTAssertFalse(gate.consume(enabled: true, activeCall: true, appActive: true, busy: false, now: now.addingTimeInterval(60)))
        gate.beginMessage()
        XCTAssertFalse(gate.consume(enabled: true, activeCall: true, appActive: true, busy: false, now: now.addingTimeInterval(10)))
        XCTAssertTrue(gate.consume(enabled: true, activeCall: true, appActive: true, busy: false, now: now.addingTimeInterval(31)))
    }
    func testNoWaitingSpeechOutsideEnabledForegroundCallOrOverOtherSpeech() {
        for (enabled, call, active, busy) in [(false,true,true,false),(true,false,true,false),(true,true,false,false),(true,true,true,true)] {
            var gate = WaitingPhraseGate()
            XCTAssertFalse(gate.consume(enabled: enabled, activeCall: call, appActive: active, busy: busy))
        }
        var gate = WaitingPhraseGate(); gate.suppress()
        XCTAssertFalse(gate.consume(enabled: true, activeCall: true, appActive: true, busy: false))
    }
}
