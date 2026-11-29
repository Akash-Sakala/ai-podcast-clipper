"""Keep yt-dlp current on this laptop. YouTube changes its player every few weeks and an
older yt-dlp then can't fully read it ("n challenge solving failed", "Some formats may be
missing"): downloads fall back to fewer formats, or fail outright.

Before a YouTube run, at most once every UPDATE_EVERY_HOURS (or every RECHECK_HOURS after a
run that met that warning), the runner upgrades yt-dlp and its challenge solver with pip:
`pip install -U "yt-dlp[default]"`. It runs before yt-dlp is imported in this process, never
while another run is using yt-dlp, and never fails a run. YTDLP_AUTO_UPDATE=off turns it off.

The last check is kept in <app data root>/ytdlp-update.json, which the Settings page shows.
Laptop only: nothing here goes to Modal.
"""

from __future__ import annotations

import datetime as dt
import importlib
import importlib.metadata
import json
import os
import pathlib
import subprocess
import sys
import time
from collections.abc import Callable

import settings
from jobstore import app_data_root, log, now_iso, pid_alive

UPDATE_EVERY_HOURS = 20          # a daily run always qualifies
RECHECK_HOURS = 1                # after a run that met the player warning
RECHECK_FAILED_HOURS = 0.15      # after a download that failed on it (Try again a few minutes later)
PIP_TIMEOUT_SECONDS = 150
LOCK_STALE_SECONDS = 300         # a lock left by a runner that was killed mid-update
WAIT_FOR_OTHER_SECONDS = 160
ACTIVE_STATUSES = ("queued", "downloading", "uploading", "processing", "transcribing", "selecting",
                   "rendering", "saving")
PACKAGE = "yt-dlp[default]"      # [default] brings the YouTube challenge solver (yt-dlp-ejs)


def status_file() -> pathlib.Path:
    return app_data_root() / "ytdlp-update.json"


def lock_file() -> pathlib.Path:
    return app_data_root() / "ytdlp-update.lock"


def enabled() -> bool:
    return settings.get_switch("YTDLP_AUTO_UPDATE", True)


def installed_version() -> str | None:
    importlib.invalidate_caches()
    try:
        return importlib.metadata.version("yt-dlp")
    except importlib.metadata.PackageNotFoundError:
        return None


