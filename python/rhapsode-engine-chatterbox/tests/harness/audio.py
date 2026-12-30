"""Reference clips, and enough of soundfile to measure one, through the standard library's `wave`."""

from __future__ import annotations

import io
import types
import wave
from typing import Any


def clip(seconds: float = 6.0, fill: int = 0) -> bytes:
    """A WAV `seconds` long. `fill` is its every byte, so two clips can differ."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(24_000)
        out.writeframes(bytes([fill]) * int(seconds * 24_000) * 2)
    return buffer.getvalue()


def soundfile_module() -> types.ModuleType:
    """soundfile's `info`, for WAV only, through the standard library. Anything else is unreadable, as a
    file libsndfile could not decode is."""
    soundfile = types.ModuleType("soundfile")

    def info(source: Any) -> types.SimpleNamespace:
        with wave.open(source, "rb") as opened:
            return types.SimpleNamespace(frames=opened.getnframes(), samplerate=opened.getframerate())

    soundfile.info = info  # type: ignore[attr-defined]
    return soundfile
