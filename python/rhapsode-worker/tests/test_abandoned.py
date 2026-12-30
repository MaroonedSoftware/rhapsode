"""A synthesis the client abandoned still holds the device until it ends. protocol.md § 3.

A model's `generate()` is one blocking call. A client that hangs up stops the stream, but the call
runs to its end on a thread, on the device. The worker used to let the next load, unload or synthesis
go ahead the moment the request was gone: measured with Dia on Metal, a load that started while an
abandoned generation was still running killed the process with "failed assertion _status <
MTLCommandBufferStatusCommitted".
"""

from __future__ import annotations

import contextlib
import json
import threading
import time
import urllib.request
from collections.abc import Iterator
from pathlib import Path

import pytest
from conftest import await_handshake, spawn, stop, url_for


@pytest.fixture
def blocking(tmp_path: Path) -> Iterator[tuple[str, Path]]:
    events = tmp_path / "events"
    process = spawn(
        module="engines.blocking",
        engine="blocking",
        env={"RHAPSODE_TEST_EVENTS": str(events), "RHAPSODE_TEST_SECONDS": "2"},
    )
    try:
        yield url_for(await_handshake(process)), events
    finally:
        stop(process)


def post(base: str, path: str, body: dict[str, object], timeout: float = 30) -> int:
    request = urllib.request.Request(
        f"{base}{path}", data=json.dumps(body).encode(), headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return int(response.status)


def abandon(base: str, body: dict[str, object]) -> None:
    """Ask for audio, then hang up while the engine is still inside its one blocking call."""
    with contextlib.suppress(OSError):
        post(base, "/speak", body, timeout=0.5)


def events(path: Path) -> list[str]:
    return [line.split(" ", 1)[1] for line in path.read_text().splitlines()]


@pytest.mark.parametrize("stream", [False, True])
def test_an_unload_waits_for_an_abandoned_synthesis_to_end(blocking: tuple[str, Path], stream: bool) -> None:
    base, path = blocking
    post(base, "/load", {"variant": "only"})
    abandon(base, {"text": "x", "stream": stream})
    post(base, "/unload", {})
    assert events(path) == ["load only", "speak begins", "speak ends", "unload"]


def test_a_load_of_another_variant_waits_too(blocking: tuple[str, Path]) -> None:
    base, path = blocking
    post(base, "/load", {"variant": "only"})
    abandon(base, {"text": "x", "stream": False})
    post(base, "/load", {"variant": "other"})
    assert events(path) == ["load only", "speak begins", "speak ends", "unload", "load other"]


def test_the_next_synthesis_waits_for_the_abandoned_one(blocking: tuple[str, Path]) -> None:
    # One model, one utterance at a time is what `concurrency = 1` promises, and an abandoned
    # synthesis is still an utterance on the device.
    base, path = blocking
    post(base, "/load", {"variant": "only"})
    abandon(base, {"text": "x", "stream": False})
    assert post(base, "/speak", {"text": "y", "stream": False}) == 200
    assert events(path) == ["load only", "speak begins", "speak ends", "speak begins", "speak ends"]


@pytest.fixture
def slow(tmp_path: Path) -> Iterator[tuple[str, Path]]:
    """200 chunks, 20 ms apart, with the number it has reached in a file."""
    progress = tmp_path / "progress"
    process = spawn(
        module="engines.failing",
        engine="failing",
        env={"RHAPSODE_TEST_MODE": "slow", "RHAPSODE_TEST_PROGRESS": str(progress)},
    )
    try:
        yield url_for(await_handshake(process)), progress
    finally:
        stop(process)


@pytest.mark.parametrize("path", ["/speak", "/voices/one/preview"])
def test_a_buffered_synthesis_stops_when_the_client_goes(slow: tuple[str, Path], path: str) -> None:
    # A streamed answer has Starlette's disconnect listener. A buffered one had nothing listening, so
    # it ran to the end of a line nobody would hear and held the slot for all of it.
    base, progress = slow
    post(base, "/load", {})
    with contextlib.suppress(OSError):
        if path == "/speak":
            post(base, path, {"text": "x", "stream": False}, timeout=0.5)
        else:
            urllib.request.urlopen(f"{base}{path}", timeout=0.5)
    time.sleep(1)
    reached = int(progress.read_text() or 0)
    time.sleep(0.5)
    assert int(progress.read_text() or 0) == reached
    assert reached < 199


def test_a_request_whose_client_left_the_queue_is_never_spoken(blocking: tuple[str, Path]) -> None:
    base, path = blocking
    post(base, "/load", {"variant": "only"})
    first = threading.Thread(target=post, args=(base, "/speak", {"text": "x", "stream": False}))
    first.start()
    time.sleep(0.3)
    abandon(base, {"text": "nobody is listening", "stream": False})
    first.join()
    post(base, "/unload", {})
    assert events(path) == ["load only", "speak begins", "speak ends", "unload"]


@pytest.mark.parametrize("path", ["/speak", "/voices/one/preview"])
def test_a_queued_request_is_never_spoken_on_an_unloaded_model(tmp_path: Path, path: str) -> None:
    # It loaded the model, waited for a slot, and never looked again. An unload that arrived while it
    # waited saw nothing running, so the two ran together: `engine.speak` during `engine.unload`.
    log = tmp_path / "events"
    process = spawn(
        module="engines.blocking",
        engine="blocking",
        env={
            "RHAPSODE_TEST_EVENTS": str(log),
            "RHAPSODE_TEST_SECONDS": "1",
            "RHAPSODE_TEST_UNLOAD_SECONDS": "1",
        },
    )
    statuses: list[int] = []

    def ask(where: str) -> None:
        if where == "/speak":
            statuses.append(post(base, where, {"text": "x", "stream": False}))
        else:
            with urllib.request.urlopen(f"{base}{where}", timeout=30) as response:
                statuses.append(int(response.status))

    try:
        base = url_for(await_handshake(process))
        post(base, "/load", {"variant": "only"})
        threads = [threading.Thread(target=ask, args=(where,)) for where in ("/speak", path)]
        for thread in threads:
            thread.start()
            time.sleep(0.2)
        post(base, "/unload", {})
        for thread in threads:
            thread.join()
    finally:
        stop(process)

    assert statuses == [200, 200]
    loaded = speaking = False
    for name in events(log):
        if name in ("speak begins", "unload"):
            assert loaded and not speaking, events(log)
        if name.startswith("load"):
            loaded = True
        elif name == "unload":
            loaded = False
        elif name.startswith("speak"):
            speaking = name == "speak begins"