def read_status() -> dict:
    try:
        data = json.loads(status_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_status(**fields) -> None:
    data = {**read_status(), **fields}
    try:
        status_file().parent.mkdir(parents=True, exist_ok=True)
        tmp = status_file().with_name(f"ytdlp-update.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        os.replace(tmp, status_file())
    except OSError as exc:
        log(f"Could not save the yt-dlp check ({exc})")


def _age_hours(stamp: str | None, now: float) -> float:
    if not stamp:
        return float("inf")
    try:
        when = dt.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return float("inf")
    return (now - when) / 3600


def is_due(status: dict, now: float | None = None) -> bool:
    """A check is due UPDATE_EVERY_HOURS after the last one, or RECHECK_HOURS after it when a
    run since then met YouTube's player warning (mark_trouble)."""
    age = _age_hours(status.get("checkedAt"), now or time.time())
    if status.get("troubleFailed"):
        return age >= RECHECK_FAILED_HOURS
    return age >= (RECHECK_HOURS if status.get("troubleSince") else UPDATE_EVERY_HOURS)


def mark_trouble(warning: str, failed: bool = False) -> None:
    """A download met YouTube's player warning: check for a newer yt-dlp sooner (RECHECK_HOURS,
    or RECHECK_FAILED_HOURS when the download failed)."""
    write_status(troubleSince=read_status().get("troubleSince") or now_iso(), lastWarning=warning[:300],
                 troubleFailed=bool(failed) or bool(read_status().get("troubleFailed")))


def clear_trouble() -> None:
    if read_status().get("troubleSince"):
        write_status(troubleSince=None, lastWarning=None, troubleFailed=None)


def other_runs_active(data_dir: pathlib.Path, current_job: str) -> list[str]:
    """Jobs whose runner is alive (they may be using yt-dlp right now)."""
    busy = []
    jobs = data_dir / "jobs"
    if not jobs.is_dir():
        return busy
    for folder in jobs.iterdir():
        if folder.name == current_job:
            continue
        try:
            data = json.loads((folder / "job.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("status") in ACTIVE_STATUSES and data.get("pid") \
                and pid_alive(data["pid"]):
            busy.append(folder.name)
    return busy


def python_exe() -> str:
    """The venv's python.exe: the app starts the runner with pythonw.exe, which has no
    console for pip to write to."""
    exe = pathlib.Path(sys.executable)
    if exe.name.lower() == "pythonw.exe" and exe.with_name("python.exe").exists():
        return str(exe.with_name("python.exe"))
    return str(exe)


def run_pip(timeout: float = PIP_TIMEOUT_SECONDS) -> subprocess.CompletedProcess:
    command = [python_exe(), "-m", "pip", "install", "--upgrade", PACKAGE, "--disable-pip-version-check",
               "--no-input", "--timeout", "15", "--retries", "1"]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(command, capture_output=True, text=True, timeout=timeout, creationflags=flags)


def _take_lock() -> bool:
    lock = lock_file()
    try:
        lock.parent.mkdir(parents=True, exist_ok=True)
        if lock.exists() and time.time() - lock.stat().st_mtime > LOCK_STALE_SECONDS:
            lock.unlink()
        with open(lock, "x", encoding="utf-8") as handle:
            handle.write(str(os.getpid()))
        return True
    except OSError:
        return False


def _wait_for_other_update(sleep: Callable[[float], None]) -> None:
    """Another runner is upgrading yt-dlp: don't import it half-installed."""
    lock = lock_file()
    deadline = time.time() + WAIT_FOR_OTHER_SECONDS
    if lock.exists():
        log("Waiting for another run's yt-dlp update")
    while lock.exists() and time.time() < deadline:
        if time.time() - lock.stat().st_mtime > LOCK_STALE_SECONDS:
            return
        sleep(1.0)


def before_youtube_run(job, *, pip: Callable[[], subprocess.CompletedProcess] = run_pip,
                       sleep: Callable[[float], None] = time.sleep, now: float | None = None) -> dict | None:
    """Upgrade yt-dlp when a check is due. Returns what happened ({"from", "to", "ok"}) or None
    when nothing ran. Never raises."""
    try:
        if not enabled():
            return None
        _wait_for_other_update(sleep)
        status = read_status()
        if not is_due(status, now):
            return None
        if "yt_dlp" in sys.modules:
            log("yt-dlp is already loaded in this run: its update waits for the next run")
            return None
        busy = other_runs_active(job.dir.parent.parent, job.id)
        if busy:
            log(f"yt-dlp update skipped: another video is running ({busy[0]}); the next run checks")
            return None
        if not _take_lock():
            return None
        try:
            return _update(job, pip)
        finally:
            try:
                lock_file().unlink()
            except OSError:
                pass
    except Exception as exc:  # noqa: BLE001 - an update must never stop a run
        log(f"yt-dlp update skipped ({type(exc).__name__}: {exc})")
        return None


def _update(job, pip: Callable[[], subprocess.CompletedProcess]) -> dict:
    before = installed_version()
    job.update(message="Checking for a newer yt-dlp")
    started = time.time()
    try:
        done = pip()
        ok = done.returncode == 0
        detail = "" if ok else ((done.stderr or done.stdout or "").strip().splitlines() or ["no output"])[-1]
    except subprocess.TimeoutExpired:
        ok, detail = False, f"pip took over {PIP_TIMEOUT_SECONDS} s"
    after = installed_version()
    took = time.time() - started
    if not ok:
        log(f"yt-dlp update failed ({detail[:200]}); continuing with {before} ({took:.0f}s)")
    elif after != before:
        log(f"yt-dlp updated: {before} -> {after} ({took:.0f}s)")
    else:
        log(f"yt-dlp {after} is the newest ({took:.0f}s)")
    # A check that found nothing newer ends the "failed" fast path: hourly from here.
    fields = {"checkedAt": now_iso(), "version": after, "ok": ok, "error": None if ok else detail[:300],
              "troubleFailed": None}
    if ok and after != before:
        # A new version may read the new player: the next download says whether it does.
        fields.update(updatedAt=fields["checkedAt"], previous=before, troubleSince=None, lastWarning=None,
                      troubleFailed=None)
    write_status(**fields)
    return {"from": before, "to": after, "ok": ok}
