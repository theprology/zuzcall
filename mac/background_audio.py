"""Separate an uploaded recording's background and make a seamless call loop."""
from pathlib import Path
import os
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
import numpy as np
import soundfile as sf
import torch
from scipy.signal import stft, istft
from inworld import voice_isolation

_model = None


def model():
    global _model
    if _model is None:
        device = "mps" if torch.backends.mps.is_available() else "cpu"
        _model = voice_isolation.VoiceIsolator(
            str(Path(__file__).parent / "models" / "voice-isolator.safetensors"),
            device=device,
        )
    return _model


def clean_voice(source: Path, output: Path):
    audio, rate = voice_isolation.load_audio(str(source))
    # Profiles use a short reference. Join overlapping cleaned sections.
    audio = audio[:20 * rate]
    chunk_size = 4 * rate
    overlap = rate // 4
    pieces = []
    for start in range(0, len(audio), chunk_size - overlap):
        chunk = audio[start:start + chunk_size]
        isolated = model().isolate(chunk, rate)
        piece = isolated.detach().cpu().numpy().reshape(-1)
        if pieces:
            count = min(overlap, len(pieces[-1]), len(piece))
            ramp = np.linspace(0, 1, count, dtype=np.float32)
            pieces[-1][-count:] = pieces[-1][-count:] * (1 - ramp) + piece[:count] * ramp
            piece = piece[count:]
        pieces.append(piece)
        if start + chunk_size >= len(audio):
            break
    sf.write(output, np.concatenate(pieces), rate)


def extract(source: Path, output: Path):
    audio, rate = voice_isolation.load_audio(str(source))
    # Process the full recording in overlapping sections to bound memory use.
    chunk_size = 4 * rate
    overlap = rate // 4
    pieces = []
    for start in range(0, len(audio), chunk_size - overlap):
        chunk = audio[start:start + chunk_size]
        if len(chunk) == 0:
            break
        isolated = model().isolate(chunk, rate)
        piece = (chunk - isolated).detach().cpu().numpy().reshape(-1)
        voice = isolated.detach().cpu().numpy().reshape(-1)
        # Reduce speech that leaks into the residual while retaining ambient sound.
        _, _, noise_spectrum = stft(piece, rate, nperseg=1024, noverlap=768)
        _, _, voice_spectrum = stft(voice, rate, nperseg=1024, noverlap=768)
        noise_power = np.abs(noise_spectrum) ** 2
        voice_power = np.abs(voice_spectrum) ** 2
        mask = np.sqrt(noise_power / (noise_power + 1.5 * voice_power + 1e-12))
        _, filtered = istft(noise_spectrum * mask, rate, nperseg=1024, noverlap=768)
        piece = filtered[:len(piece)]
        if pieces:
            count = min(overlap, len(pieces[-1]), len(piece))
            ramp = np.linspace(0, 1, count, dtype=np.float32)
            pieces[-1][-count:] = pieces[-1][-count:] * (1 - ramp) + piece[:count] * ramp
            piece = piece[count:]
        pieces.append(piece)
        if start + chunk_size >= len(audio):
            break
    background = np.concatenate(pieces) if pieces else np.array([], dtype=np.float32)
    if len(background) < rate // 2 or not np.isfinite(background).all():
        return False
    background = background - np.mean(background)
    level = np.sqrt(np.mean(background ** 2))
    if level < .0001:
        return False
    fade = min(int(.12 * rate), len(background) // 4)
    ramp = np.linspace(0, 1, fade, dtype=np.float32)
    loop = np.concatenate((background[fade:-fade],
                           background[-fade:] * (1-ramp) + background[:fade] * ramp))
    peak = np.max(np.abs(loop))
    gain = min(5.0, .06 / max(level, .0001), .9 / max(peak, .0001))
    sf.write(output, loop * gain, rate, format="WAV")
    return True
