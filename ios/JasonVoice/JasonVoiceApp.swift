import UniformTypeIdentifiers
import SwiftUI
import CallKit
import AVFAudio
import AVFoundation
import Security
import VisionKit

@main
struct ZuzcallApp: App {
    var body: some Scene { WindowGroup { ZuzcallHome() } }
}

struct VoiceOptions {
    var endpoint: String
    var token: String
    var onlineVoice: String
    var brief: String = ""
}

enum QuickPhraseAudio {
    static let phrases = ["By the way, how are you today?", "Please hold while I check.",
                          "Thank you for your patience.", "Could you repeat that, please?",
                          "I'll send you the details in writing."]

    static func url(text: String, voice: String) -> URL? {
        guard ["cedar", "marin"].contains(voice), let index = phrases.firstIndex(of: text) else { return nil }
        return Bundle.main.url(forResource: "\(voice)-\(index)", withExtension: "wav", subdirectory: "QuickPhraseAudio")
    }
}

enum RelayCredential {
    private static let service = "com.jasonvoice.relay"
    static func read() -> String {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service, kSecAttrAccount as String: "access",
            kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return "" }
        return String(data: data, encoding: .utf8) ?? ""
    }
    static func save(_ token: String) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service, kSecAttrAccount as String: "access"]
        let result: OSStatus
        if token.isEmpty {
            result = SecItemDelete(query as CFDictionary)
        } else {
            let data = Data(token.utf8)
            let update = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            if update == errSecItemNotFound {
                var item = query
                item[kSecValueData as String] = data
                item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                result = SecItemAdd(item as CFDictionary, nil)
            } else { result = update }
        }
        guard result == errSecSuccess || (token.isEmpty && result == errSecItemNotFound) else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(result))
        }
    }
}

enum DeviceProvisioning {
    private struct Pairing: Decodable { let endpoint: String; let token: String }
    static func consume() throws {
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("jasonvoice-setup.json")
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        let data = try Data(contentsOf: file)
        let setup = try JSONDecoder().decode(Pairing.self, from: data)
        guard let url = URL(string: setup.endpoint), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              setup.token.count >= 32, setup.token.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else {
            throw URLError(.badURL)
        }
        #if !targetEnvironment(simulator)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: file.path)
        #endif
        try RelayCredential.save(setup.token)
        UserDefaults.standard.set(setup.endpoint, forKey: "relayURL")
        try FileManager.default.removeItem(at: file)
    }
}

@MainActor
final class StreamingPCMPlayer {
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
    private var generation = UUID()
    private var pendingFrames: AVAudioFrameCount = 0
    private var pendingBuffers = 0
    private(set) var hasStarted = false

    init() {
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
    }

    func append(_ pcm: Data) throws {
        let count = AVAudioFrameCount(pcm.count / 2)
        guard count > 0, pendingFrames + count <= 24000 * 12,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count),
              let channel = buffer.floatChannelData?[0] else { throw VoiceRelayError.unavailable }
        buffer.frameLength = count
        pcm.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for i in 0..<Int(count) {
                let sample = Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
                channel[i] = Float(sample) / 32768
            }
        }
        let current = generation
        pendingFrames += count; pendingBuffers += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == current else { return }
                self.pendingFrames -= count; self.pendingBuffers -= 1
            }
        }
        // A short jitter buffer avoids a click or gap at the start of every network packet.
        if pendingFrames >= 2400 { try start() }
    }

    private func start() throws {
        guard !hasStarted else { return }
        try engine.start(); node.play(); hasStarted = true
    }

    func drain() async throws {
        if pendingBuffers > 0 { try start() }
        let current = generation
        let deadline = Date().addingTimeInterval(Double(pendingFrames) / 24000 + 3)
        while pendingBuffers > 0 {
            try Task.checkCancellation()
            guard generation == current else { throw CancellationError() }
            guard Date() < deadline else { throw VoiceRelayError.unavailable }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func stop() {
        generation = UUID(); node.stop(); engine.stop(); engine.reset()
        pendingFrames = 0; pendingBuffers = 0; hasStarted = false
    }
}

@MainActor
final class SpeechController: ObservableObject {
    private var player: AVAudioPlayer?
    private var streamPlayer: StreamingPCMPlayer?
    private var streamTask: Task<Void, Never>?
    private var streamTicket = UUID()
    private let delivery = SpeechDelivery()
    private let preparation = SpeechPreparation()
    private var enabling = false
    var foreground = true
    @Published var automaticCallAudio = UserDefaults.standard.object(forKey: "automaticCallAudio") as? Bool ?? true {
        didSet { UserDefaults.standard.set(automaticCallAudio, forKey: "automaticCallAudio") }
    }
    @Published var enabled = false
    @Published var status = "Call audio is off"
    @Published var loading = false
    @Published var error: String?
    @Published var preparationStatus = ""

    init() {
        preparation.onStateChange = { [weak self] state in
            switch state {
            case .idle: self?.preparationStatus = ""
            case .preparing: self?.preparationStatus = "Preparing silently · speaks only when you tap"
            case .ready: self?.preparationStatus = "Voice ready · tap Speak"
            }
        }
    }

    private func preparationKey(_ text: String, _ options: VoiceOptions) -> [String] {
        [text, options.endpoint, options.token, options.onlineVoice, options.brief]
    }

    func cancelPreparation() { preparation.cancel() }

    func prepare(_ text: String, options: VoiceOptions) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.unicodeScalars.count <= 2000, options.token.count >= 32,
              QuickPhraseAudio.url(text: text, voice: options.onlineVoice) == nil else {
            preparation.cancel(); return
        }
        preparation.prepare(key: preparationKey(text, options)) {
            try await VoiceRelayClient().speech(text: text, endpoint: options.endpoint,
                                                token: options.token, voice: options.onlineVoice, brief: options.brief)
        }
    }

    func enableAutomatically() async {
        guard automaticCallAudio, foreground, !enabled, !enabling else { return }
        let permission = AVAudioApplication.shared.microphoneInjectionPermission
        guard permission == .granted || permission == .undetermined else {
            status = "Allow call audio once to enable it automatically"
            return
        }
        await enable()
    }

    func enable() async {
        guard !enabling else { return }
        error = nil
        enabling = true
        defer { enabling = false }
        guard AVAudioApplication.shared.microphoneInjectionPermission != .serviceDisabled else {
            error = "First turn on Settings → Accessibility → Audio & Visual → Add Audio in Calls, then return here."
            return
        }
        let permission = await AVAudioApplication.requestMicrophoneInjectionPermission()
        guard permission == .granted else {
            error = "In Settings → Accessibility → Audio & Visual → Add Audio in Calls, enable the service and allow Zuzcall."
            return
        }
        do {
            stop()
            try configureAudio()
            try AVAudioSession.sharedInstance().setPreferredMicrophoneInjectionMode(.spokenAudio)
            enabled = true
            status = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
                ? "Call audio available" : "Call audio requested · waiting for a supported call"
        } catch { self.error = error.localizedDescription }
    }

    func disable() {
        stop()
        do {
            try AVAudioSession.sharedInstance().setPreferredMicrophoneInjectionMode(.none)
            enabled = false
            status = "Call audio is off"
        } catch { self.error = error.localizedDescription }
    }

    private func configureAudio() throws {
        try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.mixWithOthers])
        try AVAudioSession.sharedInstance().setActive(true)
    }

    func speak(_ text: String, options: VoiceOptions, preview: Bool = false) {
        guard preview || enabled else {
            error = "Allow call audio first."
            return
        }
        if preview && AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable {
            error = "End the call before previewing your voice."
            return
        }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard text.unicodeScalars.count <= 2000 else { error = "Send up to 2,000 characters at a time."; return }
        stop(cancelPreparation: false)
        do { try configureAudio() } catch { self.error = error.localizedDescription; return }
        // Fixed phrases are already rendered and checked with GPT-Live-1.1.
        // Play locally on tap, including the approved waiting phrase, without a network request.
        if let clip = QuickPhraseAudio.url(text: text, voice: options.onlineVoice) {
            do {
                let audio = try AVAudioPlayer(contentsOf: clip)
                player = audio
                guard audio.play() else { throw URLError(.cannotDecodeContentData) }
            } catch { self.error = "This quick phrase could not play. Please try again." }
            return
        }
        guard let url = URL(string: options.endpoint), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              options.token.count >= 32 else {
            error = "In Profile, enter your HTTPS voice relay URL and save its access token. Never enter an OpenAI API key in this app."
            return
        }
        loading = true
        let prepared = preparation.takeReady(key: preparationKey(text, options))
        guard let prepared else {
            startStreaming(text: text, options: options)
            return
        }
        delivery.submit(operation: {
            return try await withTaskCancellationHandler(operation: {
                try await prepared.value
            }, onCancel: { prepared.cancel() })
        }, deliver: { [weak self] data in
            guard let self else { return }
            let audio = try AVAudioPlayer(data: data)
            self.player = audio
            guard audio.play() else { throw URLError(.cannotDecodeContentData) }
        }, finish: { [weak self] error in
            self?.loading = false
            if let error {
                self?.error = (error as? VoiceRelayError)?.errorDescription
                    ?? "Your voice could not play. Check your connection and voice setup, then tap Speak to try again."
            }
        })
    }

    private func startStreaming(text: String, options: VoiceOptions) {
        let current = streamTicket
        streamTask = Task { [weak self] in
            guard let self else { return }
            let output = StreamingPCMPlayer()
            self.streamPlayer = output
            do {
                try await VoiceRelayClient().streamSpeech(text: text, endpoint: options.endpoint,
                    token: options.token, voice: options.onlineVoice, brief: options.brief) { [weak self] pcm in
                        guard let self, self.streamTicket == current, !Task.isCancelled else { throw CancellationError() }
                        try output.append(pcm)
                        if output.hasStarted { self.loading = false }
                    }
                try await output.drain()
                guard self.streamTicket == current, !Task.isCancelled else { return }
                output.stop(); self.streamPlayer = nil; self.streamTask = nil; self.loading = false
            } catch {
                output.stop()
                guard self.streamTicket == current, !Task.isCancelled else { return }
                self.streamPlayer = nil; self.streamTask = nil; self.loading = false
                self.error = (error as? VoiceRelayError)?.errorDescription
                    ?? "Speech stopped. Check your connection, then tap Speak to try again."
            }
        }
    }

    var isSpeaking: Bool { loading || streamTask != nil || player?.isPlaying == true }

    func stop(cancelPreparation: Bool = true) {
        streamTicket = UUID(); streamTask?.cancel(); streamTask = nil
        streamPlayer?.stop(); streamPlayer = nil
        if cancelPreparation { preparation.cancel() }
        delivery.cancel()
        loading = false
        player?.stop()
        player = nil
    }

    func observeCalls() async {
        for await _ in NotificationCenter.default.notifications(named: AVAudioSession.microphoneInjectionCapabilitiesChangeNotification) {
            let available = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
            if available {
                await enableAutomatically()
                status = enabled ? "Call audio available" : "Call detected · allow call audio"
            } else {
                disable()
                status = automaticCallAudio ? "Call ended · audio will enable for the next call" : "Call audio is off"
            }
        }
    }

    func observeInterruptions() async {
        for await note in NotificationCenter.default.notifications(named: AVAudioSession.interruptionNotification) {
            if let kind = AVAudioSession.InterruptionType(rawValue: note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ?? 0), kind == .ended {
                await enableAutomatically()
            } else { disable() }
        }
    }
}

