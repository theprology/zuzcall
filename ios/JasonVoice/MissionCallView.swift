import SwiftUI
import Foundation
import AVFoundation

struct MissionPending: Decodable {
    let id: String; let kind: String; let question: String; let suggested_reply: String
    let verification: Bool?
}
struct MissionLine: Decodable { let role: String; let text: String }
struct MissionSnapshot: Decodable {
    let id: String; let mode: String; let voice: String; let status: String
    let pending: MissionPending?; let history: [MissionLine]
    let last_spoken: String; let spoken_version: Int; let version: Int; let notice: String
    let awaiting_support_code: Bool?; let support_code_declined: Bool?
    var terminal: Bool { ["ended", "failed"].contains(status) }
}
struct MissionCurrent: Decodable { let call: MissionSnapshot? }
struct MissionReadiness: Decodable { let phone_ready: Bool; let caller_number: String; let reason: String }
private struct MissionAPI {
    let endpoint: String; let token: String
    func request<T: Decodable>(_ path: String = "", body: [String: Any]? = nil) async throws -> T {
        guard let url = URL(string: endpoint), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              token.count >= 32, token.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else { throw URLError(.badURL) }
        let base = url.deletingLastPathComponent().appendingPathComponent("missions")
        let target = path.isEmpty ? base : base.appendingPathComponent(path)
        var request = URLRequest(url: target); request.timeoutInterval = 45
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let config = URLSessionConfiguration.ephemeral; config.urlCache = nil; config.httpCookieStorage = nil
        let session = URLSession(configuration: config, delegate: MissionNoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, data.count <= 200_000 else { throw URLError(.badServerResponse) }
        guard http.statusCode == 200 else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: String])?["error"] ?? "The mission service is unavailable."
            throw NSError(domain: "ZeuxvcMission", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: message])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
private final class MissionNoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

