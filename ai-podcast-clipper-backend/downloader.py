"""
YouTube download with yt-dlp, on this laptop (runner.py downloads into a temp folder
outside OneDrive, then uploads the video to Modal).

Built for flaky connections: a failed attempt keeps its partial file and the next
attempt resumes it, pieces are retried with a growing pause, and IPv4 is used by
default (repeated timeouts to one YouTube server are often a broken IPv6 route).

Standard library only at import time; yt-dlp is imported when a download starts.
"""

from __future__ import annotations

import pathlib
import sys
import time
from collections.abc import Callable

# Prefer H.264 (avc1) video up to 1080p - the clipping pipeline (OpenCV, LR-ASD)
# handles it best - plus M4A audio, merged into input.mp4.
FORMAT = ("bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/"
          "bv*[ext=mp4][height<=1080]+ba[ext=m4a]/"
          "b[ext=mp4][height<=1080]/bv*[height<=1080]+ba/b")

# Among the formats each alternative above allows: the highest resolution first, then a
# frame rate of at most 30 (the render resamples to 25 fps, so 60 fps only doubles the
# bytes to download and upload). A video that has no such format at that resolution gets
# the lowest frame rate above 30, which is what it got before (same as `yt-dlp -S res,fps:30`).
FORMAT_SORT = ("res", "fps:30")

# Phrases in yt-dlp errors that mean YouTube refused this computer or IP address,
# rather than the video being unavailable.
BLOCKED_HINTS = ("not a bot", "sign in to confirm", "http error 429", "too many requests")


# Phrases in yt-dlp warnings that mean YouTube changed its player and this yt-dlp can't fully
# read it: formats go missing (often only the m3u8 streams are left) or none are found.
PLAYER_HINTS = ("no video formats found", "formats may be missing", "challenge solving failed",
                "solving n challenge", "signature solving failed", "signature extraction failed")

# yt-dlp warnings about YouTube's player seen by this process since player_trouble() last
# cleared them (YtdlpLog adds them).
_PLAYER_WARNINGS: list[str] = []


class YtdlpLog:
    """yt-dlp's logger: prints what yt-dlp prints on its own (so runner.log reads the same)
    and notes the warnings that say YouTube's player could not be read."""

    def debug(self, message: str) -> None:
        if not message.startswith("[debug] "):      # yt-dlp sends its normal output here
            print(message, flush=True)

    def info(self, message: str) -> None:
        print(message, flush=True)

    def warning(self, message: str) -> None:
        print(f"WARNING: {message}", file=sys.stderr, flush=True)
        if is_player_trouble(message):
            _PLAYER_WARNINGS.append(message)

    def error(self, message: str) -> None:
        print(message, file=sys.stderr, flush=True)
        if is_player_trouble(message):
            _PLAYER_WARNINGS.append(message)


def is_player_trouble(message: str | None) -> bool:
    text = (message or "").lower()
    return any(hint in text for hint in PLAYER_HINTS)


def player_trouble(clear: bool = True) -> str | None:
    """The telling player warning yt-dlp gave since the last call (one line), or None: the one
    that says what it cost (no formats, formats missing) before the solver's own details."""
    def rank(message: str) -> int:
        text = message.lower()
        return next((i for i, hint in enumerate(PLAYER_HINTS) if hint in text), len(PLAYER_HINTS))

    first = min(_PLAYER_WARNINGS, key=rank) if _PLAYER_WARNINGS else None
    if clear:
        _PLAYER_WARNINGS.clear()
    if first is None:
        return None
    lines = [line.strip() for line in first.splitlines() if line.strip()]
    return " ".join(lines)[:300]


def backoff(attempt: int) -> float:
    """Seconds yt-dlp waits before retrying a piece: 2, 4, 8, ... up to 30."""
    return float(min(30, 2 ** max(1, attempt)))


def cookie_options(cookies_browser: str | None = None, cookies_file: str | None = None) -> dict:
    """yt-dlp options for YouTube cookies: a cookies.txt file wins over a browser."""
    if cookies_file:
        return {"cookiefile": cookies_file}
    if cookies_browser:
        return {"cookiesfrombrowser": (cookies_browser,)}
    return {}


def check_cookies(cookies_browser: str | None = None, cookies_file: str | None = None) -> str | None:
    """None if yt-dlp can read these cookies, else the reason it can't. Chrome and Edge
    on Windows encrypt their cookies so that other programs can't read them (Chrome 127+,
    "Failed to decrypt with DPAPI"); Firefox and a cookies.txt file work."""
    options = cookie_options(cookies_browser, cookies_file)
    if not options:
        return None
    import yt_dlp

    try:
        with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, **options}) as ydl:
            jar = ydl.cookiejar
            if not any("youtube.com" in (cookie.domain or "") for cookie in jar):
                return "no YouTube cookies in them (sign in to YouTube first)"
        return None
    except Exception as exc:  # noqa: BLE001 - any failure means "run without cookies"
        return f"{type(exc).__name__}: {str(exc)[:200]}"


