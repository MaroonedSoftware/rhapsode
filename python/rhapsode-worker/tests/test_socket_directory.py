"""The directory a worker's socket goes in has to be this user's alone. protocol.md § 2."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from rhapsode_worker.listen import StartupError, own_directory

pytestmark = pytest.mark.skipif(not hasattr(os, "getuid"), reason="this platform has no uids")


def test_one_that_does_not_exist_is_made_for_this_user_alone(tmp_path: Path) -> None:
    made = tmp_path / "sockets"
    own_directory(str(made))
    assert oct(made.stat().st_mode & 0o777) == "0o700"


@pytest.mark.parametrize("mode", [0o755, 0o770, 0o701, 0o777])
def test_one_open_to_others_is_refused_saying_how_to_mend_it(tmp_path: Path, mode: int) -> None:
    shared = tmp_path / "sockets"
    shared.mkdir()
    shared.chmod(mode)
    with pytest.raises(StartupError, match=f"chmod 700 {shared}"):
        own_directory(str(shared))


def test_one_another_user_made_first_is_refused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A test cannot chown, so it asks as somebody else about a directory this user owns.
    tmp_path.chmod(0o700)
    monkeypatch.setattr(os, "getuid", lambda: tmp_path.stat().st_uid + 1)
    with pytest.raises(StartupError, match="belongs to another user"):
        own_directory(str(tmp_path))
