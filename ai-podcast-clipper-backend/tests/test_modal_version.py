"""One modal version range everywhere: requirements-local.txt (the venv), main.py's deploy
guard and transfer.py's private upload path. A deploy from an older modal on the PATH
(1.1.4 on 2026-12-05) puts that client inside the containers, and Modal retires old ones."""

import pathlib
import re
import sys

BACKEND = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

import main  # noqa: E402
import transfer  # noqa: E402


def pinned_range() -> tuple[str, str]:
    text = (BACKEND / "requirements-local.txt").read_text(encoding="utf-8")
    match = re.search(r"^modal>=([\d.]+),<([\d.]+)$", text, re.M)
    assert match, "requirements-local.txt pins modal as modal>=X,<Y"
    return match.group(1), match.group(2)


def test_deploy_guard_transfer_and_requirements_agree():
    low, high = pinned_range()
    assert tuple(int(p) for p in low.split(".")[:2]) == main.MODAL_MIN
    assert transfer.MODAL_TESTED == (low, high)


def test_old_modal_versions_are_refused():
    assert main.modal_too_old("1.1.4")
    assert main.modal_too_old("1.6.4")
    assert main.modal_too_old("0.77.0")
    assert main.modal_too_old("garbage")
    assert not main.modal_too_old("1.7.0")
    assert not main.modal_too_old("1.7.3")
    assert not main.modal_too_old("2.0.0")


def test_this_venv_can_deploy():
    import modal

    assert not main.modal_too_old(modal.__version__)
