"""Private HTTPS endpoint for the paired Zuzcall phone."""
import hashlib
import re
import errno
from difflib import SequenceMatcher
import hmac
import json
import os
from pathlib import Path
import ssl
import subprocess
from urllib.request import Request, urlopen
import tempfile
import threading
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get("ZUZCALL_STATE_DIR", Path.home() / "Library/Application Support/Zuzcall"))
slot = threading.Lock()
background_slot = threading.Lock()
worker = None

def start_voice_worker():
    global worker
    if worker is None or worker.poll() is not None:
        runtime = os.environ.get("ZUZCALL_VOX_PYTHON", ROOT/".mlx-venv/bin/python")
        worker = subprocess.Popen(
            [runtime, ROOT/"vox_family.py", "serve"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
            env=dict(os.environ, HF_HUB_OFFLINE="1"),
        )
    return worker


def render_voice(script, profile, wav):
    global worker
    start_voice_worker()
    worker.stdin.write(json.dumps({"script": str(script), "profile": str(profile), "output": str(wav)}) + "\n")
    worker.stdin.flush()
    result = worker.stdout.readline()
    if not result or not json.loads(result).get("ok"):
        worker.terminate()
        worker = None
        raise RuntimeError("Voice generation failed")


def voice_profile(ref):
    profile = ref.with_suffix(".vox2")
    if profile.is_dir():
        return profile
    with tempfile.TemporaryDirectory(dir=CONFIG) as tmp:
        staged = Path(tmp)/"profile"
        staged.mkdir()
        from background_audio import clean_voice
        cleaned = Path(tmp) / "clean.wav"
        with background_slot:
            clean_voice(ref, cleaned)
        subprocess.run([ROOT/".venv/bin/python", ROOT/"vox_family.py", "prepare", cleaned, staged],
                       check=True, timeout=90)
        try:
            staged.rename(profile)
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY) or not profile.is_dir():
                raise
    return profile