@MainActor
final class DraftController: ObservableObject {
    @Published var message = ""
    @Published var question = ""
    @Published var failure = ""
    @Published var loading = false
    private let delivery = SpeechDelivery()
    func cancel(clear: Bool = true) {
        delivery.cancel(); loading = false
        if clear { message = ""; question = ""; failure = "" }
    }
    func polish(_ text: String, brief: String, recent: [String], options: VoiceOptions) {
        cancel(); loading = true
        delivery.submit(operation: {
            let proposal = try await VoiceRelayClient().polish(text: text, brief: brief, recent: recent,
                endpoint: options.endpoint, token: options.token)
            return try JSONEncoder().encode(proposal)
        }, deliver: { [weak self] data in
            let proposal = try JSONDecoder().decode(DraftProposal.self, from: data)
            self?.message = proposal.needs_clarification ? "" : proposal.message
            self?.question = proposal.needs_clarification ? proposal.question : ""
        }, finish: { [weak self] error in
            self?.loading = false
            if error != nil { self?.failure = "Could not improve the wording. Your original words are unchanged; you can edit or speak them as typed." }
        })
    }
}

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var speech = SpeechController()
    @StateObject private var drafting = DraftController()
    @AppStorage("businessName") private var name = "Jason Naim"
    @AppStorage("businessRole") private var role = "Sales contractor"
    @AppStorage("businessCompany") private var company = ""
    @AppStorage("relayURL") private var relayURL = ""
    @AppStorage("onlineVoice") private var onlineVoice = "cedar"
    @AppStorage("businessContext") private var businessContext = ""
    @AppStorage("openingScript") private var openingScript = ""
    @State private var relayToken = RelayCredential.read()
    @State private var credentialStatus = ""
    @State private var message = ""
    @State private var number = ""
    @State private var settings = false
    @AppStorage("waitingPhraseEnabled") private var waitingPhraseEnabled = true
    @AppStorage("prepareWhileTypingStreaming") private var prepareWhileTyping = false
    @State private var waitingGate = WaitingPhraseGate()
    @State private var waitingTask: Task<Void, Never>?
    @State private var recentApproved: [String] = []
    private let phrases = QuickPhraseAudio.phrases + conversationalPhrases

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Your words. Your voice.").font(.largeTitle.bold())
                        Text("Type, review, then speak. You control every message.").foregroundStyle(.secondary)
                    }
                    NavigationLink(destination: MissionCallView(endpoint: relayURL)) {
                        Label("Customer mission calls", systemImage: "phone.fill")
                    }.buttonStyle(.borderedProminent)
                    Label(speech.status, systemImage: "phone.waveform").font(.subheadline)
                    Button { settings = true } label: {
                        Label(businessContext.isEmpty ? "Add a call brief" : "Review call brief", systemImage: "doc.text")
                    }
                    Text(businessContext.isEmpty ? "Before calling, explain who the client is, why you are calling, and the facts Zuzcall may use." : "Your call brief guides the wording and the tone of your voice. It is never spoken by itself.")
                        .font(.footnote).foregroundStyle(.secondary)
                    HStack {
                        TextField("Client phone number", text: $number).keyboardType(.phonePad)
                        Button("Call", systemImage: "phone.fill") { dial() }
                            .disabled(number.filter({ $0.isNumber }).isEmpty)
                    }.padding().background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
                    Text("Start a regular phone call, then return here. Your carrier handles the call and caller ID.")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button(speech.enabled ? "Turn off call audio" : "Enable call audio") {
                        if speech.enabled { speech.automaticCallAudio = false; speech.disable() }
                        else { speech.automaticCallAudio = true; Task { await speech.enable() } }
                    }.buttonStyle(.borderedProminent)
                    VStack(alignment: .leading) {
                        Text("What would you like to say?").font(.headline)
                        Text(prepareWhileTyping ? "Voice prepares online when you pause typing. Nothing plays until you tap Speak, except your enabled waiting phrase." : "Tap Speak to stream your words as the voice is generated.")
                            .font(.footnote).foregroundStyle(.secondary)
                        TextEditor(text: $message).frame(minHeight: 150).padding(8)
                            .background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
                            .accessibilityLabel("Message to speak")
                        SentenceSuggestions(draft: $message)
                        Button("Improve wording", systemImage: "text.badge.checkmark") {
                            drafting.polish(message, brief: callBrief, recent: recentApproved, options: options)
                        }.buttonStyle(.borderedProminent)
                            .disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || drafting.loading || callBrief.unicodeScalars.count > 4000)
                        HStack {
                            Button("Speak as typed", systemImage: "speaker.wave.2.fill") { say(message, clearDraft: true) }
                                .buttonStyle(.bordered)
                                .disabled(!speech.enabled || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || callBrief.unicodeScalars.count > 4000)
                            Button("Stop", systemImage: "stop.fill") { stopEverything() }.buttonStyle(.bordered)
                            Button("New message") { newMessage() }
                        }.controlSize(.regular)
                        if callBrief.unicodeScalars.count > 4000 {
                            Text("Shorten the call brief in Profile before speaking or improving wording.").font(.footnote)
                        }
                        if drafting.loading { ProgressView("Improving your wording…") }
                        if !drafting.question.isEmpty {
                            Label(drafting.question, systemImage: "questionmark.bubble")
                            Text("Add the missing detail above, then improve the wording again. This question is only for you; it is not spoken.").font(.footnote).foregroundStyle(.secondary)
                        }
                        if !drafting.failure.isEmpty { Text(drafting.failure).font(.footnote).foregroundStyle(.secondary) }
                        if !drafting.message.isEmpty {
                            Text("Review before speaking").font(.headline)
                            TextEditor(text: $drafting.message).frame(minHeight: 110).padding(8)
                                .background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
                                .accessibilityLabel("Reviewed message")
                            Button(speech.enabled ? "Speak reviewed message" : "Preview reviewed message", systemImage: "speaker.wave.2.fill") {
                                if speech.enabled { say(drafting.message, clearDraft: true) }
                                else { speech.speak(drafting.message, options: options, preview: true) }
                            }.buttonStyle(.borderedProminent).disabled(callBrief.unicodeScalars.count > 4000)
                        }
                    }
                    if speech.loading { ProgressView("Connecting your voice… Tap Stop to cancel.") }
                    else if !speech.preparationStatus.isEmpty {
                        Text(speech.preparationStatus).font(.footnote).foregroundStyle(.secondary)
                    }
                    Text("Quick phrases · tap to speak").font(.headline)
                    Text("Your introduction").font(.headline)
                    TextField("Write exactly how you want to introduce yourself", text: $openingScript, axis: .vertical)
                        .lineLimit(2...6).textFieldStyle(.roundedBorder)
                    Button("Speak my introduction") { say(openingScript) }
                        .disabled(!speech.enabled || openingScript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || openingScript.unicodeScalars.count > 2000 || callBrief.unicodeScalars.count > 4000)
                    ForEach(phrases, id: \.self) { phrase in
                        Button { say(phrase) } label: {
                            HStack { Text(phrase); Spacer(); Image(systemName: "speaker.wave.2") }.padding()
                        }.background(.quaternary, in: RoundedRectangle(cornerRadius: 14)).disabled(!speech.enabled)
                    }
                    Text("GPT-Live-1.1 · Quick phrases play from prepared audio on your phone. New typed messages stream as the voice is generated and need internet. One waiting phrase may play after six seconds of typing during an enabled call. No caller listening or recording. New speech uses your call brief silently for context. Improve wording uses it to help phrase your message. Streaming follows your sent text, with transcript checks during playback. Stop clears queued audio. Keep the call microphone unmuted.")
                        .font(.footnote).foregroundStyle(.secondary)
                }.padding()
            }
            .navigationTitle("Zuzcall").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Profile", systemImage: "person.crop.circle") { settings = true } }
            .sheet(isPresented: $settings) {
                NavigationStack {
                    Form {
                        Section("Business profile") {
                            TextField("Name", text: $name)
                            TextField("Role", text: $role)
                            TextField("Business / company", text: $company)
                            Text("Your introduction").font(.headline)
                            TextField("Your own opening words, exactly as you want them spoken", text: $openingScript, axis: .vertical).lineLimit(3...7)
                            Text("You write the introduction. Zuzcall says these words only when you tap Speak my introduction.").font(.footnote)
                            Text("Call brief").font(.headline)
                            TextField("Client, reason for the call, known prices/dates, and limits on what may be promised", text: $businessContext, axis: .vertical)
                                .lineLimit(4...10)
                            Text("\(businessContext.unicodeScalars.count) / 3,500 brief characters").font(.caption).foregroundStyle(.secondary)
                            Text("Explain the job to Zuzcall before the call. The brief guides wording, pronunciation and tone. It is sent with new speech and Improve wording, never read aloud by itself. Review suggested replies before speaking; Zuzcall must not invent business facts or commitments.").font(.footnote)
                        }
                        Section("Call audio") {
                            Toggle("Enable call audio automatically", isOn: $speech.automaticCallAudio)
                            Text("After you grant iPhone permission once, Zuzcall enables call audio when opened or when a supported call becomes available. This never starts a call or speaks your introduction automatically.").font(.footnote)
                        }
                        Section("While you type") {
                            Toggle("Prepare voice while typing", isOn: $prepareWhileTyping)
                            Text("Sends paused typed text, edited suggestions and the call brief to your voice relay and OpenAI before you tap Speak. Audio stays in memory and plays only after your tap. Changes and Stop discard it. Uses API credit for preparation, including text you later edit.").font(.footnote)
                            Toggle("One waiting phrase after six seconds of typing", isOn: $waitingPhraseEnabled)
                            Text("During an enabled call, Zuzcall may say ‘Please hold while I check.’ once per message, at most once every 30 seconds. It cannot hear when the client is talking. Stop cancels it.").font(.footnote)
                        }
                        Section("GPT-Live-1.1 voice") {
                            Picker("Voice", selection: $onlineVoice) {
                                Text("Man").tag("cedar")
                                Text("Woman").tag("marin")
                            }.pickerStyle(.segmented)
                            Text("New text uses your relay and OpenAI. With preparation enabled it is sent while you type; otherwise it is sent on Speak or Preview. An internet connection and separately billed API service are required.").font(.footnote)
                            DisclosureGroup("Connection settings") {
                            TextField("HTTPS relay URL ending in /speech", text: $relayURL)
                                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                            SecureField("Relay access token (not OpenAI key)", text: $relayToken)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                            Button("Save relay token securely") {
                                do { try RelayCredential.save(relayToken); credentialStatus = "Token saved in this iPhone's Keychain." }
                                catch { credentialStatus = "Could not save token. Try again." }
                            }
                            if !credentialStatus.isEmpty { Text(credentialStatus).font(.footnote) }


                            }
                        }
                        Section("Try your voice before calling") {
                            Button("Preview voice on this iPhone") {
                                speech.speak(openingScript, options: options, preview: true)
                            }.disabled(openingScript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || openingScript.unicodeScalars.count > 2000 || callBrief.unicodeScalars.count > 4000)
                            Button("Stop preview") { speech.stop() }
                        }
                        Section("First-time setup") {
                            Text("Requires iOS 18.2 or later. Open Settings → Accessibility → Audio & Visual → Add Audio in Calls. Enable the service, then return and allow Zuzcall once. Call audio then enables automatically.")
                            Text("Test with a trusted person before a business call. Audio routing must be checked on a physical iPhone.")
                        }
                    }.navigationTitle("Profile & setup")
                        .toolbar { Button("Done") { settings = false } }
                }
            }
            .alert("Call audio", isPresented: Binding(get: { speech.error != nil }, set: { if !$0 { speech.error = nil } })) {
                Button("OK") { speech.error = nil }
            } message: { Text(speech.error ?? "") }
            .task {
                do {
                    try DeviceProvisioning.consume()
                    relayToken = RelayCredential.read()
                } catch { speech.error = "Phone setup could not finish. Check the relay settings in Profile." }
                if !["cedar", "marin"].contains(onlineVoice) { onlineVoice = "cedar" }
                speech.foreground = scenePhase == .active
                await speech.enableAutomatically()
                await speech.observeCalls()
            }
            .task { await speech.observeInterruptions() }
            .onChange(of: onlineVoice) { _, _ in stopEverything() }
            .onChange(of: businessContext) { _, _ in drafting.cancel(); speech.cancelPreparation() }
            .onChange(of: name) { _, _ in drafting.cancel() }
            .onChange(of: role) { _, _ in drafting.cancel() }
            .onChange(of: company) { _, _ in drafting.cancel() }
            .onChange(of: message) { _, text in
                drafting.cancel(); scheduleWaitingPhrase(for: text); prepareCurrentMessage()
            }
            .onChange(of: drafting.message) { _, _ in prepareCurrentMessage() }
            .onChange(of: prepareWhileTyping) { _, _ in prepareCurrentMessage() }
            .onChange(of: settings) { _, open in
                if open { speech.cancelPreparation() } else { prepareCurrentMessage() }
            }
            .onChange(of: speech.enabled) { _, _ in cancelWaitingPhrase(); waitingGate.beginMessage() }
            .onChange(of: speech.automaticCallAudio) { _, enabled in
                if enabled { Task { await speech.enableAutomatically() } } else { speech.disable() }
            }
            .onChange(of: waitingPhraseEnabled) { _, _ in cancelWaitingPhrase() }
            .onChange(of: scenePhase) { _, phase in
                speech.foreground = phase == .active
                if phase != .active { stopEverything() }
                else { Task { await speech.enableAutomatically() } }
            }
        }
    }

    private var options: VoiceOptions {
        VoiceOptions(endpoint: relayURL, token: RelayCredential.read(), onlineVoice: onlineVoice, brief: callBrief)
    }

    private var callBrief: String { "Speaker: \(name). Role: \(role). Company: \(company).\nCall brief: \(businessContext)" }

    private func prepareCurrentMessage() {
        guard prepareWhileTyping, scenePhase == .active, !settings else { speech.cancelPreparation(); return }
        speech.prepare(drafting.message.isEmpty ? message : drafting.message, options: options)
    }

    private func say(_ text: String, clearDraft: Bool = false) {
        cancelWaitingPhrase(); waitingGate.suppress()
        speech.speak(text, options: options)
        if text.unicodeScalars.count <= 500 {
            recentApproved = Array((recentApproved + [text]).suffix(4))
        }
        if clearDraft { newMessage() }
    }

    private func newMessage() {
        cancelWaitingPhrase(); waitingGate.beginMessage(); drafting.cancel(); message = ""
    }

    private func stopEverything() {
        cancelWaitingPhrase(); waitingGate.suppress(); drafting.cancel(clear: false); speech.stop()
    }

    private func cancelWaitingPhrase() {
        waitingTask?.cancel(); waitingTask = nil
    }

    private func scheduleWaitingPhrase(for text: String) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            cancelWaitingPhrase(); return
        }
        // Start once after the first keystroke, rather than postponing on every edit.
        guard waitingTask == nil, !waitingGate.usedForMessage else { return }
        waitingTask = Task {
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            guard !Task.isCancelled else { return }
            waitingTask = nil
            guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                waitingGate.consume(enabled: waitingPhraseEnabled && speech.enabled,
                    activeCall: AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable,
                    appActive: scenePhase == .active, busy: speech.isSpeaking) else { return }
            speech.speak("Please hold while I check.", options: options)
        }
    }

    private func dial() {
        let clean = number.filter { $0.isNumber || $0 == "+" }
        guard let url = URL(string: "tel:\(clean)") else { return }
        UIApplication.shared.open(url)
    }
}