def ydl_options(out_dir: pathlib.Path, *, ffmpeg_location: str | None = None,
                cookies_browser: str | None = None, hook: Callable | None = None,
                ipv4: bool = True, cookies_file: str | None = None) -> dict:
    options = {
        "format": FORMAT,
        "format_sort": list(FORMAT_SORT),
        "merge_output_format": "mp4",
        "outtmpl": str(out_dir / "input.%(ext)s"),
        # YouTube needs a JavaScript runtime: Deno or Node, whichever the laptop has.
        "js_runtimes": {"deno": {}, "node": {}},
        "postprocessors": [{"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}],
        "noplaylist": True,
        "noprogress": True,
        # Download in 10 MB pieces and retry failed pieces - YouTube often answers
        # large single requests with "HTTP Error 403: Forbidden".
        "http_chunk_size": 10 * 1024 * 1024,
        "retries": 10,
        "fragment_retries": 10,
        "retry_sleep_functions": {"http": backoff, "fragment": backoff},
        "socket_timeout": 30,
        # Resume the .part file a failed attempt left behind.
        "continuedl": True,
        "logger": YtdlpLog(),
    }
    if ipv4:
        options["source_address"] = "0.0.0.0"
    if ffmpeg_location:
        options["ffmpeg_location"] = ffmpeg_location
    options.update(cookie_options(cookies_browser, cookies_file))
    if hook:
        options["progress_hooks"] = [hook]
    return options


class Progress:
    """Share of the download done, over every stream yt-dlp fetches (video, then audio)."""

    def __init__(self, report: Callable[[float], None] | None = None):
        self.report = report
        self.files: dict[str, tuple[float, float]] = {}

    def __call__(self, status: dict) -> None:
        name = str(status.get("filename") or status.get("tmpfilename") or "?")
        total = float(status.get("total_bytes") or status.get("total_bytes_estimate") or 0)
        done = float(status.get("downloaded_bytes") or 0)
        if status.get("status") == "finished":
            done = total = max(total, done, 1.0)
        if total <= 0:
            return
        self.files[name] = (min(done, total), total)
        if self.report:
            self.report(self.fraction)

    @property
    def fraction(self) -> float:
        done = sum(d for d, _ in self.files.values())
        total = sum(t for _, t in self.files.values())
        # The audio stream is unknown until the video finishes: cap so the bar never
        # reaches 100% before the merge.
        return min(0.99, done / total) if total else 0.0


def video_meta(info: dict | None) -> dict:
    """The video facts kept in job.json (and given to Gemini as context)."""
    info = info or {}
    return {
        "title": info.get("title"),
        "channel": info.get("channel") or info.get("uploader"),
        "description": (info.get("description") or "")[:2000],
        "tags": (info.get("tags") or [])[:30],
        "language": info.get("language"),
        "duration": info.get("duration"),
    }


def is_blocked(message: str | None) -> bool:
    text = (message or "").lower()
    return any(hint in text for hint in BLOCKED_HINTS)


def pinned_format(audio_format: str | None) -> str:
    """FORMAT with the audio stream fixed to the one already downloaded for transcription,
    so the video's own audio is that same stream; today's FORMAT is the fallback."""
    if not audio_format:
        return FORMAT
    return (f"bv*[vcodec^=avc1][height<=1080]+{audio_format}/"
            f"bv*[ext=mp4][height<=1080]+{audio_format}/" + FORMAT)


# How long to wait before asking YouTube once more after "confirm you're not a bot": such a
# refusal often clears within minutes (a run on 2026-12-05 was refused one second after the
# audio's request, and the same video downloaded 11 min later).
BLOCKED_WAIT_S = 60.0


def download(url: str, out_dir: pathlib.Path, *, attempts: int = 3, ffmpeg_location: str | None = None,
             cookies_browser: str | None = None, on_progress: Callable[[float], None] | None = None,
             on_retry: Callable[[int, int, Exception], None] | None = None,
             on_blocked: Callable[[float, Exception], None] | None = None,
             sleep: Callable[[float], None] = time.sleep, ipv4: bool = True,
             cookies_file: str | None = None, audio_format: str | None = None,
             info: dict | None = None, blocked_wait: float = BLOCKED_WAIT_S) -> dict:
    """Download `url` to <out_dir>/input.mp4 and return yt-dlp's info dict. A failed
    attempt's partial file stays, so the next attempt (or the next run) resumes it.
    audio_format: the format id of the audio downloaded for transcription (pinned_format).
    info: yt-dlp's info from the audio download moments ago: the first attempt downloads
    from it without asking YouTube about the video again (that second request is the one
    YouTube refused with "confirm you're not a bot"); a retry asks again for fresh URLs.
    A refusal waits `blocked_wait` seconds (on_blocked is told) and asks once more; a
    second refusal is raised."""
    import yt_dlp

    out_dir.mkdir(parents=True, exist_ok=True)
    reuse, failures, waited = info, 0, False
    info = None
    while True:
        options = ydl_options(out_dir, ffmpeg_location=ffmpeg_location, cookies_browser=cookies_browser,
                              hook=Progress(on_progress), ipv4=ipv4, cookies_file=cookies_file)
        options["format"] = pinned_format(audio_format)
        try:
            with yt_dlp.YoutubeDL(options) as ydl:
                if reuse is not None:
                    info = ydl.process_ie_result(ydl.sanitize_info(dict(reuse), remove_private_keys=True),
                                                 download=True)
                else:
                    info = ydl.extract_info(url, download=True)
            break
        except yt_dlp.utils.DownloadError as exc:
            reuse = None              # a new attempt gets fresh stream URLs and resumes the partial file
            if is_blocked(str(exc)):
                if waited or blocked_wait <= 0:
                    raise             # refused twice: it will not clear in a few seconds
                waited = True
                if on_blocked:
                    on_blocked(blocked_wait, exc)
                sleep(blocked_wait)
                continue
            failures += 1
            if failures >= attempts:
                raise
            if on_retry:
                on_retry(failures, attempts, exc)
            sleep(10 * failures)

    if not (out_dir / "input.mp4").exists():
        raise RuntimeError("YouTube download finished but input.mp4 was not created")
    return info or {}


# --------------------------------------------------------------------------- #
# The audio alone, before the video (for transcription while the video downloads)
# --------------------------------------------------------------------------- #

def audio_part(info: dict) -> dict | None:
    """The audio-only format that the video download merges in (FORMAT's choice), or None
    when the choice is a single file with both (then there is no audio to fetch first)."""
    for fmt in info.get("requested_formats") or []:
        if fmt.get("vcodec") in (None, "none") and fmt.get("acodec") not in (None, "none"):
            return fmt
    return None


def download_audio(url: str, out_dir: pathlib.Path, *, attempts: int = 2, ffmpeg_location: str | None = None,
                   cookies_browser: str | None = None, cookies_file: str | None = None, ipv4: bool = True,
                   on_progress: Callable[[float], None] | None = None,
                   sleep: Callable[[float], None] = time.sleep) -> tuple[pathlib.Path, str, dict]:
    """Download only the audio stream that the video download would merge in, into
    <out_dir>/audio.<ext>. Returns (file, format id, info). Format selection runs once on
    the extracted info (no second YouTube request); the download is retried like the video's.
    Raises RuntimeError when the video's choice has no separate audio stream."""
    import yt_dlp

    out_dir.mkdir(parents=True, exist_ok=True)

    def options(fmt: str, hook=None) -> dict:
        opts = ydl_options(out_dir, ffmpeg_location=ffmpeg_location, cookies_browser=cookies_browser,
                           hook=hook, ipv4=ipv4, cookies_file=cookies_file)
        opts.update(format=fmt, outtmpl=str(out_dir / "audio.%(ext)s"), postprocessors=[])
        opts.pop("merge_output_format", None)
        return opts

    with yt_dlp.YoutubeDL(options(FORMAT)) as ydl:
        info = ydl.extract_info(url, download=False)
    audio = audio_part(info or {})
    if audio is None:
        raise RuntimeError(f"YouTube's choice for this video ({(info or {}).get('format_id')}) "
                           "has no separate audio stream")
    format_id = str(audio["format_id"])
    for attempt in range(1, attempts + 1):
        try:
            with yt_dlp.YoutubeDL(options(format_id, Progress(on_progress))) as ydl:
                ydl.process_ie_result(ydl.sanitize_info(dict(info), remove_private_keys=True), download=True)
            break
        except yt_dlp.utils.DownloadError as exc:
            if attempt == attempts or is_blocked(str(exc)):
                raise
            sleep(5 * attempt)
    files = [p for p in out_dir.glob("audio.*") if p.is_file() and not p.name.endswith((".part", ".ytdl"))]
    if not files:
        raise RuntimeError("YouTube audio download finished but no audio file was created")
    return files[0], format_id, info
