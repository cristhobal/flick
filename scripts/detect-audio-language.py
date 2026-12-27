"""Which language each audio track of a video is REALLY spoken in, by listening to it.

Called by local-media-server.mjs (tags are often missing, wrong, or a site name). For
every track asked: four 30 s clips spread over the file are decoded with ffmpeg and
Whisper (faster-whisper, always on CPU) identifies the spoken language, skipping music and silence
with its voice detector; the clips' probabilities are averaged. Spanish tracks are also
transcribed briefly so the server can tell Spain from Latin American Spanish by the
words used (vosotros / ustedes).

    python detect-audio-language.py FILE DURATION TYPEINDEX:STREAMINDEX[,...] [cpu|auto]

Prints JSON: {"<stream index>": {"language": "es", "prob": 0.97, "transcript": "..."}}.
"""
import json
import os
import subprocess
import sys

# Siempre CPU: la GPU de 8 GB es solo para el LLM de Hermes. Ocultarla evita que el proceso
# cree un contexto CUDA (~150 MiB) aunque algo intente usarla.
os.environ["CUDA_VISIBLE_DEVICES"] = "-1"

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import VadOptions, get_speech_timestamps

MODEL = os.environ.get("VICIO_WHISPER_MODEL", "small")
MODELS_DIR = os.environ.get("VICIO_WHISPER_MODELS", r"D:\Dev\Caches\whisper")
FFMPEG = os.environ.get("VICIO_FFMPEG", "ffmpeg")
CLIP_S = 30
MIN_SPEECH_S = 4  # a clip of music or silence makes Whisper guess (usually "en" at ~0.35)
WANTED_CLIPS = 4
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def clip(path: str, type_index: int, start: float) -> np.ndarray:
    out = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-ss", str(int(start)), "-t", str(CLIP_S), "-i", path,
         "-map", f"0:a:{type_index}", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        capture_output=True, timeout=120, creationflags=FLAGS)
    return np.frombuffer(out.stdout, np.int16).astype(np.float32) / 32768.0


def load_model() -> WhisperModel:
    return WhisperModel(MODEL, device="cpu", compute_type="int8", download_root=MODELS_DIR, cpu_threads=4)


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    path, duration, tracks = sys.argv[1], float(sys.argv[2] or 0), sys.argv[3]
    # sys.argv[4] (cpu|auto) se acepta por compatibilidad con el servidor y se ignora: siempre CPU.
    # Up to nine places, interleaved so the first four already spread over the file.
    fractions = (0.2, 0.4, 0.6, 0.8, 0.3, 0.5, 0.7, 0.1, 0.9)
    starts = [duration * f for f in fractions] if duration > 4 * CLIP_S else [0.0]
    model = load_model()
    result = {}
    for pair in tracks.split(","):
        type_index, stream_index = (int(x) for x in pair.split(":"))
        totals: dict[str, float] = {}
        clips = []
        for start in starts:
            if len(clips) >= WANTED_CLIPS:
                break
            audio = clip(path, type_index, start)
            if audio.size < 16000 * 3:
                continue
            speech = get_speech_timestamps(audio, VadOptions())
            if sum(s["end"] - s["start"] for s in speech) / 16000 < MIN_SPEECH_S:
                continue
            try:
                _, _, probs = model.detect_language(audio, vad_filter=True)
            except Exception:  # no speech in this clip
                continue
            clips.append(audio)
            for code, p in probs:
                totals[code] = totals.get(code, 0.0) + p
        if not clips:
            result[str(stream_index)] = None
            continue
        code, score = max(totals.items(), key=lambda item: item[1])
        entry = {"language": code, "prob": round(score / len(clips), 3), "clips": len(clips)}
        if code == "es":
            words = []
            for audio in clips:
                segments, _ = model.transcribe(audio, language="es", beam_size=1, vad_filter=True,
                                               condition_on_previous_text=False)
                words.extend(segment.text for segment in segments)
            entry["transcript"] = " ".join(words)
        result[str(stream_index)] = entry
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
