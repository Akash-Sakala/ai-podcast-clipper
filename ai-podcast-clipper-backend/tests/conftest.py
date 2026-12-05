"""Shared test setup: no test may reach YouTube or SponsorBlock or run pip, kept videos
(videostore.py) go to a temporary folder, never the real home directory, and the
ranking settings are the code's defaults whatever the developer's .env says."""

import os
import pathlib
import sys
import urllib.request

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

# Ranking settings are read once, when moments.py is imported, and the developer's .env
# may hold other values (an older CLIP_MAX_SECONDS=60, say). The tests expect the code's
# defaults, so pin them before any test module imports moments.
os.environ.update({"CLIP_MIN_SECONDS": "30", "CLIP_MAX_SECONDS": "120", "CLIP_GRACE_SECONDS": "5",
                   "MIN_CLIPS": "3", "SCORE_PROFILE": "value",
                   "GEMINI_TIMEOUT_SECONDS": "75", "RANKING_TIME_LIMIT_SECONDS": "240"})

import downloader  # noqa: E402
import replay  # noqa: E402
import settings  # noqa: E402
import youtube  # noqa: E402
import ytdlp_update  # noqa: E402


@pytest.fixture
def one_window(monkeypatch):
    """Ranking reads the whole fake video in one proposal call (videos up to 45 min), as it
    did before 15-minute pieces: for tests whose fake Gemini gives one answer per video."""
    import moments

    monkeypatch.setattr(moments, "SINGLE_WINDOW_MAX_S", 45 * 60)
    monkeypatch.setattr(moments, "WINDOW_S", 30 * 60)


@pytest.fixture(autouse=True)
def no_end_cards(monkeypatch):
    """Runs in tests make no end cards (endcard.py) unless a test turns them on."""
    monkeypatch.setattr(settings, "END_CARD", False)


@pytest.fixture(autouse=True)
def no_network_signals(monkeypatch):
    def offline(*args, **kwargs):
        raise RuntimeError("network is disabled in tests")

    monkeypatch.setattr(replay, "fetch_youtube", offline)
    monkeypatch.setattr(urllib.request, "urlopen", offline)   # SponsorBlock


@pytest.fixture(autouse=True)
def no_ytdlp_updates(monkeypatch, tmp_path_factory):
    """No test runs pip: yt-dlp updates are off and their status file is a temp file."""
    folder = tmp_path_factory.mktemp("ytdlp-update")
    monkeypatch.setenv("YTDLP_AUTO_UPDATE", "off")
    monkeypatch.setattr(ytdlp_update, "status_file", lambda: folder / "ytdlp-update.json")
    monkeypatch.setattr(ytdlp_update, "lock_file", lambda: folder / "ytdlp-update.lock")
    downloader._PLAYER_WARNINGS.clear()


@pytest.fixture(autouse=True)
def fresh_cookie_check(monkeypatch):
    """youtube.youtube_cookies() checks the cookies once per run; start each test unchecked."""
    monkeypatch.setattr(youtube, "_COOKIES", None)
    monkeypatch.delenv("YTDLP_COOKIES_FROM_BROWSER", raising=False)
    monkeypatch.delenv("YTDLP_COOKIES_FILE", raising=False)


@pytest.fixture(autouse=True)
def kept_videos_in_a_temp_folder(monkeypatch, tmp_path_factory):
    """videostore.videos_dir() -> a fresh temp folder; the default limits whatever .env says."""
    monkeypatch.setenv("VIDEO_CACHE_DIR", str(tmp_path_factory.mktemp("kept-videos")))
    monkeypatch.setenv("VIDEO_KEEP_DAYS", "7")
    monkeypatch.setenv("VIDEO_CACHE_MAX_GB", "10")
