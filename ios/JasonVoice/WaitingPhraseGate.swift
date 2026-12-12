import Foundation

struct WaitingPhraseGate {
    private(set) var usedForMessage = false
    private var lastSpoken = Date.distantPast
    mutating func beginMessage() { usedForMessage = false }
    mutating func suppress() { usedForMessage = true }
    mutating func consume(enabled: Bool, activeCall: Bool, appActive: Bool, busy: Bool, now: Date = Date()) -> Bool {
        guard enabled, activeCall, appActive, !busy, !usedForMessage, now.timeIntervalSince(lastSpoken) >= 30 else { return false }
        usedForMessage = true; lastSpoken = now
        return true
    }
}
