# Zuzcall

Zuzcall helps people type what they want to say during a call. Family Voice runs on an Apple silicon Mac and sends the generated reply to the iPhone on the same Wi-Fi network. Zuzcall can add that reply to a compatible active call with your permission.

## Get Zuzcall for iPhone

[Download Zuzcall on the App Store](https://apps.apple.com/app/id6846304783) once Apple approves the app and it is released. The public listing may be unavailable until then.

Family Voice needs both the iPhone app and the separate Mac companion bundle. Start the Mac companion first, then scan its QR from inside the iPhone app.

## Set up Family Voice

You need an Apple silicon Mac, an iPhone running iOS 18.2 or later, and the Zuzcall iPhone app. The Mac must stay awake and both devices must be on the same Wi-Fi. FaceTime itself requires internet access.

1. Extract the Family Voice Mac bundle and open Terminal in the extracted folder. Run:

   ```bash
   bash install-family-voice.sh
   ```

2. On the iPhone, open **Family Voice → Setup → Scan Mac pairing QR**. Allow camera access and scan the QR displayed on your Mac. The app checks the connection and shows **Connected to your Mac**.
3. Import a voice recording you have permission to use. Start your call in FaceTime, return to Family Voice, and type a reply. Keep FaceTime unmuted and allow Zuzcall to add audio to calls. **On call** appears when the phone detects an active call.

To open the pairing QR again, run `bash install-family-voice.sh --pair-qr` on the Mac. Keep the QR private. A one-time scan gives the iPhone the Mac’s local address, the certificate it should trust, and the private access key. Voice requests then use authenticated HTTPS on the local network. Family Voice does not receive the other caller’s FaceTime audio.

## Build from source

Open `ios/JasonVoice.xcodeproj` in Xcode. Select your development team and a bundle identifier you control, then build for the iPhone. To run the shared tests, use `swift test --package-path ios`.

The `mac/` folder contains the installer and the voice service. The installer expects the approved model files alongside the source at `models/voxcpm2-4bit/`, `models/asr-tiny/`, and `models/voice-isolator.safetensors`. The public source repository does not include these weights or a downloadable model bundle. Optional typing suggestions use a local Ollama server with `qwen2.5:1.5b`.

The `server/` folder contains the separate business relay. Run its test suite with `npm ci && npm test` from that folder. Deploy and configure your own relay if you use the business features. Family Voice does not need that relay.
