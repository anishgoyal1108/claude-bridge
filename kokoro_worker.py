#!/usr/bin/env python
"""
kokoro_worker.py — a long-lived Kokoro TTS process.

Runs under ~/.venvs/ireader-kokoro (the IReader venv), NOT the bridge venv: that venv
already has kokoro + misaki + a CUDA torch, and duplicating a 3 GB torch install into
the bridge just to call one function would be silly.

Why a persistent worker at all: KPipeline init costs ~1.4 s. Paying that per request
would put a 1.4 s floor under every sentence and make sentence-by-sentence playback
stutter. Held warm, a sentence synthesises in tens of milliseconds.

Protocol — one JSON object per line on stdin:
    {"id": "1", "text": "...", "voice": "af_bella", "speed": 1.0, "out": "/tmp/x.wav"}
One JSON object per line on stdout:
    {"id": "1", "ok": true, "seconds": 3.2}
    {"id": "1", "ok": false, "error": "..."}
Audio goes to `out` as 24 kHz mono WAV; the caller owns that file.
"""

import json
import sys
import traceback

import numpy as np
import soundfile as sf
import torch
from kokoro import KPipeline

SAMPLE_RATE = 24000


def main() -> None:
    device = "cuda" if torch.cuda.is_available() else "cpu"
    pipelines: dict[str, KPipeline] = {}

    def pipeline_for(lang: str) -> KPipeline:
        if lang not in pipelines:
            pipelines[lang] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M",
                                        device=device)
        return pipelines[lang]

    pipeline_for("a")  # warm the common case before announcing readiness
    print(json.dumps({"ready": True, "device": device}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        rid = req.get("id")
        try:
            voice = req.get("voice") or "af_bella"
            # Kokoro voice ids encode language in the first letter: a=en-US, b=en-GB…
            pipe = pipeline_for(voice[0] if voice[:1].isalpha() else "a")
            chunks = []
            for _gs, _ps, audio in pipe(req["text"], voice=voice,
                                        speed=float(req.get("speed") or 1.0)):
                chunks.append(audio.detach().cpu().numpy()
                              if hasattr(audio, "detach") else np.asarray(audio))
            if not chunks:
                raise RuntimeError("kokoro produced no audio for this text")
            audio = np.concatenate(chunks)
            sf.write(req["out"], audio, SAMPLE_RATE)
            print(json.dumps({"id": rid, "ok": True,
                              "seconds": round(len(audio) / SAMPLE_RATE, 3)}), flush=True)
        except Exception as e:  # never die on one bad request
            print(json.dumps({"id": rid, "ok": False,
                              "error": f"{type(e).__name__}: {e}",
                              "trace": traceback.format_exc()[-400:]}), flush=True)


if __name__ == "__main__":
    main()
