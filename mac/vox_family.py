"""Tools for the paired family-voice service. Each mode uses its own local runtime."""
from pathlib import Path
import os
import sys

ROOT = Path(__file__).resolve().parent


def prepare(source, folder):
    import numpy as np
    import soundfile as sf
    from faster_whisper import WhisperModel
    from scipy.signal import resample_poly
    from math import gcd

    audio, rate = sf.read(source, always_2d=True, frames=90*24000)
    factor = gcd(rate, 16000)
    samples = resample_poly(audio.mean(axis=1), 16000//factor, rate//factor).astype('float32')
    model = WhisperModel(str(ROOT/'models/asr-tiny'), device='cpu', compute_type='int8')
    segments, _ = model.transcribe(samples, language='en', beam_size=5, word_timestamps=True)
    words = [w for segment in segments for w in (segment.words or []) if w.word.strip()]
    if not words:
        raise ValueError("No speech in recording")
    start = max(0, words[0].start-.15)
    selected = [w for w in words if w.end <= start+15]
    if not selected:
        raise ValueError("No usable speech in recording")
    # End at a sentence boundary when one is available in the usable excerpt.
    ends = [i+1 for i,w in enumerate(selected) if w.end-start >= 4 and w.word.rstrip().endswith(('.', '?', '!'))]
    if ends:
        selected = selected[:ends[-1]]
    clip = samples[round(start*16000):round((selected[-1].end+.12)*16000)]
    sf.write(folder/'voice.wav', clip, 16000)
    (folder/'words.txt').write_text(' '.join(w.word.strip() for w in selected))


def render(script, folder, output, model=None):
    import mlx.core as mx
    import numpy as np
    import soundfile as sf
    from mlx_audio.tts.utils import load_model
    from conversation_cues import spoken_text, delivery_direction
    text = spoken_text(script.read_text())
    if not text:
        sf.write(output, np.zeros(2400), 48000)
        return
    if model is None:
        model = load_model(ROOT/'models/voxcpm2-4bit')
    mx.random.seed(42)
    ref = str(folder/'voice.wav')
    chunks = [np.asarray(c.audio).ravel() for c in model.generate(
        text=text, ref_audio=ref, instruct=delivery_direction(text),
        max_tokens=max(180, len(text)*4))]
    result = np.concatenate(chunks)
    if not np.isfinite(result).all() or np.max(np.abs(result)) < .001:
        raise ValueError("Empty generated speech")
    sf.write(output, result, model.sample_rate)


def adjust(output, pitch, airiness):
    import numpy as np
    import soundfile as sf
    from scipy.signal import butter, sosfilt
    from prosody import inflect
    x, rate = sf.read(output)
    if abs(pitch+.35)>.001:
        x = inflect(x,rate,[(0,pitch+.35),(1,pitch+.35)])
    if abs(airiness-1)>.001:
        x += .18*(airiness-1)*sosfilt(butter(2,1800,btype='highpass',fs=rate,output='sos'),x)
    sf.write(output,x/max(1,np.max(np.abs(x))),rate)




def serve():
    import contextlib
    import json
    portable_model = os.environ.get("ZUZCALL_VOX_MODEL_DIR")
    with contextlib.redirect_stdout(sys.stderr):
        if portable_model:
            from voxcpm import VoxCPM
            model = VoxCPM.from_pretrained(portable_model, load_denoiser=False)
        else:
            from mlx_audio.tts.utils import load_model
            model = load_model(ROOT / 'models/voxcpm2-4bit')
    for line in sys.stdin:
        try:
            request = json.loads(line)
            with contextlib.redirect_stdout(sys.stderr):
                script = Path(request['script'])
                profile = Path(request['profile'])
                output = Path(request['output'])
                if portable_model:
                    render_portable(script, profile, output, model)
                else:
                    render(script, profile, output, model)
            print(json.dumps({'ok': True}), flush=True)
        except Exception as exc:
            print(json.dumps({'ok': False, 'error': str(exc)}), flush=True)


def render_portable(script, profile, output, model):
    import numpy as np
    import soundfile as sf
    from conversation_cues import delivery_direction, spoken_text

    text = spoken_text(script.read_text())
    rate = model.tts_model.sample_rate
    if not text:
        sf.write(output, np.zeros(2400), rate)
        return
    wave = model.generate(
        text=f"({delivery_direction(text)}){text}",
        reference_wav_path=str(profile / "voice.wav"),
        cfg_value=2.0,
        inference_timesteps=10,
        seed=42,
    )
    if not wave.size or not np.isfinite(wave).all() or np.max(np.abs(wave)) < .001:
        raise ValueError("Empty generated speech")
    sf.write(output, wave, rate)


if __name__ == '__main__':
    os.umask(0o077)
    mode, *args = sys.argv[1:]
    if mode=='serve':
        serve()
    elif mode=='prepare':
        prepare(*map(Path,args))
    elif mode=='render':
        render(*map(Path,args))
    elif mode=='adjust':
        adjust(Path(args[0]),float(args[1]),float(args[2]))