private struct ZuzcallHome: View {
    @AppStorage("hasAnsweredLiveCaptionsSetup") private var answeredCaptions = false
    @State private var askAboutCaptions = false
    @State private var showCaptionSteps = false
    @State private var business = false
    var body: some View {
        NavigationStack {
            List {
                Button { business = true } label: { Label("Business calling", systemImage: "phone") }
                NavigationLink { FamilyVoiceView() } label: { Label("Family voice", systemImage: "waveform") }
                Button { showCaptionSteps = true } label: {
                    Label("Set up Live Captions", systemImage: "captions.bubble")
                }
            }.navigationTitle("Zuzcall")
        }
        .onAppear { if !answeredCaptions { askAboutCaptions = true } }
        .alert("Use Live Captions for FaceTime?", isPresented: $askAboutCaptions) {
            Button("Allow setup") { answeredCaptions = true; showCaptionSteps = true }
            Button("Not now", role: .cancel) { answeredCaptions = true }
        } message: {
            Text("Read the other person’s words while you type. Zuzcall can show you where to turn on Apple’s Live Captions.")
        }
        .sheet(isPresented: $showCaptionSteps) {
            NavigationStack {
                List {
                    Section("On your iPhone") {
                        Text("1. Open the Settings app.")
                        Text("2. Tap Accessibility, then Live Captions.")
                        Text("3. Turn on Live Captions.")
                    }
                    Section("During FaceTime") {
                        Text("Return to Zuzcall and type your reply. Choose iPhone Audio in the floating captions window if prompted.")
                    }
                }
                .navigationTitle("Live Captions")
                .toolbar { Button("Done") { showCaptionSteps = false } }
            }
        }
        .fullScreenCover(isPresented: $business) {
            VStack(spacing: 0) {
                Button("Back to Zuzcall") { business = false }.padding(8)
                ContentView()
            }
        }
    }
}

