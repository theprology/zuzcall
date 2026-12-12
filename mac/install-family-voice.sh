#!/bin/bash
# Run from a Family Voice bundle containing the approved model assets.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")" && pwd)"
cd "$root"
state="$HOME/Library/Application Support/Zuzcall"
agent="$HOME/Library/LaunchAgents/com.zuzcall.familyvoice.plist"
domain="gui/$(id -u)"
target="$domain/com.zuzcall.familyvoice"

show_pairing_qr() {
    local uv_bin
    uv_bin="$(command -v uv || true)"
    if [[ -z "$uv_bin" && -x "$HOME/.local/bin/uv" ]]; then uv_bin="$HOME/.local/bin/uv"; fi
    if [[ -z "$uv_bin" && -x "$root/.tools/uv" ]]; then uv_bin="$root/.tools/uv"; fi
    if [[ -z "$uv_bin" ]]; then
        echo "The QR generator needs uv. Run the installer first." >&2
        return 1
    fi
    "$uv_bin" run --no-project --python .venv/bin/python --with segno==1.6.6 python - "$state" <<'PY'
import base64
from pathlib import Path
import sys
import segno

state = Path(sys.argv[1])
payload = base64.b64encode((state / "zuzcall-family.json").read_bytes()).decode("ascii")
image = state / "pair-zuzcall.png"
segno.make_qr("ZUZCALL1:" + payload, error="L").save(image, scale=9)
image.chmod(0o600)
PY
    test -s "$state/pair-zuzcall.png" || return 1
    open "$state/pair-zuzcall.png"
    echo "On your iPhone, open Family Voice > Setup > Scan Mac pairing QR."
}

if [[ "${1:-}" == --pair-qr ]]; then
    test -s "$state/zuzcall-family.json"
    show_pairing_qr
    exit
fi

if [[ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]]; then
    echo "Family Voice requires an Apple silicon Mac." >&2
    exit 1
fi
for asset in voxcpm2-4bit/model.safetensors asr-tiny/model.bin voice-isolator.safetensors; do
    if [[ ! -s "models/$asset" ]]; then
        echo "The Family Voice bundle is missing models/$asset." >&2
        exit 1
    fi
done

if [[ ! -x .venv/bin/python || ! -x .mlx-venv/bin/python ]]; then
    uv_bin="$(command -v uv || true)"
    if [[ -z "$uv_bin" && -x "$HOME/.local/bin/uv" ]]; then uv_bin="$HOME/.local/bin/uv"; fi
    if [[ -z "$uv_bin" ]]; then
        mkdir -p "$root/.tools"
        curl -fsSL --proto '=https' https://astral.sh/uv/0.12.1/install.sh -o "$root/.tools/install-uv.sh"
        UV_UNMANAGED_INSTALL="$root/.tools" /bin/sh "$root/.tools/install-uv.sh"
        uv_bin="$root/.tools/uv"
    fi
    "$uv_bin" venv --allow-existing --python 3.11 .venv
    "$uv_bin" pip install --python .venv/bin/python faster-whisper==1.2.1 inworld-voice-isolation==1.0.0 numpy==2.4.6 praat-parselmouth==0.4.7 scipy==1.17.1 soundfile==0.14.0 torch==2.15.0 torchaudio==2.11.1
    "$uv_bin" venv --allow-existing --python 3.11 .mlx-venv
    "$uv_bin" pip install --python .mlx-venv/bin/python mlx==0.32.5 mlx-audio==0.6.10 numpy==2.4.6 regex==2026.12.8 soundfile==0.14.0
fi
.venv/bin/python -c 'import soundfile, scipy, torch, faster_whisper; from inworld import voice_isolation'
.mlx-venv/bin/python -c 'import mlx.core, mlx_audio, regex, soundfile'

mkdir -p "$state" "$HOME/Library/LaunchAgents"
if [[ ! -e "$state/pair.json" && ! -e "$state/cert.pem" && ! -e "$state/key.pem" ]]; then
    /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj /CN=Zuzcall +        -keyout "$state/key.pem" -out "$state/cert.pem" 2>/dev/null
    .venv/bin/python - "$state" <<'PY'
import json
from pathlib import Path
import secrets
import sys

state = Path(sys.argv[1])
(state / "pair.json").write_text(json.dumps({"token": secrets.token_urlsafe(48)}))
PY
fi

.venv/bin/python - "$state" "$root" "$agent" <<'PY'
import base64
import json
from pathlib import Path
import plistlib
import subprocess
import sys

state, root, agent = map(Path, sys.argv[1:])
token = json.loads((state / "pair.json").read_text())["token"]
cert = subprocess.check_output(
    ["/usr/bin/openssl", "x509", "-in", str(state / "cert.pem"), "-outform", "DER"]
)
host = subprocess.check_output(["/usr/sbin/scutil", "--get", "LocalHostName"], text=True).strip() + ".local"
pairing = state / "zuzcall-family.json"
pairing.write_text(json.dumps({"host": host, "token": token, "cert": base64.b64encode(cert).decode()}))
pairing.chmod(0o600)
settings = dict(
    Label="com.zuzcall.familyvoice",
    ProgramArguments=[str(root / ".venv/bin/python"), str(root / "family_server.py"), "0.0.0.0"],
    RunAtLoad=True,
    KeepAlive=True,
    StandardErrorPath=str(state / "service.log"),
)
if agent.exists() and plistlib.loads(agent.read_bytes()).get("ProgramArguments") != settings["ProgramArguments"]:
    raise SystemExit("Family Voice already points to a different bundle. Keep using that bundle to preserve its setup.")
if not agent.exists():
    agent.write_bytes(plistlib.dumps(settings))
PY

if launchctl print "$target" >/dev/null 2>&1; then
    launchctl kickstart -k "$target"
else
    launchctl bootstrap "$domain" "$agent"
fi
launchctl print "$target" >/dev/null
echo "Family Voice started."
if [[ -t 1 ]]; then
    show_pairing_qr || echo "The QR could not open. Run this installer with --pair-qr to retry."
else
    echo "Run this installer with --pair-qr in Terminal to open the pairing QR."
fi
if ! curl --silent --fail --max-time 2 http://127.0.0.1:11434/api/version >/dev/null; then
    echo "Optional typing suggestions need Ollama running with qwen2.5:1.5b installed."
fi
