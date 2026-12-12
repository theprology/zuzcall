import Foundation

/// One speculative clip, held only in memory. Preparation never starts playback.
@MainActor
final class SpeechPreparation {
    enum State { case idle, preparing, ready }
    var onStateChange: ((State) -> Void)?
    private var key: [String]?
    private var pending: Task<Data, Error>?
    private var ticket = UUID()
    private var started = false
    private var ready = false
    private var lastStart = Date.distantPast

    func cancel() {
        ticket = UUID(); pending?.cancel(); pending = nil; key = nil; started = false; ready = false
        onStateChange?(.idle)
    }

    func prepare(key: [String], delay: TimeInterval = 0.9, minimumInterval: TimeInterval = 3,
                 operation: @escaping @MainActor () async throws -> Data) {
        guard self.key != key || pending == nil else { return }
        cancel(); self.key = key
        let current = ticket
        let wait = max(delay, minimumInterval - Date().timeIntervalSince(lastStart))
        onStateChange?(.preparing)
        pending = Task { [weak self] in
            do {
                if wait > 0 { try await Task.sleep(for: .seconds(wait)) }
                try Task.checkCancellation()
                guard let self, self.ticket == current else { throw CancellationError() }
                self.started = true; self.lastStart = Date()
                let data = try await operation()
                try Task.checkCancellation()
                if self.ticket == current { self.ready = true; self.onStateChange?(.ready) }
                return data
            } catch {
                if let self, self.ticket == current { self.cancel() }
                throw error
            }
        }
    }

    /// Transfer a started/ready request to explicit playback. A tap skips any remaining debounce.
    func take(key: [String]) -> Task<Data, Error>? {
        guard self.key == key, started, let task = pending else { cancel(); return nil }
        ticket = UUID(); pending = nil; self.key = nil; started = false
        onStateChange?(.idle)
        return task
    }

    func takeReady(key: [String]) -> Task<Data, Error>? {
        guard ready else { cancel(); return nil }
        return take(key: key)
    }
}

/// Serializes explicit speech requests and rejects stale network completions,
/// including operations that ignore task cancellation.
@MainActor
final class SpeechDelivery {
    private var ticket = UUID()
    private var pending: Task<Void, Never>?

    func cancel() {
        ticket = UUID()
        pending?.cancel()
        pending = nil
    }

    @discardableResult
    func submit(operation: @escaping @MainActor () async throws -> Data,
                deliver: @escaping @MainActor (Data) throws -> Void,
                finish: @escaping @MainActor (Error?) -> Void) -> Task<Void, Never> {
        cancel()
        let current = ticket
        let task = Task { [weak self] in
            do {
                let data = try await operation()
                guard let self, self.ticket == current, !Task.isCancelled else { return }
                try deliver(data)
                self.pending = nil
                finish(nil)
            } catch {
                guard let self, self.ticket == current, !Task.isCancelled else { return }
                self.pending = nil
                finish(error)
            }
        }
        pending = task
        return task
    }
}