private struct FamilyPair: Decodable {
    let host: String
    let token: String
    let cert: Data
}

private final class FamilyTrust: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
    let pair: FamilyPair
    init(_ pair: FamilyPair) { self.pair = pair }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.host.lowercased() == pair.host.lowercased(),
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              SecCertificateCopyData(leaf) as Data == pair.cert else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private let conversationalPhrases = ["Just hold on, please.", "Wait a moment, please.", "Um, one moment.", "Hello, can you hear me?"]

private struct SentenceSuggestions: View {
    @Binding var draft: String
    private let endings = ["I am sorry for not getting back to you sooner.", "I am sorry for not being clear.",
                           "I am sorry for the delay.", "I'll get back to you shortly.", "I need a moment to check.",
                           "Could you repeat that, please?", "Thank you for waiting."] + conversationalPhrases
    var body: some View {
        let prefix = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if prefix.count >= 2 {
            let matches = endings.filter { $0.lowercased().hasPrefix(prefix.lowercased()) && $0.count > prefix.count }
            ForEach(Array(matches.prefix(2)), id: \.self) { phrase in
                Button { draft = prefix + String(phrase.dropFirst(prefix.count)) } label: {
                    Label(String(phrase.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces), systemImage: "text.append")
                }.accessibilityLabel("Complete sentence: " + phrase)
            }
        }
    }
}