def safe_format(original, formatted):
    """Reject additions or changed facts from the formatter."""
    def tokens(text):
        return re.findall(r"[^\W_]+(?:['’][^\W_]+)*", text.casefold(), flags=re.UNICODE)
    before, after = tokens(original), tokens(formatted)
    if len(before) != len(after):
        return original
    for source, result in zip(before, after):
        source = source.replace("'", "").replace("’", "")
        result = result.replace("'", "").replace("’", "")
        if source == result:
            continue
        if any(c.isdigit() for c in source + result) or SequenceMatcher(None, source, result).ratio() < 0.6:
            return original
    return formatted


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path not in ("/speech", "/reference", "/completion", "/background", "/correct", "/connection"):
            return self.send_error(404)
        if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token):
            return self.send_error(403)
        if self.path == "/connection":
            self.send_response(204)
            self.end_headers()
            return
        try:
            length = int(self.headers["Content-Length"])
            if self.path == "/reference":
                if not 0 < length <= 12 * 1024 * 1024:
                    return self.send_error(413)
                return self.import_reference(self.rfile.read(length))
            if not 0 < length <= 8192:
                raise ValueError()
            request = json.loads(self.rfile.read(length))
            text = request.get("text", "").strip()
            if self.path == "/completion":
                if not 2 <= len(text) < 400:
                    return self.send_error(400)
                return self.complete_sentence(text)
            if self.path == "/correct":
                if not 0 < len(text) <= 400:
                    return self.send_error(400)
                return self.correct_sentence(text)
            voice = request.get("voice", "")
            if not re.fullmatch("[0-9a-f]{64}", voice):
                raise ValueError()
            ref = CONFIG / (voice + ".wav")
            if not ref.is_file():
                return self.send_error(404)
            if self.path == "/background":
                with background_slot:
                    return self.background(ref)
            pitch = float(request.get("pitch", -.35))
            airiness = float(request.get("airiness", 1))
            if not (-2 <= pitch <= 2 and 0 <= airiness <= 2 and 0 < len(text) <= 400):
                raise ValueError()
        except (AttributeError, TypeError, ValueError, KeyError):
            return self.send_error(400)
        if not slot.acquire(blocking=False):
            return self.send_error(409)
        try:
            with tempfile.TemporaryDirectory() as folder:
                script = Path(folder) / "text"
                wav = Path(folder) / "speech.wav"
                script.write_text(text)
                profile = voice_profile(ref)
                render_voice(script, profile, wav)
                if abs(pitch+.35)>.001 or abs(airiness-1)>.001:
                    subprocess.run([ROOT/".venv/bin/python", ROOT/"vox_family.py", "adjust", wav, str(pitch), str(airiness)],
                                   timeout=20, check=True)
                data = wav.read_bytes()
                import soundfile as sf
                reference_info = sf.info(profile / "voice.wav")
                output_info = sf.info(wav)
                reference_words = len((profile / "words.txt").read_text().split())
                output_words = len(text.split())
                reference_rate = reference_words / max(reference_info.duration, 0.1)
                output_rate = output_words / max(output_info.duration, 0.1)
                # Only slow a generated message that clearly outruns its reference.
                target = max(2.5, min(3.5, reference_rate * 1.15))
                playback_rate = max(0.84, min(1.0, target / max(output_rate, 0.1)))
            self.send_response(200)
            self.send_header("X-Zuzcall-Speech-Rate", f"{playback_rate:.3f}")
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            self.send_error(503)
        finally:
            slot.release()

    def background(self, ref):
        from background_audio import extract
        target = ref.with_suffix(".room4")
        try:
            if not target.exists():
                with tempfile.TemporaryDirectory(dir=CONFIG) as tmp:
                    staged = Path(tmp)/"room.wav"
                    if not extract(ref, staged):
                        staged.touch()
                    os.replace(staged, target)
            data = target.read_bytes()
        except (OSError, RuntimeError, ValueError):
            return self.send_error(503)
        self.send_response(200 if data else 204)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def correct_sentence(self, draft):
        payload = {
            "model": "qwen2.5:1.5b",
            "stream": False,
            "keep_alive": "5m",
            "system": (
                "Prepare the user's message for natural conversation. Correct obvious misspellings "
                "and add capitalization, commas, periods and question marks for natural pauses. "
                "Keep every word, name, number, language and meaning. Do not answer, add greetings "
                "or filler, or invent words. Return only the formatted message. "
                "Examples: hello steve you there -> Hello, Steve, you there? | "
                "how arer yiu -> How are you? | im so sorry to hear that -> I'm so sorry to hear that."
            ),
            "prompt": draft,
            "options": {"num_predict": 300, "temperature": 0},
        }
        try:
            request = Request("http://127.0.0.1:11434/api/generate", data=json.dumps(payload).encode(),
                              headers={"Content-Type": "application/json"})
            with urlopen(request, timeout=12) as result:
                corrected = json.load(result)["response"].strip().strip('"')
            if not corrected or len(corrected) > 500:
                raise ValueError("Invalid correction")
            corrected = safe_format(draft, corrected)
            data = json.dumps(corrected).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (OSError, ValueError, KeyError):
            self.send_error(503)

    def complete_sentence(self, draft):
        payload = {"model":"qwen2.5:1.5b", "stream":False, "keep_alive":"5m",
                   "system":"Complete the speaker's unfinished English sentence for an everyday conversation. Return only a short suffix to append, never repeat the prefix or answer it. Do not invent names, prices or dates.",
                   "prompt":draft, "options":{"num_predict":16,"temperature":0,"stop":["\n"]}}
        suffix = ""
        try:
            request = Request("http://127.0.0.1:11434/api/generate", data=json.dumps(payload).encode(),
                              headers={"Content-Type":"application/json"})
            with urlopen(request, timeout=5) as result:
                suffix = json.load(result)["response"].strip().strip('"')
            if suffix.lower().startswith(draft.lower()):
                suffix = suffix[len(draft):].strip()
        except (OSError, ValueError, KeyError):
            pass
        self.send_response(200)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(suffix[:120]).encode())

    def import_reference(self, data):
        key = hashlib.sha256(data).hexdigest()
        target = CONFIG / (key + ".wav")
        with tempfile.TemporaryDirectory(dir=CONFIG) as tmp:
            src = Path(tmp) / "source"
            wav = Path(tmp) / "converted.wav"
            src.write_bytes(data)
            try:
                ffmpeg = os.environ.get("ZUZCALL_FFMPEG")
                command = (
                    [ffmpeg, "-nostdin", "-protocol_whitelist", "file", "-i", str(src),
                     "-map", "0:a:0", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(wav)]
                    if ffmpeg else
                    ["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@24000",
                     "-c", "1", str(src), str(wav)]
                )
                subprocess.run(command, check=True, timeout=45,
                               stderr=subprocess.DEVNULL)
                import soundfile as sf
                import numpy as np
                sample, rate = sf.read(wav)
                if len(sample) < 5*rate or np.std(sample) < .001:
                    raise ValueError()
                sf.write(wav, sample, rate)
                os.replace(wav, target)
                voice_profile(target)
            except (ValueError, RuntimeError, OSError, subprocess.SubprocessError):
                return self.send_error(422)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(key.encode())

if __name__ == "__main__":
    os.umask(0o077)
    token = json.loads((CONFIG/"pair.json").read_text())["token"]
    server = ThreadingHTTPServer((sys.argv[1], 18443), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(CONFIG/"cert.pem", CONFIG/"key.pem")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    try:
        start_voice_worker()
    except OSError:
        # Keep the service available so the next request can retry startup.
        pass
    server.serve_forever()
