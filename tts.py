"""
tts.py — OpenAI /v1/audio/speech in front of a warm local Kokoro worker.

Point obsidian-aloud-tts's "OpenAI Compatible (Advanced)" setting at the bridge and it
streams your notes sentence by sentence through Kokoro on the 5090.

The worker is held warm because aloud-tts issues one request per sentence; a cold
KPipeline (~1.4 s) per sentence would make playback stutter. Warm, a sentence costs
tens of milliseconds, which is what makes read-ahead-while-playing actually work.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import tempfile
import uuid
from pathlib import Path

KOKORO_PYTHON = os.environ.get(
    "CLAUDE_BRIDGE_KOKORO_PYTHON",
    str(Path.home() / ".venvs/ireader-kokoro/bin/python"))
WORKER = str(Path(__file__).with_name("kokoro_worker.py"))
DEFAULT_VOICE = os.environ.get("CLAUDE_BRIDGE_KOKORO_VOICE", "af_bella")
FFMPEG = shutil.which("ffmpeg")

# aloud-tts sends OpenAI's voice names. Map them onto real Kokoro voices rather than
# 400-ing; anything that already looks like a Kokoro id (xx_name) passes through, so
# you can request af_heart or bf_emma directly. Unmapped ids download on first use.
OPENAI_VOICES = {
    "alloy": "af_bella",   "echo": "am_michael", "fable": "bf_emma",
    "onyx": "am_adam",     "nova": "af_nicole",  "shimmer": "af_sarah",
    "ash": "am_adam",      "sage": "af_bella",   "coral": "af_nicole",
    "ballad": "bm_george", "verse": "am_michael",
}

# WAV is what Kokoro gives us; everything else goes through ffmpeg.
CONTENT_TYPES = {
    "wav": "audio/wav", "mp3": "audio/mpeg", "opus": "audio/ogg",
    "aac": "audio/aac", "flac": "audio/flac", "pcm": "audio/L16",
}
FFMPEG_ARGS = {
    "mp3": ["-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3"],
    "opus": ["-c:a", "libopus", "-b:a", "64k", "-f", "ogg"],
    "aac": ["-c:a", "aac", "-b:a", "128k", "-f", "adts"],
    "flac": ["-c:a", "flac", "-f", "flac"],
    "pcm": ["-f", "s16le", "-acodec", "pcm_s16le"],
}


class TTSError(RuntimeError):
    pass


def resolve_voice(name: str | None) -> str:
    v = (name or "").strip()
    if not v:
        return DEFAULT_VOICE
    if v in OPENAI_VOICES:
        return OPENAI_VOICES[v]
    return v  # already a Kokoro id, or the user knows what they want


class KokoroWorker:
    """One warm subprocess, serialised by a lock (it processes one request at a time)."""

    def __init__(self) -> None:
        self.proc: asyncio.subprocess.Process | None = None
        self.lock = asyncio.Lock()
        self.device: str | None = None
        self.tmp = Path(tempfile.mkdtemp(prefix="claude-bridge-tts-"))

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def start(self) -> None:
        if self.alive:
            return
        if not Path(KOKORO_PYTHON).exists():
            raise TTSError(f"kokoro interpreter not found at {KOKORO_PYTHON}")
        self.proc = await asyncio.create_subprocess_exec(
            KOKORO_PYTHON, WORKER,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, limit=1024 * 1024,
        )
        assert self.proc.stdout
        # Model load takes a few seconds; wait for the readiness line before serving.
        try:
            line = await asyncio.wait_for(self.proc.stdout.readline(), timeout=180)
        except asyncio.TimeoutError:
            raise TTSError("kokoro worker did not become ready within 180s")
        try:
            hello = json.loads(line)
        except json.JSONDecodeError:
            err = (await self.proc.stderr.read(600)).decode(errors="replace") if self.proc.stderr else ""
            raise TTSError(f"kokoro worker failed to start: {err[-400:]}")
        self.device = hello.get("device")

    async def synth(self, text: str, voice: str, speed: float, timeout: float = 120) -> bytes:
        async with self.lock:
            for attempt in (1, 2):
                await self.start()
                assert self.proc and self.proc.stdin and self.proc.stdout
                rid = uuid.uuid4().hex
                out = self.tmp / f"{rid}.wav"
                req = {"id": rid, "text": text, "voice": voice,
                       "speed": speed, "out": str(out)}
                try:
                    self.proc.stdin.write(json.dumps(req).encode() + b"\n")
                    await self.proc.stdin.drain()
                    line = await asyncio.wait_for(self.proc.stdout.readline(), timeout)
                except (BrokenPipeError, ConnectionResetError):
                    await self.stop()
                    if attempt == 1:
                        continue
                    raise TTSError("kokoro worker died")
                except asyncio.TimeoutError:
                    await self.stop()  # a wedged worker poisons every later request
                    raise TTSError(f"kokoro did not respond within {timeout:.0f}s")
                if not line:
                    await self.stop()
                    if attempt == 1:
                        continue
                    raise TTSError("kokoro worker closed its output")
                resp = json.loads(line)
                if not resp.get("ok"):
                    raise TTSError(resp.get("error", "kokoro failed"))
                try:
                    return out.read_bytes()
                finally:
                    out.unlink(missing_ok=True)
            raise TTSError("unreachable")

    async def stop(self) -> None:
        proc, self.proc = self.proc, None
        if proc is None:
            return
        try:
            if proc.stdin and not proc.stdin.is_closing():
                proc.stdin.close()
            await asyncio.wait_for(proc.wait(), timeout=10)
        except (asyncio.TimeoutError, BrokenPipeError, ConnectionResetError):
            try:
                proc.kill()
            except ProcessLookupError:
                pass


async def transcode(wav: bytes, fmt: str) -> bytes:
    if fmt == "wav":
        return wav
    if not FFMPEG:
        raise TTSError(f"ffmpeg is required to produce {fmt}")
    proc = await asyncio.create_subprocess_exec(
        FFMPEG, "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
        *FFMPEG_ARGS[fmt], "pipe:1",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, limit=64 * 1024 * 1024)
    out, err = await proc.communicate(wav)
    if proc.returncode != 0 or not out:
        raise TTSError(f"ffmpeg failed: {err.decode(errors='replace')[-200:]}")
    return out