private final class FamilyCallState: NSObject, ObservableObject, CXCallObserverDelegate {
    private let observer = CXCallObserver()
    @Published private(set) var connected = false

    override init() {
        super.init()
        observer.setDelegate(self, queue: .main)
        refresh()
    }

    func refresh() {
        connected = observer.calls.contains { $0.hasConnected && !$0.hasEnded && !$0.isOnHold }
    }

    func callObserver(_ callObserver: CXCallObserver, callChanged call: CXCall) {
        refresh()
    }
}

private struct MacPairScanner: UIViewControllerRepresentable {
    let onScan: (String) -> Void
    let onUnavailable: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced, recognizesMultipleItems: false,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() }
        catch { DispatchQueue.main.async { onUnavailable() } }
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let scanner: MacPairScanner
        init(_ scanner: MacPairScanner) { self.scanner = scanner }

        func dataScanner(_ controller: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in addedItems {
                guard case .barcode(let barcode) = item,
                      let payload = barcode.payloadStringValue,
                      payload.hasPrefix("ZUZCALL1:") else { continue }
                controller.stopScanning()
                scanner.onScan(String(payload.dropFirst("ZUZCALL1:".count)))
                return
            }
        }
    }
}

private struct FamilyVoiceView: View {
    @Environment(\.scenePhase) private var phase
    @StateObject private var callAudio = SpeechController()
    @AppStorage("familyWaitingEnabled") private var waitingEnabled = true
    @AppStorage("familyWaitingLine") private var waitingLine = "Just hold on, please."
    @AppStorage("familyWaitingLine2") private var waitingLine2 = "Wait a moment, please."
    @State private var waitingTimer: Task<Void, Never>?
    @State private var waitingHasSpoken = false
    @State private var waitingPhraseIndex = 0
    @State private var waitingSuppressed = false
    @State private var preparingFiller = false
    @State private var completion = ""
    @State private var completionPrefix = ""
    private let pitch = -0.35
    private let airiness = 1.0
    @AppStorage("familyReferenceID") private var referenceID = ""
    @AppStorage("familyReferenceName") private var referenceName = ""
    @State private var showSetup = false
    @State private var pairingMac = false
    @State private var scanningMacPair = false
    @State private var macStatus = "Checking Mac connection…"
    @State private var importing = false
    @State private var words = ""
    @State private var sentMessages: [String] = []
    @AppStorage("familySavedPhrases") private var savedPhrasesData = "[]"
    @State private var newPhrase = ""
    @State private var status = ""
    @State private var player: AVAudioPlayer?
    @AppStorage("familyBackgroundEnabled") private var backgroundEnabled = true
    @StateObject private var familyCall = FamilyCallState()
    @State private var canInject = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
    @State private var backgroundData: Data?
    @State private var preparedVoice = ""
    @State private var manuallyMuted = false
    @AppStorage("familyBackgroundVolume") private var backgroundVolume = 0.3
    @AppStorage("familySpeechVolume") private var speechVolume = 1.0
    @State private var showingPhraseEditor = false
    @State private var preparedDraftText = ""
    @State private var preparedDraftStarted = false
    @State private var preparedDraftTask: Task<(String, Data, Float)?, Never>?
    @State private var backgroundPlayer: AVAudioPlayer?
    @State private var backgroundStatus = ""
    private var savedPhrases: [String] {
        (try? JSONDecoder().decode([String].self, from: Data(savedPhrasesData.utf8))) ?? []
    }
    private var inCall: Bool { familyCall.connected || canInject }
    private var callStatus: some View {
        Label(inCall ? "On call" : "Not on call", systemImage: inCall ? "phone.fill" : "phone")
            .font(.footnote)
            .foregroundStyle(.secondary)
    }
    private var backgroundKey: String {
        backgroundEnabled ? referenceID : ""
    }
    @State private var task: Task<Void, Never>?
    var body: some View {
        Group {
            if inCall || !showSetup {
                VStack(spacing: 0) {
                    callStatus
                    if !inCall { Text(macStatus).font(.footnote).foregroundStyle(.secondary) }
                    activeCallView
                }
            } else {
                Form {
            Section("Mac connection") {
                Text(macStatus)
                Button("Scan Mac pairing QR", systemImage: "qrcode.viewfinder") {
                    Task {
                        if DataScannerViewController.isSupported,
                           await AVCaptureDevice.requestAccess(for: .video),
                           DataScannerViewController.isAvailable {
                            scanningMacPair = true
                        } else {
                            macStatus = "Allow camera access in Settings to scan your Mac’s QR."
                        }
                    }
                }.disabled(pairingMac)
                Button("Check connection") { Task { await checkMacConnection() } }
            }
            Section("Call status") {
                callStatus
            }
            Section("Voice recording") {
                Text(referenceID.isEmpty ? "Choose a recording" : referenceName)
                Button("Upload voice recording") { importing = true }.disabled(task != nil)
                Text("Choose a recording you have permission to use, with one person speaking clearly from the start. Use at least 5 seconds, up to 12 MB.")
            }
            if !referenceID.isEmpty {
                Section("Recording background") {
                    Toggle("Automatically play background during calls", isOn: $backgroundEnabled)
                    if backgroundEnabled {
                        Text("Background volume")
                        Slider(value: $backgroundVolume, in: 0...1).accessibilityLabel("Background volume")
                        if !backgroundStatus.isEmpty { Text(backgroundStatus).font(.footnote) }
                    }
                }
            }
            Section("Conversation") {
                if sentMessages.isEmpty {
                    Text("Your spoken messages will appear here.")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(Array(sentMessages.enumerated()), id: \.offset) { _, message in
                        Text(message)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
                Text("Voice volume")
                Slider(value: $speechVolume, in: 0...1).accessibilityLabel("Voice volume")
                Text("Type a short message to hear it in the selected voice. Keep your paired Mac awake and on the same Wi-Fi.")
                TextField("Your message", text: $words, axis: .vertical).lineLimit(2...8)
                SentenceSuggestions(draft: $words)
                if completionPrefix == words, !completion.isEmpty {
                    Button { words = completed(words, completion) } label: {
                        Label(completion, systemImage: "text.append")
                    }.accessibilityLabel("Suggested ending: " + completion)
                }
                Button("Send and speak", systemImage: "arrow.up.circle.fill") { speak(words, sendDraft: true) }.disabled(referenceID.isEmpty || (task != nil && !preparingFiller) || words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || words.count > 400)
                if words.count > 400 { Text("Use 400 characters or fewer.") }
                if task != nil || player != nil { Button("Stop") { stop() } }
                if !status.isEmpty { Text(status) }
            }
            Section("Saved phrases") {
                TextField("Write a phrase to save", text: $newPhrase, axis: .vertical)
                    .lineLimit(1...4)
                Button("Save phrase") {
                    let phrase = newPhrase.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !phrase.isEmpty, phrase.count <= 400 else { return }
                    if let data = try? JSONEncoder().encode(savedPhrases + [phrase]),
                       let value = String(data: data, encoding: .utf8) {
                        savedPhrasesData = value
                        newPhrase = ""
                    }
                }.disabled(newPhrase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || newPhrase.count > 400)
                ForEach(Array(savedPhrases.enumerated()), id: \.offset) { index, phrase in
                    HStack {
                        Button(phrase) { speak(phrase, formatMessage: true) }
                            .disabled(referenceID.isEmpty || (task != nil && !preparingFiller))
                        Spacer()
                        Button(role: .destructive) {
                            var updated = savedPhrases
                            guard updated.indices.contains(index) else { return }
                            updated.remove(at: index)
                            if let data = try? JSONEncoder().encode(updated),
                               let value = String(data: data, encoding: .utf8) { savedPhrasesData = value }
                        } label: { Image(systemName: "trash") }
                        .accessibilityLabel("Delete saved phrase")
                    }.buttonStyle(.borderless)
                }
            }
            Section("Quick phrases") {
                ForEach(conversationalPhrases, id: \.self) { phrase in
                    Button(phrase) { speak(phrase) }.disabled(referenceID.isEmpty || (task != nil && !preparingFiller))
                }
            }
            Section("During FaceTime") {
                Button(callAudio.enabled ? "Turn off call audio" : "Enable call audio") {
                    if callAudio.enabled { manuallyMuted = true; stop(); callAudio.disable() }
                    else { manuallyMuted = false; Task { await callAudio.enable() } }
                }
                if let error = callAudio.error { Text(error) }
                waitingPhraseSettings
                Text("To read the other caller’s words on screen, turn on Live Captions in iPhone Settings → Accessibility. Select iPhone Audio in the captions window.")
            }
                }
            }
        }
        .sheet(isPresented: $showingPhraseEditor) {
            NavigationStack {
                Form {
                    Section("Add a phrase") {
                        TextField("Write a phrase", text: $newPhrase, axis: .vertical)
                        Button("Save") {
                            let phrase = newPhrase.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !phrase.isEmpty, phrase.count <= 400,
                                  let data = try? JSONEncoder().encode(savedPhrases + [phrase]),
                                  let value = String(data: data, encoding: .utf8) else { return }
                            savedPhrasesData = value
                            newPhrase = ""
                        }.disabled(newPhrase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || newPhrase.count > 400)
                    }
                    Section("While typing") {
                        waitingPhraseSettings
                    }
                    Section("Saved phrases") {
                        ForEach(Array(savedPhrases.enumerated()), id: \.offset) { index, phrase in
                            HStack {
                                Text(phrase)
                                Spacer()
                                Button(role: .destructive) {
                                    var updated = savedPhrases
                                    guard updated.indices.contains(index) else { return }
                                    updated.remove(at: index)
                                    if let data = try? JSONEncoder().encode(updated),
                                       let value = String(data: data, encoding: .utf8) { savedPhrasesData = value }
                                } label: { Image(systemName: "trash") }
                                .accessibilityLabel("Delete saved phrase")
                            }
                        }
                    }
                }
                .navigationTitle("Saved phrases")
                .toolbar { Button("Done") { showingPhraseEditor = false } }
            }
        }
        .sheet(isPresented: $scanningMacPair) {
            NavigationStack {
                MacPairScanner(onScan: { key in
                    scanningMacPair = false
                    Task { await pairFromQR(key) }
                }, onUnavailable: {
                    scanningMacPair = false
                    macStatus = "Allow camera access in Settings to scan your Mac’s QR."
                })
                .navigationTitle("Scan your Mac’s QR")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Cancel") { scanningMacPair = false } }
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.audio]) { result in
            if case .success(let url) = result { upload(url) }
        }
        .navigationTitle("Family voice")
        .task(id: phase == .active) {
            if phase == .active { await checkMacConnection() }
        }
        .toolbar {
            if !inCall {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(showSetup ? "Done" : "Setup") { showSetup.toggle() }
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.microphoneInjectionCapabilitiesChangeNotification)) { _ in
            canInject = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
            syncCallBackground()
        }
        .task(id: phase == .active && inCall) {
            guard phase == .active, inCall, !manuallyMuted else { return }
            if !callAudio.enabled { await callAudio.enable() }
            canInject = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
            syncCallBackground()
        }
        .onChange(of: inCall, initial: true) { _, connected in
            if connected {
                scheduleWait()
            } else {
                manuallyMuted = false
                waitingTimer?.cancel()
                waitingTimer = nil
                if preparingFiller { stop() }
            }
            syncCallBackground()
        }
        .onChange(of: callAudio.enabled) { _, enabled in
            syncCallBackground()
            if enabled { scheduleWait() }
        }
        .task(id: backgroundKey) { await loadBackground(backgroundKey) }
        .onChange(of: referenceID) { _, _ in
            preparedDraftTask?.cancel()
            preparedDraftTask = nil
            preparedDraftStarted = false
        }
        .onChange(of: backgroundVolume) { _, volume in backgroundPlayer?.volume = Float(volume) }
        .onChange(of: speechVolume) { _, volume in player?.volume = Float(volume) }
        .task(id: words) { await suggestEnding(words) }
        .onChange(of: words) { previous, text in
            preparedDraftTask?.cancel()
            preparedDraftTask = nil
            preparedDraftText = text
            preparedDraftStarted = false
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.count <= 400,
               !referenceID.isEmpty, task == nil {
                preparedDraftTask = Task { @MainActor in
                    do {
                        try await Task.sleep(for: .seconds(1.5))
                        try Task.checkCancellation()
                        preparedDraftStarted = true
                        return try await prepareFamilyMessage(text, correct: true)
                    } catch { return nil }
                }
            }
            if previous.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                waitingHasSpoken = false
                waitingPhraseIndex = 0
                waitingSuppressed = false
            }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                waitingTimer?.cancel(); waitingTimer = nil
                if preparingFiller { stop() }
            } else {
                if waitingSuppressed && !preparingFiller && task == nil { waitingSuppressed = false }
                scheduleWait()
            }
        }
        .onChange(of: waitingEnabled) { _, enabled in
            if enabled {
                waitingSuppressed = false
                scheduleWait()
            } else {
                waitingTimer?.cancel()
                waitingTimer = nil
                if preparingFiller { stop() }
            }
        }
        .onChange(of: phase) { _, phase in
            if phase == .active {
                familyCall.refresh()
                canInject = AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable
                syncCallBackground()
                scheduleWait()
            } else {
                waitingTimer?.cancel()
                waitingTimer = nil
            }
        }
        .onDisappear {
            preparedDraftTask?.cancel()
            preparedDraftTask = nil
            backgroundPlayer?.stop()
            backgroundPlayer = nil
            stop()
            if callAudio.enabled { callAudio.disable() }
        }
    }

