"""yt-dlp kept current (ytdlp_update.py) and YouTube's player warning noted on the job
(downloader.YtdlpLog, youtube.note_player_trouble). No test runs pip or reaches YouTube."""

import json
import os
import pathlib
import subprocess
import sys
import time

import pytest

import downloader
import pipeline
import youtube
import ytdlp_update
from jobstore import Job

N_CHALLENGE = ('[youtube] [jsc] Error solving n challenge request using "node" provider: Error running node '
               "process (returncode: 1): <anonymous_script>:4345\nTypeError: a.addOnDisposeCallback is not a function")
MISSING = ("[youtube] QSWCHXccCC4: n challenge solving failed: Some formats may be missing. Ensure you have "
           "a supported JavaScript runtime")


@pytest.fixture
def updates_on(monkeypatch):
    monkeypatch.setenv("YTDLP_AUTO_UPDATE", "on")


@pytest.fixture
def job(tmp_path):
    return Job.create(tmp_path, "youtube", "A podcast", youtube_url="https://youtu.be/abc")


def iso(seconds_ago: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - seconds_ago))


class Pip:
    def __init__(self, versions, returncode=0, raises=None, stderr=""):
        self.calls = 0
        self.versions = versions
        self.returncode, self.raises, self.stderr = returncode, raises, stderr

    def __call__(self):
        self.calls += 1
        if self.raises:
            raise self.raises
        return subprocess.CompletedProcess(["pip"], self.returncode, stdout="", stderr=self.stderr)


def versions(monkeypatch, *values):
    sequence = list(values)
    monkeypatch.setattr(ytdlp_update, "installed_version", lambda: sequence.pop(0) if len(sequence) > 1
                        else sequence[0])


# --------------------------------------------------------------------------- #
# The warning, caught through yt-dlp's logger
# --------------------------------------------------------------------------- #

def test_logger_keeps_yt_dlp_output_and_notes_the_player_warning(capsys):
    import yt_dlp

    with yt_dlp.YoutubeDL({"logger": downloader.YtdlpLog()}) as ydl:
        ydl.to_screen("[youtube] abc: Downloading webpage")
        ydl.report_warning(N_CHALLENGE)
        ydl.report_warning(MISSING)
        ydl.report_warning("Falling back to generic n function search")
    out, err = capsys.readouterr()
    assert "[youtube] abc: Downloading webpage" in out
    assert "WARNING: [youtube] [jsc] Error solving n challenge" in err      # runner.log reads as before
    line = downloader.player_trouble()
    assert line == MISSING                                  # what it cost, before the solver's details
    assert downloader.player_trouble() is None
    downloader.YtdlpLog().warning(N_CHALLENGE)
    line = downloader.player_trouble()
    assert "addOnDisposeCallback" in line and "\n" not in line and len(line) <= 300


def test_other_warnings_are_not_player_trouble():
    log = downloader.YtdlpLog()
    log.warning("[youtube] abc: Some web client https formats have been skipped as they are missing a url")
    log.debug("[debug] proxy map: {}")
    assert downloader.player_trouble() is None


def test_download_options_use_the_logger():
    assert isinstance(downloader.ydl_options(pathlib.Path("."))["logger"], downloader.YtdlpLog)


# --------------------------------------------------------------------------- #
# When a check is due
# --------------------------------------------------------------------------- #

CLOCK = 1_795_000_000.0       # a fixed "now": parametrize values are built when the tests are collected,
                              # minutes before a long suite reaches them


def at(seconds_ago: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(CLOCK - seconds_ago))


@pytest.mark.parametrize("status, due", [
    ({}, True),
    ({"checkedAt": at(10 * 3600)}, False),
    ({"checkedAt": at(21 * 3600)}, True),
    ({"checkedAt": at(2 * 3600), "troubleSince": at(3600)}, True),
    ({"checkedAt": at(30 * 60), "troubleSince": at(600)}, False),
    ({"checkedAt": at(15 * 60), "troubleSince": at(600), "troubleFailed": True}, True),
    ({"checkedAt": at(5 * 60), "troubleSince": at(60), "troubleFailed": True}, False),
    ({"checkedAt": "not a date"}, True),
])
def test_is_due(status, due):
    assert ytdlp_update.is_due(status, now=CLOCK) is due