struct MissionCallView: View {
    let endpoint: String
    @Environment(\.scenePhase) private var scenePhase
    @State private var monitorRetry = 0
    @AppStorage("callMissionDraft") private var mission = ""
    @AppStorage("openingScript") private var opening = ""
    @AppStorage("onlineVoice") private var voice = "cedar"
    @AppStorage("supportCodeReadbackForNextMission") private var supportCodeReadback = false
    @AppStorage("companyCodeDeclineAlternative") private var codeDeclineReply = ""
    @StateObject private var liveAudio = MissionAudioMonitor()
    @State private var listenLive = true
    @StateObject private var practiceVoice = SpeechController()
    @State private var readiness: MissionReadiness?
    @State private var call: MissionSnapshot?
    @State private var destination = ""
    @State private var clientWords = ""
    @State private var ownerAnswer = ""
    @State private var channel = "email"
    @State private var deliveryNote = ""
    @State private var busy = false
    @State private var failure = ""
    @State private var confirmDial = false
    @State private var requestID = UUID().uuidString
    @State private var lastPlayedVersion = 0
    @State private var practiceAudio = true
    private var api: MissionAPI { MissionAPI(endpoint: endpoint, token: RelayCredential.read()) }
    private var canStart: Bool {
        let declineReplyValid = !supportCodeReadback ||
            (!codeDeclineReply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && codeDeclineReply.unicodeScalars.count <= 2000)
        return !mission.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !opening.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            mission.unicodeScalars.count <= 6000 && opening.unicodeScalars.count <= 2000 &&
            declineReplyValid
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Give Zuzcall a mission").font(.title.bold())
                Text("Zuzcall follows the company's written mission. A human supervisor handles private company-system steps and answers Zuzcall's questions during the call.")
                if call == nil {
                    Text("Mission for this call").font(.headline)
                    TextField("Customer, purpose, facts, prices, limits, and the result you want", text: $mission, axis: .vertical)
                        .lineLimit(5...12).textFieldStyle(.roundedBorder).accessibilityLabel("Call mission")
                    Text("Your opening words").font(.headline)
                    TextField("Write the exact introduction you want", text: $opening, axis: .vertical)
                        .lineLimit(3...6).textFieldStyle(.roundedBorder)
                    Picker("Voice", selection: $voice) { Text("Man").tag("cedar"); Text("Woman").tag("marin") }.pickerStyle(.segmented)
                    Toggle("Company support code for representative read-back", isOn: $supportCodeReadback)
                        .disabled(busy)
                    Text("Describe the company procedure here. Send the code through your company system and keep the actual code out of the mission text.")
                        .font(.footnote).foregroundStyle(.secondary)
                    if supportCodeReadback {
                        Text("What alternative may the customer use?").font(.headline)
                        TextField("Write the alternative your company approves", text: $codeDeclineReply, axis: .vertical)
                            .lineLimit(2...6).textFieldStyle(.roundedBorder)
                            .accessibilityLabel("Company approved alternative when the customer declines the code check")
                            .disabled(busy)
                        Text("If the customer declines, ZeuxVC will explain that verification and the request can’t be completed by phone without the code, then say the alternative you enter. For example, write “You can visit our office in person” if your company offers that option.")
                            .font(.footnote).foregroundStyle(.secondary)
                        if codeDeclineReply.unicodeScalars.count > 2000 {
                            Text("Use 2,000 characters or fewer.").font(.footnote).foregroundStyle(.red)
                        }
                    }
                    Text("\(mission.unicodeScalars.count)/6,000 mission characters · \(opening.unicodeScalars.count)/2,000 introduction characters").font(.caption)
                    Button("Practice this mission — no phone call") { begin("practice") }
                        .buttonStyle(.borderedProminent).disabled(!canStart || busy)
                    Toggle("Hear the practice replies", isOn: $practiceAudio)
                    Divider()
                    Text("Internet call with your own number").font(.headline)
                    Text(readiness?.reason ?? "Checking calling setup…").font(.footnote)
                    if let ready = readiness, ready.phone_ready { Text("Caller ID: \(ready.caller_number)") }
                    TextField("Client number, e.g. +1…", text: $destination).keyboardType(.phonePad).textFieldStyle(.roundedBorder)
                    Button("Review and call client") { confirmDial = true }.buttonStyle(.bordered)
                        .disabled(!canStart || busy || readiness?.phone_ready != true || !validDestination)
                    Text("Your Mint number remains yours. Real calling becomes available after your calling provider verifies it and server setup is complete. This app never sends your website, emails or texts for you.").font(.footnote).foregroundStyle(.secondary)
                }
                if let current = call {
                    Label(current.mode == "practice" ? "Practice · no client is connected" : "Internet customer call", systemImage: current.mode == "practice" ? "person.2" : "phone")
                    Text(statusTitle(current.status)).font(.headline)
                    if current.mode == "phone" && !current.terminal {
                        Toggle("Hear client and Zuzcall live", isOn: $listenLive)
                        Text(liveAudio.status).font(.footnote)
                        Text("Listen only. Your microphone is not sent. Use iPhone volume or headphones; listening pauses when you leave this screen.").font(.caption).foregroundStyle(.secondary)
                    }
                    if !current.notice.isEmpty { Text(current.notice).font(.footnote) }
                    if let pending = current.pending {
                        VStack(alignment: .leading, spacing: 12) {
                            Label("Private — only you can see this", systemImage: "lock.fill").font(.headline)
                            Text(pending.question).textSelection(.enabled)
                            if pending.kind == "support_code" {
                                Button("Customer agreed and I confirmed a valid company code was sent") {
                                    ownerAction(["request_id": pending.id, "action": "support_code_sent"])
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled(busy)
                            } else if pending.verification == true {
                                Text("Check the result in your company system. Do not enter the code here.")
                                    .font(.footnote).foregroundStyle(.secondary)
                                HStack {
                                    Button("Verified") {
                                        ownerAction(["request_id": pending.id, "action": "answer", "text": "Verified"])
                                    }
                                    .buttonStyle(.borderedProminent)
                                    Button("Not verified") {
                                        ownerAction(["request_id": pending.id, "action": "answer", "text": "Not verified"])
                                    }
                                    .buttonStyle(.bordered)
                                }
                                .disabled(busy)
                            } else if pending.kind == "owner_send" {
                                if !pending.suggested_reply.isEmpty { Text(pending.suggested_reply).font(.footnote).textSelection(.enabled) }
                                Text("Send the link or document yourself, then return here. Zuzcall must wait for your confirmation.")
                                Picker("Where did you send it?", selection: $channel) {
                                    Text("Email").tag("email"); Text("Text message").tag("text message")
                                    Text("WhatsApp").tag("WhatsApp"); Text("Other").tag("other")
                                }
                                if channel == "other" { TextField("Where should the customer check?", text: $deliveryNote).textFieldStyle(.roundedBorder) }
                                Button("I sent it — tell the client where to check") {
                                    ownerAction(["request_id":pending.id,"action":"sent","channel":channel,"delivery_note":deliveryNote])
                                }.buttonStyle(.borderedProminent).disabled(busy || (channel == "other" && deliveryNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                            } else {
                                if !pending.suggested_reply.isEmpty {
                                    Text("Suggested reply: \(pending.suggested_reply)").font(.footnote)
                                    Button("Use this suggestion") { ownerAnswer = pending.suggested_reply }
                                }
                                TextField("Write what Zuzcall should tell the customer", text: $ownerAnswer, axis: .vertical).lineLimit(3...7).textFieldStyle(.roundedBorder)
                                Button("Approve reply and resume") { ownerAction(["request_id":pending.id,"action":"answer","text":ownerAnswer]) }
                                    .buttonStyle(.borderedProminent).disabled(busy || ownerAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || ownerAnswer.unicodeScalars.count > 2000)
                            }
                        }.padding().background(.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
                    }
                    if current.awaiting_support_code == true || current.pending?.kind == "support_code" {
                        Button("Customer declined — stop code check", role: .destructive) { cancelCode() }
                            .buttonStyle(.bordered).disabled(busy)
                    }
                    if current.support_code_declined == true && current.status == "active" && current.pending == nil {
                        Button("Customer changed mind — resume code check") { resumeCode() }
                            .buttonStyle(.borderedProminent).disabled(busy)
                        Text("ZeuxVC will check privately with you that a company code is still valid before asking the customer to read it.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    Text("Live transcript").font(.headline)
                    Text("Live text follows this phone’s audio playback. Reconnecting may omit words heard before the connection resumed.").font(.footnote).foregroundStyle(.secondary)
                    ForEach(Array((current.mode == "phone" && !current.terminal ? liveAudio.transcript : current.history).enumerated()), id: \.offset) { _, line in
                        VStack(alignment: .leading) {
                            Text(line.role == "customer" ? "Customer" : "Zuzcall").font(.caption.bold())
                            Text(line.text).textSelection(.enabled)
                        }.padding(10).frame(maxWidth: .infinity, alignment: .leading).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
                    }
                    if current.mode == "practice" && !current.terminal {
                        TextField("Pretend you are the customer: what do they say?", text: $clientWords, axis: .vertical).lineLimit(2...5).textFieldStyle(.roundedBorder)
                        Button("Try customer reply") { customerTurn() }.buttonStyle(.bordered)
                            .disabled(busy || clientWords.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || clientWords.unicodeScalars.count > 2000)
                    }
                    if current.mode == "practice" { Button("Stop voice now", role: .destructive) { practiceVoice.stop() } }
                    if !current.terminal {
                        Button(current.mode == "practice" ? "End practice" : "End internet call", role: .destructive) { stopCall() }
                            .buttonStyle(.bordered)
                    } else {
                        Text("Review what was agreed. A call ending does not itself mean the mission succeeded.").font(.footnote)
                        Button("Prepare a new mission") { practiceVoice.stop(); call = nil; requestID = UUID().uuidString; failure = ""; lastPlayedVersion = 0 }
                    }
                    if current.mode == "phone" { Text("Keep Zuzcall open to see private questions. You may switch out to send a link, then return. Calls can last up to 60 minutes. Return to this screen within 10 minutes to keep owner control connected.").font(.footnote) }
                }
                if busy { ProgressView("Working…") }
                if !failure.isEmpty {
                    Text(failure).foregroundStyle(.red)
                    if call?.mode == "phone" && call?.terminal == false { Button("Reconnect call monitor") { failure = ""; monitorRetry += 1 } }
                }
                if let error = practiceVoice.error { Text(error).foregroundStyle(.red) }
            }.padding()
        }.navigationTitle("Customer mission")
        .confirmationDialog("Call \(destination) using \(readiness?.caller_number ?? "your verified number")?", isPresented: $confirmDial, titleVisibility: .visible) {
            Button("Place this internet call") { begin("phone") }
            Button("Cancel", role: .cancel) {}
        } message: { Text("The customer will hear the selected voice follow this mission. Calling-provider and AI usage charges apply.") }
        .task {
            do {
                readiness = try await api.request("status")
                let current: MissionCurrent = try await api.request("current")
                if let restored = current.call { call = restored }
            } catch { failure = error.localizedDescription }
        }
        .task(id: (call?.id ?? "") + String(monitorRetry)) {
            guard let current = call, current.mode == "phone" else { return }
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .milliseconds(400)); try Task.checkCancellation()
                    let updated: MissionSnapshot = try await api.request(current.id)
                    if call?.id == updated.id && (call?.version ?? 0) <= updated.version { call = updated }
                    if updated.terminal { break }
                } catch {
                    if Task.isCancelled { break }
                    failure = "Call status connection interrupted. Reconnecting… Do not start another call."
                    try? await Task.sleep(for: .seconds(1))
                }
            }
        }
        .task(id: "audio-" + (call?.id ?? "") + String(call?.terminal ?? true) + String(listenLive) + String(scenePhase == .active) + String(monitorRetry)) {
            guard let current = call, current.mode == "phone", !current.terminal, listenLive, scenePhase == .active else { liveAudio.stop(); return }
            while !Task.isCancelled {
                await liveAudio.listen(endpoint: endpoint, token: RelayCredential.read(), callID: current.id)
                if Task.isCancelled { break }
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .navigationBarBackButtonHidden(call?.mode == "phone" && call?.terminal == false)
        .onChange(of: scenePhase) { _, phase in if phase != .active { liveAudio.stop(); practiceVoice.stop() } }
        .onChange(of: listenLive) { _, enabled in if !enabled { liveAudio.stop() } }
        .onDisappear {
            liveAudio.stop()
            practiceVoice.stop()
            if let current = call, current.mode == "practice", !current.terminal {
                Task { let _: MissionSnapshot? = try? await api.request(current.id + "/stop", body: [:]) }
            }
        }
    }
    private var validDestination: Bool { destination.range(of: "^\\+[1-9][0-9]{7,14}$", options: .regularExpression) != nil }
    private func statusTitle(_ value: String) -> String {
        ["closing":"Closing the conversation", "active":"Conversation active", "connecting":"Connecting", "ringing":"Ringing", "checking":"Checking with you", "needs_owner":"Your answer is needed", "waiting_for_send":"Waiting for you to send it", "ending":"Ending the call…", "ended":"Ended — review the outcome", "failed":"Call did not connect", "uncertain":"Check the calling provider", "stop_failed":"Disconnection not confirmed", "ended_unconfirmed":"Waiting for call-end confirmation"][value] ?? value
    }
    private func apply(_ updated: MissionSnapshot) {
        if let current = call, current.id == updated.id, current.version > updated.version { return }
        call = updated
        if updated.mode == "practice", practiceAudio, updated.spoken_version > lastPlayedVersion, !updated.last_spoken.isEmpty {
            lastPlayedVersion = updated.spoken_version
            practiceVoice.speak(updated.last_spoken, options: VoiceOptions(endpoint: endpoint, token: RelayCredential.read(), onlineVoice: updated.voice, brief: String(mission.prefix(3500))), preview: true)
        }
    }
    private func begin(_ mode: String) {
        guard canStart, !busy else { return }
        busy = true; failure = ""; practiceVoice.stop()
        let readbackForCall = supportCodeReadback
        let declineReplyForCall = readbackForCall ? codeDeclineReply.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        Task { do {
            let snapshot: MissionSnapshot = try await api.request(body: ["client_request_id":requestID,"mode":mode,"voice":voice,"mission":mission,"opening":opening,"destination":destination,"support_code_readback":readbackForCall,"code_decline_reply":declineReplyForCall])
            apply(snapshot)
            supportCodeReadback = false
        } catch { failure = error.localizedDescription }; busy = false }
    }
    private func customerTurn() {
        guard let current = call else { return }; busy = true; failure = ""; practiceVoice.stop()
        let text = clientWords
        Task { do { let updated: MissionSnapshot = try await api.request(current.id + "/turn", body: ["text":text]); clientWords = ""; apply(updated) }
            catch { failure = error.localizedDescription }; busy = false }
    }
    private func ownerAction(_ body: [String: Any]) {
        guard let current = call else { return }; busy = true; failure = ""; practiceVoice.stop()
        Task { do { let updated: MissionSnapshot = try await api.request(current.id + "/owner", body: body); ownerAnswer = ""; deliveryNote = ""; apply(updated) }
            catch { failure = error.localizedDescription }; busy = false }
    }
    private func cancelCode() {
        guard let current = call else { return }; busy = true; failure = ""; practiceVoice.stop()
        Task { do { let updated: MissionSnapshot = try await api.request(current.id + "/cancel-code", body: [:]); apply(updated) }
            catch { failure = error.localizedDescription }; busy = false }
    }
    private func resumeCode() {
        guard let current = call else { return }; busy = true; failure = ""; practiceVoice.stop()
        Task { do { let updated: MissionSnapshot = try await api.request(current.id + "/resume-code", body: [:]); apply(updated) }
            catch { failure = error.localizedDescription }; busy = false }
    }
    private func stopCall() {
        guard let current = call else { return }; liveAudio.stop(); practiceVoice.stop(); failure = ""
        Task { do { let updated: MissionSnapshot = try await api.request(current.id + "/stop", body: [:]); call = updated }
            catch { failure = error.localizedDescription } }
    }
}

@MainActor
private final class MissionAudioMonitor: ObservableObject {
    @Published var status = "Audio monitor off"
    @Published var transcript: [MissionLine] = []
    private var transcriptCallID: String?
    private var playedFrames = [0, 0]
    private var pendingText: [(Int, Int, String)] = []
    private func releaseText() {
        var remaining: [(Int, Int, String)] = []
        for (speaker, target, text) in pendingText {
            guard playedFrames[speaker] >= target else { remaining.append((speaker, target, text)); continue }
            let role = speaker == 0 ? "customer" : "assistant"
            if let last = transcript.last, last.role == role {
                transcript[transcript.count - 1] = MissionLine(role: role, text: last.text + text)
            } else { transcript.append(MissionLine(role: role, text: text)) }
        }
        pendingText = remaining
        if transcript.count > 24 { transcript.removeFirst(transcript.count - 24) }
    }
    private var engine: AVAudioEngine?
    private var players: [AVAudioPlayerNode] = []
    private let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
    private var queued = [0, 0]
    private var generation = [UUID(), UUID()]
    private var network: URLSession?
    func stop() {
        generation = [UUID(), UUID()]; network?.invalidateAndCancel(); network = nil
        players.forEach { $0.stop() }; engine?.stop(); engine = nil; players = []; queued = [0, 0]
        status = "Audio monitor off"
    }
    private func play(_ data: Data, speaker: String, frameEnd: Int?) throws {
        let i = speaker == "customer" ? 0 : 1
        let frames = data.count / 2
        guard frames > 0, data.count % 2 == 0, frames <= 48000 else { throw URLError(.cannotDecodeContentData) }
        if engine == nil {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
            let e = AVAudioEngine(); let nodes = [AVAudioPlayerNode(), AVAudioPlayerNode()]
            for n in nodes { e.attach(n); e.connect(n, to: e.mainMixerNode, format: format) }
            try e.start(); nodes.forEach { $0.play() }; engine = e; players = nodes
        }
        // Provider audio can arrive faster than playback. Preserve complete phrases.
        // A one-second queue reset cut off words every time a burst arrived.
        guard queued[i] + frames <= 24000 * 12 else { throw URLError(.dataLengthExceedsMaximum) }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)), let channel = buffer.floatChannelData?[0] else { throw URLError(.cannotDecodeContentData) }
        buffer.frameLength = AVAudioFrameCount(frames)
        data.withUnsafeBytes { (b: UnsafeRawBufferPointer) in
            for j in 0..<frames { channel[j] = Float(Int16(littleEndian: b.loadUnaligned(fromByteOffset: j * 2, as: Int16.self))) / 32768 }
        }
        queued[i] += frames; let g = generation[i]
        players[i].scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in guard let self, self.generation[i] == g else { return }; self.queued[i] = max(0, self.queued[i] - frames); self.playedFrames[i] = max(self.playedFrames[i], frameEnd ?? (self.playedFrames[i] + frames)); self.releaseText() }
        }
        status = "Listening live · client and Zuzcall"
    }
    func listen(endpoint: String, token: String, callID: String) async {
        if transcriptCallID != callID { transcript = []; transcriptCallID = callID }
        stop(); pendingText = []; status = "Connecting live audio…"
        guard let base = URL(string: endpoint), base.scheme == "https", base.host != nil, base.user == nil, base.password == nil, base.query == nil, base.fragment == nil, token.count >= 32 else { status = "Audio monitor setup is invalid"; return }
        let url = base.deletingLastPathComponent().appendingPathComponent("missions").appendingPathComponent(callID).appendingPathComponent("monitor")
        var request = URLRequest(url: url); request.timeoutInterval = 660
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let config = URLSessionConfiguration.ephemeral; config.urlCache = nil; config.httpCookieStorage = nil
        let session = URLSession(configuration: config, delegate: MissionNoRedirects(), delegateQueue: nil); network = session
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { throw URLError(.badServerResponse) }
            // Iterate complete transport lines. Awaiting every audio byte on the
            // main actor starved playback and UI updates under a live PCM stream.
            for try await line in bytes.lines {
                try Task.checkCancellation()
                guard network === session else { throw CancellationError() }
                guard line.utf8.count <= 140000,
                      let data = line.data(using: .utf8),
                      let event = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = event["type"] as? String else { throw URLError(.cannotDecodeContentData) }
                if type == "ended" { stop(); return }
                if type == "ready" {
                    pendingText = []
                    let frames = event["frames"] as? [String: Int] ?? [:]
                    playedFrames = [frames["customer"] ?? 0, frames["assistant"] ?? 0]
                    status = "Connected · waiting for call audio"
                }
                if type == "transcript", let speaker = event["speaker"] as? String,
                   let text = event["text"] as? String, let target = event["frame_end"] as? Int {
                    let i = speaker == "customer" ? 0 : 1
                    pendingText.append((i, max(target, 1), text))
                    releaseText()
                }
                if type == "audio", let speaker = event["speaker"] as? String,
                   ["customer", "assistant"].contains(speaker),
                   let encoded = event["audio"] as? String, let audio = Data(base64Encoded: encoded) {
                    try play(audio, speaker: speaker, frameEnd: event["frame_end"] as? Int)
                }
            }
            guard network === session else { return }
            if !Task.isCancelled { stop(); status = "Live audio disconnected · reconnecting…" }
        } catch {
            guard network === session else { return }
            let cancelled = Task.isCancelled; stop()
            if !cancelled { status = "Live audio unavailable · reconnecting…" }
        }
    }
}