    private var waitingPhraseOptions: [String] {
        conversationalPhrases + savedPhrases.filter { !conversationalPhrases.contains($0) }
    }

    private var waitingPhraseSettings: some View {
        Group {
            Toggle("Say phrases while I’m typing", isOn: $waitingEnabled)
            if waitingEnabled {
                Picker("First phrase", selection: $waitingLine) {
                    ForEach(Array(waitingPhraseOptions.enumerated()), id: \.offset) { _, phrase in
                        Text(phrase).tag(phrase)
                    }
                    if !waitingPhraseOptions.contains(waitingLine) {
                        Text("Custom phrase").tag(waitingLine)
                    }
                }
                TextField("First phrase", text: $waitingLine, axis: .vertical)
                    .lineLimit(1...4)
                Picker("Second phrase", selection: $waitingLine2) {
                    ForEach(Array(waitingPhraseOptions.enumerated()), id: \.offset) { _, phrase in
                        Text(phrase).tag(phrase)
                    }
                    if !waitingPhraseOptions.contains(waitingLine2) {
                        Text("Custom phrase").tag(waitingLine2)
                    }
                }
                TextField("Second phrase", text: $waitingLine2, axis: .vertical)
                    .lineLimit(1...4)
                if waitingLine.count > 400 || waitingLine2.count > 400 {
                    Text("Use 400 characters or fewer per phrase.").font(.footnote)
                }
                Text("The phrases alternate while you type, starting after six seconds and repeating about every 30 seconds.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var activeCallView: some View {
        VStack(spacing: 0) {
            if inCall && (!callAudio.enabled || !canInject) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(callAudio.error ?? "Call audio is unavailable.")
                        .font(.footnote)
                    if !callAudio.enabled {
                        Button("Enable call audio") {
                            manuallyMuted = false
                            Task { await callAudio.enable() }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal)
                .padding(.vertical, 8)
            }

            if referenceID.isEmpty {
                Text("Use Setup to upload a voice recording.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .trailing, spacing: 10) {
                        ForEach(Array(sentMessages.enumerated()), id: \.offset) { index, message in
                            Text(message)
                                .padding(12)
                                .background(Color.accentColor.opacity(0.16), in: RoundedRectangle(cornerRadius: 16))
                                .frame(maxWidth: .infinity, alignment: .trailing)
                                .id(index)
                        }
                    }.padding()
                }
                .onChange(of: sentMessages.count) { _, count in
                    if count > 0 {
                        withAnimation { proxy.scrollTo(count - 1, anchor: .bottom) }
                    }
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button { showingPhraseEditor = true } label: {
                        Image(systemName: "plus")
                    }
                    .buttonStyle(.bordered)
                    .accessibilityLabel("Manage saved phrases")
                    ForEach(Array((savedPhrases + conversationalPhrases).enumerated()), id: \.offset) { _, phrase in
                        Button(phrase) { speak(phrase, formatMessage: savedPhrases.contains(phrase)) }
                            .buttonStyle(.bordered)
                            .disabled(referenceID.isEmpty || (task != nil && !preparingFiller))
                    }
                }.padding(.horizontal).padding(.vertical, 8)
            }

            VStack(alignment: .leading, spacing: 6) {
                if completionPrefix == words, !completion.isEmpty {
                    Button(completed(words, completion)) { words = completed(words, completion) }
                        .font(.footnote)
                }
                if words.count > 400 { Text("Use 400 characters or fewer.").font(.footnote) }
                if !status.isEmpty { Text(status).font(.footnote).foregroundStyle(.secondary) }
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("Type a message", text: $words, axis: .vertical)
                        .lineLimit(1...5)
                        .textFieldStyle(.roundedBorder)
                    Button {
                        speak(words, sendDraft: true)
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title)
                    }
                    .accessibilityLabel("Send and speak")
                    .disabled(referenceID.isEmpty || (task != nil && !preparingFiller) ||
                              words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || words.count > 400)
                    if task != nil || player != nil {
                        Button("Stop") { stop() }
                    }
                }
            }
            .padding()
            .background(.bar)
        }
    }