# --------------------------------------------------------------------------- #
# The update before a YouTube run
# --------------------------------------------------------------------------- #

def test_off_by_default_in_tests_and_never_runs_pip(job):
    pip = Pip(["2026.11.23"])
    assert ytdlp_update.before_youtube_run(job, pip=pip) is None
    assert pip.calls == 0


def test_update_installs_a_newer_version_and_records_it(job, updates_on, monkeypatch):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    versions(monkeypatch, "2026.10.26", "2026.11.23")
    ytdlp_update.write_status(troubleSince=iso(7200), lastWarning=MISSING, checkedAt=iso(7200))
    pip = Pip(None)
    assert ytdlp_update.before_youtube_run(job, pip=pip) == {"from": "2026.10.26", "to": "2026.11.23", "ok": True}
    status = ytdlp_update.read_status()
    assert status["version"] == "2026.11.23" and status["previous"] == "2026.10.26" and status["ok"] is True
    assert status["troubleSince"] is None                  # the next download says whether it reads the player
    assert not ytdlp_update.lock_file().exists()
    # Checked now: the next run doesn't run pip again.
    assert ytdlp_update.before_youtube_run(job, pip=pip) is None and pip.calls == 1


def test_already_newest_keeps_the_trouble_mark(job, updates_on, monkeypatch, capsys):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    versions(monkeypatch, "2026.11.23")
    ytdlp_update.mark_trouble(MISSING, failed=True)
    assert ytdlp_update.before_youtube_run(job, pip=Pip(None))["ok"] is True
    status = ytdlp_update.read_status()
    assert status["troubleSince"] and status["troubleFailed"] is None     # hourly from here
    assert "yt-dlp 2026.11.23 is the newest" in capsys.readouterr().out


def test_pip_failure_or_timeout_never_stops_the_run(job, updates_on, monkeypatch, capsys):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    versions(monkeypatch, "2026.10.26")
    result = ytdlp_update.before_youtube_run(
        job, pip=Pip(None, returncode=1, stderr="ERROR: Could not find a version\nERROR: No network"))
    assert result == {"from": "2026.10.26", "to": "2026.10.26", "ok": False}
    assert ytdlp_update.read_status()["error"] == "ERROR: No network"
    assert "yt-dlp update failed (ERROR: No network); continuing with 2026.10.26" in capsys.readouterr().out

    ytdlp_update.write_status(checkedAt=None)
    timeout = subprocess.TimeoutExpired("pip", 150)
    assert ytdlp_update.before_youtube_run(job, pip=Pip(None, raises=timeout))["ok"] is False
    ytdlp_update.write_status(checkedAt=None)
    assert ytdlp_update.before_youtube_run(job, pip=Pip(None, raises=OSError("no python"))) is None
    assert not ytdlp_update.lock_file().exists()


def test_skipped_while_another_video_is_running(job, updates_on, monkeypatch, tmp_path, capsys):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    other = Job.create(tmp_path, "youtube", "Another", youtube_url="https://youtu.be/xyz")
    other.update(status="downloading", pid=os.getpid())
    pip = Pip(None)
    assert ytdlp_update.before_youtube_run(job, pip=pip) is None and pip.calls == 0
    assert f"another video is running ({other.id})" in capsys.readouterr().out
    other.update(status="done")
    versions(monkeypatch, "2026.11.23")
    assert ytdlp_update.before_youtube_run(job, pip=pip) is not None and pip.calls == 1


def test_skipped_once_yt_dlp_is_loaded_in_this_process(job, updates_on, monkeypatch):
    monkeypatch.setitem(sys.modules, "yt_dlp", object())
    pip = Pip(None)
    assert ytdlp_update.before_youtube_run(job, pip=pip) is None and pip.calls == 0


def test_waits_for_another_runs_update(job, updates_on, monkeypatch):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    ytdlp_update.lock_file().write_text("123")
    ytdlp_update.write_status(checkedAt=iso(60))               # the other run is checking right now
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        if len(slept) == 3:
            ytdlp_update.lock_file().unlink()

    pip = Pip(None)
    assert ytdlp_update.before_youtube_run(job, pip=pip, sleep=sleep) is None
    assert len(slept) == 3 and pip.calls == 0


