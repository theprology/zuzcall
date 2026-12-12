// swift-tools-version: 6.0
import PackageDescription
let package = Package(name: "SpeechDelivery", platforms: [.macOS(.v13)], targets: [
    .target(name: "SpeechDelivery", path: "JasonVoice", exclude: ["JasonVoiceApp.swift", "MissionCallView.swift", "Info.plist", "QuickPhraseAudio"], sources: ["SpeechDelivery.swift", "VoiceRelayClient.swift", "WaitingPhraseGate.swift"]),
    .testTarget(name: "SpeechDeliveryTests", dependencies: ["SpeechDelivery"])
])