    private func loadBackground(_ key: String) async {
        backgroundPlayer?.stop()
        backgroundPlayer = nil
        backgroundStatus = ""
        backgroundData = nil
        preparedVoice = ""
        guard !key.isEmpty else { return }
        do {
            backgroundStatus = "Preparing the recording’s background…"
            let (session, base) = try connection("background")
            defer { session.finishTasksAndInvalidate() }
            var request = base
            request.timeoutInterval = 86400
            request.httpBody = try JSONEncoder().encode(["voice":key])
            let (data, response) = try await session.data(for: request)
            guard !Task.isCancelled, backgroundKey == key else { return }
            if (response as? HTTPURLResponse)?.statusCode == 204 {
                backgroundStatus = "No audible background sound was found in this recording."
                return
            }
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            preparedVoice = key
            backgroundData = data
            backgroundStatus = ""
            syncCallBackground()
        } catch {
            if !Task.isCancelled { backgroundStatus = error.localizedDescription }
        }
    }

    private func syncCallBackground() {
        guard inCall, backgroundEnabled, !manuallyMuted,
              preparedVoice == referenceID, let data = backgroundData else {
            backgroundPlayer?.stop()
            backgroundPlayer = nil
            return
        }
        guard callAudio.enabled else {
            backgroundPlayer?.stop()
            backgroundPlayer = nil
            if phase == .active && AVAudioApplication.shared.microphoneInjectionPermission == .granted {
                Task { await callAudio.enable() }
            } else if phase == .active {
                backgroundStatus = "Tap Enable call audio to allow background sound during calls."
            }
            return
        }
        guard canInject else {
            backgroundPlayer?.stop()
            backgroundPlayer = nil
            backgroundStatus = "Waiting for call audio to become available."
            return
        }
        guard backgroundPlayer?.isPlaying != true else { return }
        do {
            let next = try AVAudioPlayer(data: data)
            next.numberOfLoops = -1
            next.volume = Float(backgroundVolume)
            guard next.play() else { throw URLError(.cannotDecodeContentData) }
            backgroundPlayer = next
            backgroundStatus = "Background sound is playing during the call."
        } catch { backgroundStatus = error.localizedDescription }
    }

    private func completed(_ prefix: String, _ suffix: String) -> String {
        let base = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
        let joinsWord = suffix.first.map { ".,?!’'".contains($0) } ?? false
        return base + (joinsWord ? "" : " ") + suffix
    }

    private func suggestEnding(_ prefix: String) async {
        let draft = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
        guard draft.count >= 5, draft.count < 380, draft.contains(" "),
              draft.last.map({ !".!?".contains($0) }) == true else { return }
        do {
            try await Task.sleep(for: .milliseconds(500))
            let (session, base) = try connection("completion")
            defer { session.finishTasksAndInvalidate() }
            var request = base
            request.timeoutInterval = 6
            request.httpBody = try JSONEncoder().encode(["text":draft])
            let (data, response) = try await session.data(for: request)
            guard !Task.isCancelled, words == prefix, (response as? HTTPURLResponse)?.statusCode == 200 else { return }
            let suffix = try JSONDecoder().decode(String.self, from: data)
            completionPrefix = prefix
            completion = completed(prefix, suffix).count <= 400 ? suffix : ""
        } catch { }
    }

    private func scheduleWait() {
        guard waitingTimer == nil, !waitingSuppressed, callAudio.enabled, waitingEnabled,
              !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !waitingLine.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !waitingLine2.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              waitingLine.count <= 400, waitingLine2.count <= 400, !referenceID.isEmpty,
              AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable else { return }
        let delay = waitingHasSpoken ? 30.0 : 6.0
        waitingTimer = Task { @MainActor in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            waitingTimer = nil
            guard waitingEnabled, !waitingSuppressed, callAudio.enabled, phase == .active,
                  !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable else { return }
            guard task == nil, player?.isPlaying != true else {
                scheduleWait()
                return
            }
            let phrase = waitingPhraseIndex == 0 ? waitingLine : waitingLine2
            guard !phrase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  phrase.count <= 400 else { return }
            speak(phrase, filler: true)
        }
    }

    private func stop() {
        waitingTimer?.cancel(); waitingTimer = nil; waitingSuppressed = true; preparingFiller = false
        task?.cancel()
        task = nil
        player?.stop()
        player = nil
        status = ""
    }

    private var pairingFile: URL {
        URL.documentsDirectory.appending(path: "zuzcall-family.json")
    }