def test_a_stale_lock_is_ignored(job, updates_on, monkeypatch):
    monkeypatch.delitem(sys.modules, "yt_dlp", raising=False)
    versions(monkeypatch, "2026.11.23")
    lock = ytdlp_update.lock_file()
    lock.write_text("123")
    old = time.time() - ytdlp_update.LOCK_STALE_SECONDS - 60
    os.utime(lock, (old, old))
    assert ytdlp_update.before_youtube_run(job, pip=Pip(None), sleep=lambda s: None)["ok"] is True


def test_pythonw_runs_pip_with_python_exe(monkeypatch, tmp_path):
    (tmp_path / "pythonw.exe").write_text("")
    (tmp_path / "python.exe").write_text("")
    monkeypatch.setattr(sys, "executable", str(tmp_path / "pythonw.exe"))
    assert ytdlp_update.python_exe() == str(tmp_path / "python.exe")


def test_start_run_updates_only_for_youtube(job, tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(ytdlp_update, "before_youtube_run", lambda j: seen.append(j.id))
    for name in ("cancel_stale_call", "sweep_remote", "clear_old_downloads"):
        monkeypatch.setattr(pipeline, name, lambda *a, **k: None)
    pipeline.start_run(job, None, False)
    upload = Job.create(tmp_path, "upload", "file.mp4")
    pipeline.start_run(upload, None, False)
    assert seen == [job.id]


# --------------------------------------------------------------------------- #
# The note on the job
# --------------------------------------------------------------------------- #

def fake_download(monkeypatch, warnings=(), info=None, error=None):
    def download(url, folder, **kwargs):
        log = downloader.YtdlpLog()
        for warning in warnings:
            log.warning(warning)
        if error:
            raise RuntimeError(error)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "input.mp4").write_bytes(b"video")
        return info or {"title": "A podcast", "height": 1080, "format_id": "137+140"}

    monkeypatch.setattr(downloader, "download", download)
    monkeypatch.setattr(youtube, "DOWNLOADS_DIR", pathlib.Path(os.environ.get("VIDEO_CACHE_DIR")) / "dl")


def test_a_download_with_the_warning_is_noted_then_cleared_by_a_clean_one(job, monkeypatch):
    fake_download(monkeypatch, [N_CHALLENGE, MISSING])
    youtube.download_youtube(job)
    note = job.data["youtubeTrouble"]
    assert note["height"] == 1080 and note["format"] == "137+140" and note["failed"] is False
    assert "n challenge" in note["warning"]
    assert ytdlp_update.read_status()["troubleSince"]
    saved = json.loads((job.dir / "job.json").read_text(encoding="utf-8"))
    assert saved["youtubeTrouble"]["height"] == 1080

    fake_download(monkeypatch)
    youtube.download_youtube(job)
    assert job.data["youtubeTrouble"] is None
    assert not ytdlp_update.read_status().get("troubleSince")


def test_the_audio_downloads_warning_counts_for_the_run(job, monkeypatch):
    downloader.YtdlpLog().warning(MISSING)          # the audio-first download, earlier in the run
    fake_download(monkeypatch)
    youtube.download_youtube(job)
    assert "formats may be missing" in job.data["youtubeTrouble"]["warning"]


def test_a_failed_download_on_the_player_is_noted_and_rechecked_soon(job, monkeypatch):
    fake_download(monkeypatch, error="ERROR: [youtube] abc: No video formats found!")
    with pytest.raises(RuntimeError):
        youtube.download_youtube(job)
    assert job.data["youtubeTrouble"]["failed"] is True
    assert ytdlp_update.read_status()["troubleFailed"] is True


def test_a_network_failure_is_not_player_trouble(job, monkeypatch):
    fake_download(monkeypatch, error="ERROR: Read timed out")
    with pytest.raises(RuntimeError):
        youtube.download_youtube(job)
    assert not job.data.get("youtubeTrouble")