    private func pairFromQR(_ payload: String) async {
        guard !pairingMac else { return }
        pairingMac = true
        defer { pairingMac = false }
        guard payload.utf8.count <= 24_000,
              let data = Data(base64Encoded: payload),
              data.count <= 16_384 else {
            macStatus = "Couldn’t read that QR. Open the pairing QR on your Mac and scan again."
            return
        }
        macStatus = "Connecting to your Mac…"
        do {
            try await saveVerifiedMacPair(data)
        } catch {
            macStatus = "Couldn’t pair. Check that both devices are on the same Wi-Fi and the Mac is awake."
        }
    }

    private func saveVerifiedMacPair(_ data: Data) async throws {
        let pair = try JSONDecoder().decode(FamilyPair.self, from: data)
        try await verifyMacConnection(pair)
        try data.write(to: pairingFile, options: [.atomic, .completeFileProtection])
        macStatus = "Connected to your Mac"
    }


    private func checkMacConnection() async {
        guard let data = try? Data(contentsOf: pairingFile),
              let pair = try? JSONDecoder().decode(FamilyPair.self, from: data) else {
            macStatus = "Open Setup to pair your Mac"
            return
        }
        do {
            try await verifyMacConnection(pair)
            macStatus = "Connected to your Mac"
        } catch {
            if !Task.isCancelled { macStatus = "Mac unavailable. Check Wi-Fi and wake your Mac." }
        }
    }

    private func verifyMacConnection(_ pair: FamilyPair) async throws {
        let (session, request) = try connection("connection", pair: pair, timeout: 5)
        defer { session.finishTasksAndInvalidate() }
        let (_, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else {
            throw URLError(.badServerResponse)
        }
    }

    private func connection(_ route: String) throws -> (URLSession, URLRequest) {
        guard let data = try? Data(contentsOf: pairingFile) else {
            throw NSError(domain: "FamilyVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Pair this iPhone with your Mac first."])
        }
        let pair = try JSONDecoder().decode(FamilyPair.self, from: data)
        return try connection(route, pair: pair, timeout: 250)
    }

    private func connection(_ route: String, pair: FamilyPair, timeout: TimeInterval) throws -> (URLSession, URLRequest) {
        guard pair.host.range(of: #"^[A-Za-z0-9.-]+$"#, options: .regularExpression) != nil,
              pair.token.utf8.count >= 32, pair.token.utf8.allSatisfy({ (33...126).contains($0) }),
              let url = URL(string: "https://" + pair.host + ":18443/" + route) else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer " + pair.token, forHTTPHeaderField: "Authorization")
        return (URLSession(configuration: .ephemeral, delegate: FamilyTrust(pair), delegateQueue: nil), request)
    }

    private func upload(_ url: URL) {
        stop()
        status = "Importing recording on your Mac…"
        task = Task { @MainActor in
            defer { if !Task.isCancelled { task = nil } }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 12*1024*1024 else {
                    status = "Choose a recording under 12 MB."; return
                }
                let (session, request) = try connection("reference")
                defer { session.finishTasksAndInvalidate() }
                let (data, response) = try await session.upload(for: request, fromFile: url)
                try Task.checkCancellation()
                guard (response as? HTTPURLResponse)?.statusCode == 200,
                      let key = String(data: data, encoding: .utf8), key.count == 64 else {
                    status = "Import failed. Try an M4A, WAV or MP3 with at least 5 seconds of clear speech."; return
                }
                referenceID = key
                referenceName = url.deletingPathExtension().lastPathComponent
                status = "Voice ready. Type a message and tap Speak."
            } catch { if !Task.isCancelled { status = error.localizedDescription } }
        }
    }

    private func prepareFamilyMessage(_ message: String, correct: Bool) async throws -> (String, Data, Float) {
        var spokenMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if correct {
            let (correctionSession, correctionBase) = try connection("correct")
            defer { correctionSession.finishTasksAndInvalidate() }
            var correction = correctionBase
            correction.timeoutInterval = 15
            correction.httpBody = try JSONEncoder().encode(["text": spokenMessage])
            let (data, response) = try await correctionSession.data(for: correction)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let corrected = try? JSONDecoder().decode(String.self, from: data),
                  !corrected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw NSError(domain: "FamilyVoice", code: 2,
                              userInfo: [NSLocalizedDescriptionKey: "Couldn’t check spelling. Please try again."])
            }
            spokenMessage = corrected
        }
        try Task.checkCancellation()
        let (session, base) = try connection("speech")
        defer { session.finishTasksAndInvalidate() }
        var request = base
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "text": spokenMessage, "pitch": pitch, "airiness": airiness, "voice": referenceID
        ])
        for attempt in 0..<25 {
            let (audio, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            if http.statusCode == 200 {
                let rate = Float(http.value(forHTTPHeaderField: "X-Zuzcall-Speech-Rate") ?? "") ?? 1
                return (spokenMessage, audio, min(1, max(0.84, rate)))
            }
            if http.statusCode != 409 || attempt == 24 { throw URLError(.badServerResponse) }
            try await Task.sleep(for: .milliseconds(400))
        }
        throw URLError(.badServerResponse)
    }

    private func speak(_ message: String, sendDraft: Bool = false, filler: Bool = false, formatMessage: Bool = false) {
        let readyTask = sendDraft && preparedDraftStarted && preparedDraftText == message ? preparedDraftTask : nil
        if readyTask == nil { preparedDraftTask?.cancel() }
        preparedDraftTask = nil
        preparedDraftStarted = false
        if !sendDraft { preparedDraftText = "" }
        stop()
        if filler { waitingSuppressed = false }
        preparingFiller = filler
        status = "Preparing your voice on the Mac…"
        task = Task { @MainActor in
            defer {
                if !Task.isCancelled {
                    task = nil
                    preparingFiller = false
                    if filler { scheduleWait() }
                }
            }
            do {
                let prepared: (String, Data, Float)
                if let readyTask, let result = await readyTask.value {
                    prepared = result
                } else {
                    try Task.checkCancellation()
                    prepared = try await prepareFamilyMessage(message, correct: sendDraft || formatMessage)
                }
                let (spokenMessage, audio, playbackRate) = prepared
                try Task.checkCancellation()
                if filler && (!waitingEnabled || !callAudio.enabled || phase != .active ||
                    !AVAudioSession.sharedInstance().isMicrophoneInjectionAvailable) { status = ""; return }
                let sessionAudio = AVAudioSession.sharedInstance()
                try sessionAudio.setCategory(.playback, mode: .spokenAudio, options: [.mixWithOthers])
                try sessionAudio.setActive(true)
                if inCall {
                    guard callAudio.enabled, sessionAudio.isMicrophoneInjectionAvailable, !manuallyMuted else {
                        status = callAudio.error ?? "Call audio is unavailable. Enable audio for this call and keep FaceTime unmuted."
                        return
                    }
                    try sessionAudio.setPreferredMicrophoneInjectionMode(.spokenAudio)
                }
                let next = try AVAudioPlayer(data: audio)
                next.volume = Float(speechVolume)
                next.enableRate = true
                next.rate = playbackRate
                guard next.play() else { throw URLError(.cannotDecodeContentData) }
                player = next
                if filler {
                    waitingHasSpoken = true
                    waitingPhraseIndex = (waitingPhraseIndex + 1) % 2
                } else {
                    sentMessages.append(spokenMessage)
                }
                if sendDraft && words == message { words = "" }
                status = "Speaking…"
                try await Task.sleep(for: .seconds(next.duration / Double(next.rate)))
                if player === next { player = nil }
                status = ""
            } catch {
                if !Task.isCancelled { status = error.localizedDescription }
            }
        }
    }
}
