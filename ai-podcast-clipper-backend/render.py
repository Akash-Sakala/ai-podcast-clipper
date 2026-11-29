"""
Render one vertical clip: cut -> find the speaker (LR-ASD) -> 9:16 frames -> one encode.

Used by the Renderer class in main.py (one clip per GPU container) and by
benchmark_gpu.py. It replaces the old per-clip chain, which cut the clip by
decoding the whole video up to it, ran Columbia_test.py in a new Python process
(JPG frame dump, XVID face videos, an unused debug video), and then encoded the
clip three times. The speaker decisions use the same algorithm and parameters
(see asd/fast_asd.py); the clip is now encoded once, on the GPU's NVENC encoder
when it has one, and keeps the original audio (it used to be 16 kHz mono).

    segment.mkv   the clip at 25 fps, near-lossless (decoded five times: thumbnails, PySceneDetect,
                  detect, crop and encode; PySceneDetect runs in a thread next to pass 1)
    pass 0        tiny thumbnails -> flash frames (1-3 frames of another shot), shown as the
                  frame before them in every pass below (see flash_frames)
    pass 1        scene cuts + S3FD faces on batches of frames
    pass 2        face crops of each track -> LR-ASD scores -> who to follow, per frame,
                  then steadied: no crop change shorter than SPEAKER_MIN_HOLD_SECONDS
                  inside a source shot (see steady_faces); camera.py then plans where the
                  window sits: still framings, eased glides, cuts (CAMERA_MODE)
    pass 3        9:16 frames piped into FFmpeg: subtitles, audio fade, encode
"""

from __future__ import annotations

import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

ASD_DIR = pathlib.Path(os.environ.get("ASD_DIR") or pathlib.Path(__file__).resolve().parent / "asd")
if str(ASD_DIR) not in sys.path:
    sys.path.insert(0, str(ASD_DIR))

import camera  # noqa: E402
import fast_asd  # noqa: E402
import segments  # noqa: E402

FFMPEG = os.environ.get("FFMPEG_BIN", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE_BIN", "ffprobe")
TARGET_W, TARGET_H = 1080, 1920
FPS = fast_asd.FPS
DETECT_BATCH = int(os.environ.get("DETECT_BATCH", "16"))
SMOOTH_FRAMES = 30            # the crop follows the speaker averaged over +-30 frames
BLUR_KERNEL = 121             # background blur when no face is found
SUBTITLE_MAX_WORDS = 5        # words on screen at once, on one line: mostly 3-4, five when they are short
SUBTITLE_LINE_CHARS = 20      # one line of Anton at 100 px (with the 112% pop) fits about 20 characters in 840 px
SUBTITLE_MAX_LINES = 1
SUBTITLE_FONT_SIZE = 100
SUBTITLE_PAUSE_S = 0.4        # a pause at least this long starts a new caption
SUBTITLE_HOLD_S = 0.3         # a caption stays up this much after its last word, unless the next one starts sooner
SUBTITLE_MIN_S = 0.8          # and at least this long in all (Netflix: 5/6 s), unless the next one starts sooner
SUBTITLE_MARGIN_V = 480       # 25% up from the bottom: above the 450 px a long Reels/Shorts title can cover
SUBTITLE_MARGIN_H = 100       # left and right: the line stays clear of the like/comment/share buttons
SUBTITLE_SENTENCE_END = (".", "?", "!")                       # a word ending in one of these ends its caption
SUBTITLE_PHRASE_END = (",", ";", ":", "\u2014")                 # a caption prefers to break after one of these
# The word being spoken: amber (#F5A524, the app's accent; ASS colours are &HBBGGRR&) with a short pop.
SUBTITLE_ACTIVE = r"{\c&H24A5F5&\fscx112\fscy112\t(0,120,\fscx100\fscy100)}"
LOUDNESS_I, LOUDNESS_TP, LOUDNESS_LRA = -14.0, -1.5, 11.0
# End-credit card (drawn on the laptop by endcard.py, a transparent 1080x1920 PNG): shown over
# the clip's last END_CARD_SECONDS while the speaker keeps talking. It rises END_CARD_RISE_PX
# into place over END_CARD_IN_S, decelerating (cubic ease-out), and fades in over END_CARD_FADE_S;
# readable for about 3.7 s (lower thirds stay 3-6 s). Chosen over a 0.35 s pop and a 2.5 s rise from
# the bottom edge (which spends its start under the platforms' own text). The captions keep
# running, lifted to sit just above the card (bottom at END_CARD_CAPTION_Y; the card's top is 1030).
END_CARD_SECONDS = 4.5
END_CARD_IN_S = 0.8
END_CARD_FADE_S = 0.5
END_CARD_RISE_PX = 240
END_CARD_EASE_POWER = 3
# Hook headline (the post text's "headline", Akash's choices 2026-11-29): black Anton capitals in a
# white box, over the clip's first HEADLINE_SECONDS, then fading out over HEADLINE_FADE_S, so the
# speaker and captions have the frame to themselves after that. It sits just above the captions
# (its box ends HEADLINE_BOTTOM px from the frame's bottom), over the speaker's chest: the crop puts
# the face in the upper half, so a box near the top covered foreheads on real clips, and the top
# ~200 px are the platforms' own bar anyway.
HEADLINE_SECONDS = 3.0
HEADLINE_FADE_S = 0.3
HEADLINE_FONT_SIZE = 84
HEADLINE_MIN_FONT_SIZE = 60
HEADLINE_LINE_CHARS = 22      # Anton capitals at 84 px are about 36 px wide: 22 fit in the box
HEADLINE_BOTTOM = 680         # the box's bottom, from the frame's bottom (captions: 480 + ~130 px tall)
HEADLINE_PAD = 24             # white around the text
HEADLINE_MARGIN_H = 100
HEADLINE_MIN_CLIP_S = 6.0     # a clip shorter than this gets none
END_CARD_CAPTION_Y = 1012   # LUFS / dBTP / LU: the level the platforms play at

# Video encoder settings. The segment is an intermediate, so it is near-lossless;
# the final clip is one encode at about the quality the old three encodes ended with.
ENCODERS = {
    "nvenc": {
        "segment": ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "constqp", "-qp", "14"],
        "final": ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "21",
                  "-b:v", "0", "-pix_fmt", "yuv420p"],
    },
    "x264": {
        "segment": ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "14"],
        "final": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"],
    },
}
# Share of a clip's work per step, for live progress.
STEP_WEIGHTS = {"cut": 0.05, "detect": 0.45, "score": 0.15, "render": 0.35}
# PySceneDetect decodes the segment with OpenCV in a thread while pass 1 (S3FD) runs: same
# input, same code, same scene list; only the waiting overlaps. False = one after the other.
SCENE_DETECT_IN_THREAD = True


class RenderError(RuntimeError):
    pass


class DecodeError(RenderError):
    """FFmpeg could not decode the segment (not an encoder problem: no x264 retry)."""


# --------------------------------------------------------------------------- #
# FFmpeg helpers
# --------------------------------------------------------------------------- #

def _tail(stderr) -> str:
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", "replace")
    return (stderr or "").strip()[-600:]


def run(cmd: list[str]) -> None:
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RenderError(f"{pathlib.Path(cmd[0]).name} failed: {_tail(result.stderr)}")


def capture(cmd: list[str]) -> bytes:
    """stdout of a command; a RenderError with the end of its stderr if it fails."""
    result = subprocess.run(cmd, capture_output=True)
    if result.returncode != 0:
        raise RenderError(f"{pathlib.Path(cmd[0]).name} failed (exit {result.returncode}): {_tail(result.stderr)}")
    return result.stdout


def probe_encoder(prefer: str = "nvenc") -> str:
    """'nvenc' when this machine can encode H.264 on the GPU, else 'x264'."""
    if prefer != "nvenc":
        return "x264"
    test = [FFMPEG, "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=256x256:r=25:d=0.4",
            *ENCODERS["nvenc"]["final"], "-f", "null", "-"]
    try:
        run(test)
        return "nvenc"
    except (RenderError, OSError) as exc:
        print(f"NVENC not available, using libx264 ({exc})")
        return "x264"


def video_size(path: pathlib.Path) -> tuple[int, int]:
    out = capture([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
                   "stream=width,height", "-of", "csv=p=0:s=x", str(path)]).decode().strip()
    if not out:
        raise RenderError(f"ffprobe found no video stream in {path.name}")
    width, height = out.splitlines()[0].split("x")[:2]
    return int(width), int(height)


def cut_segment(source: pathlib.Path, start: float, duration: float, out: pathlib.Path, encoder: str,
                target_us: int | None = None) -> None:
    """The clip at 25 fps. -ss before -i seeks straight to the clip (still frame-accurate,
    because the video is re-encoded) instead of decoding everything before it.
    source is the whole video, or the clip's footage with target_us (segments.py): the
    same frames and samples either way."""
    run([FFMPEG, "-y", "-loglevel", "error", *segments.input_seek_args(start, target_us), "-i", str(source),
         "-t", f"{duration:.3f}", "-map", "0:v:0", "-map", "0:a:0?", "-r", str(FPS), *ENCODERS[encoder]["segment"],
         "-c:a", "flac", str(out)])


# Same idea as cutter._packets/_first (laptop) and segments.first_packets; kept apart on purpose (this file
# runs in the Modal containers and must not import cutter.py).
def first_packets(args: list[str], per_stream: int = 12) -> dict[int, list[tuple]]:
    """The first packets per stream that FFmpeg reads with these input arguments."""
    listing = capture([FFMPEG, "-loglevel", "error", *args, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
                       "-copyts", "-f", "framemd5", "-"]).decode("utf-8", "replace")
    return segments.first_packets(segments.parse_packets(listing), per_stream)


def check_footage_seek(footage: pathlib.Path, start: float, target_us: int) -> None:
    """Clip footage starts with the packets the whole video's seek decodes from (the laptop
    checked that); the render's seek inside it must land on those first packets too."""
    window = ["-t", "3"]
    from_start = first_packets([*window, "-i", str(footage)])
    sought = first_packets([*segments.input_seek_args(start, target_us), *window, "-i", str(footage)])
    if not from_start or sought != from_start:
        raise RenderError(f"seeking in the clip footage ({footage.name}) did not land on its first packets")


def read_audio_16k(path: pathlib.Path) -> np.ndarray:
    raw = capture([FFMPEG, "-loglevel", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", "16000",
                   "-f", "s16le", "-"])
    return np.frombuffer(raw, dtype=np.int16)


def iter_frames(path: pathlib.Path, width: int, height: int):
    """Decoded BGR frames, one at a time, straight from FFmpeg (nothing written to disk).
    Raises RenderError (with the end of FFmpeg's messages) if the decode fails, so a broken
    decode is never taken for a shorter clip. A reader that stops early ends the decoder."""
    size = width * height * 3
    with tempfile.TemporaryFile() as errors:       # a file, not a pipe: FFmpeg can never block on it
        proc = subprocess.Popen([FFMPEG, "-loglevel", "error", "-i", str(path), "-f", "rawvideo",
                                 "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE, stderr=errors,
                                bufsize=size * 2)
        finished = False
        try:
            while True:
                buf = proc.stdout.read(size)
                if len(buf) < size:
                    finished = True
                    break
                yield np.frombuffer(buf, dtype=np.uint8).reshape(height, width, 3)
        finally:
            if not finished:
                proc.kill()
            proc.stdout.close()
            code = proc.wait()
        if code != 0:
            errors.seek(0)
            raise DecodeError(f"decoding {path.name} failed (exit {code}): {_tail(errors.read())}")


# --------------------------------------------------------------------------- #
# Flash frames: 1-3 frames of another shot inside the source video
# --------------------------------------------------------------------------- #

THUMB_W, THUMB_H = 64, 36


def flash_max_frames() -> int:
    """FLASH_FRAMES_MAX (default 3): the longest run of frames treated as a flash; 0 = off."""
    try:
        return max(0, int(float(os.environ.get("FLASH_FRAMES_MAX") or 3)))
    except ValueError:
        return 3


def frame_thumbs(path: pathlib.Path) -> np.ndarray:
    """A tiny grey thumbnail of every frame, for spotting cuts (one fast decode)."""
    raw = capture([FFMPEG, "-loglevel", "error", "-i", str(path), "-vf",
                   f"scale={THUMB_W}:{THUMB_H}:flags=area", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, THUMB_H, THUMB_W)


def picture_change(thumbs: np.ndarray, a: int, b: int) -> float:
    return float(np.abs(thumbs[a].astype(np.int16) - thumbs[b].astype(np.int16)).mean())


def cut_threshold(thumbs: np.ndarray, min_jump: float = 25.0) -> float:
    """A picture change above this between two frames is a hard cut."""
    if len(thumbs) < 2:
        return min_jump
    diffs = np.abs(np.diff(thumbs.astype(np.int16), axis=0)).mean(axis=(1, 2))
    return max(min_jump, 6.0 * float(np.median(diffs)))


def flash_frames(thumbs: np.ndarray, max_len: int = 3, min_jump: float = 25.0) -> dict[int, int]:
    """Frames to replace: {frame: frame shown instead}.

    Remote-podcast edits often contain a single frame (or two or three) of another shot
    between cuts, such as the side-by-side layout or a zoomed-out view. In a vertical clip
    that reads as a jump, whatever the crop does. A run of at most max_len frames with a
    hard cut on both sides is such a flash; it shows the last frame before it instead
    (the first frame after it when it opens the clip). A 40-120 ms freeze is not visible,
    and the audio is untouched. A hard cut is a picture change of more than
    max(min_jump, 6 x the clip's median change) on the 64x36 grey thumbnails."""
    n = len(thumbs)
    if n < 3 or max_len <= 0:
        return {}
    diffs = np.abs(np.diff(thumbs.astype(np.int16), axis=0)).mean(axis=(1, 2))
    threshold = cut_threshold(thumbs, min_jump)
    cuts = [i + 1 for i, d in enumerate(diffs) if d > threshold]
    bounds = [0, *cuts, n]
    replace: dict[int, int] = {}
    for a, b in zip(bounds, bounds[1:]):
        if b - a > max_len or (a == 0 and b == n):
            continue
        for f in range(a, b):
            replace[f] = b if a == 0 else a - 1
    resolved = {}
    for f in sorted(replace):                       # a flash next to a flash: follow the chain
        target, seen = replace[f], {f}
        while target in replace and target not in seen:
            seen.add(target)
            target = replace[target]
        resolved[f] = target
    return {f: t for f, t in resolved.items() if 0 <= t < n and t not in replace}


class _Frame:
    """A shot boundary moved to another frame (find_tracks reads only frame_num)."""

    def __init__(self, frame_num: int):
        self.frame_num = frame_num


def drop_flash_cuts(scenes: list, flashes: dict[int, int], thumbs: np.ndarray | None = None) -> list:
    """Source shots once the flash frames are replaced.

    A cut that lands on a flash (into it or out of it) is checked against the picture on
    both sides of the flash: when the shot after it continues the shot before it (A,
    flash, A) the cut disappears; when it is another shot (A, flash, C) the cut stays, at
    the first frame after the flash, so a real camera change is still a hard boundary.
    (PySceneDetect reports at most one cut for A, flash, C, at either end of the flash.)"""
    if not flashes:
        return list(scenes)
    threshold = cut_threshold(thumbs) if thumbs is not None else None
    merged: list = []
    for scene in scenes:
        cut = int(scene[0].frame_num)
        touches = cut in flashes or (cut - 1 in flashes)
        if not merged or not touches:
            merged.append(scene)
            continue
        after = cut
        while after in flashes:                      # first frame after the flash run
            after += 1
        before = flashes.get(cut, flashes.get(cut - 1))
        same_shot = thumbs is None or after >= len(thumbs) or \
            picture_change(thumbs, before, after) <= threshold
        if same_shot:
            merged[-1] = (merged[-1][0], scene[1])
        else:
            merged[-1] = (merged[-1][0], _Frame(after))
            merged.append((_Frame(after), scene[1]))
    return merged


def iter_clean_frames(path: pathlib.Path, width: int, height: int, replace: dict[int, int] | None = None):
    """iter_frames with flash frames replaced (see flash_frames). Frame count is unchanged."""
    if not replace:
        yield from iter_frames(path, width, height)
        return
    lookahead = max([t - f for f, t in replace.items()] + [0])
    keep = max([f - t for f, t in replace.items()] + [0]) + 1
    recent: dict[int, np.ndarray] = {}
    next_out = 0
    last = -1
    for i, frame in enumerate(iter_frames(path, width, height)):
        recent[i] = frame
        last = i
        while next_out <= i and replace.get(next_out, next_out) <= i:
            yield recent[replace.get(next_out, next_out)]
            next_out += 1
        for k in [k for k in recent if k < next_out - keep - lookahead]:
            del recent[k]
    while next_out <= last:                          # a target past the end: keep the frame itself
        source = replace.get(next_out, next_out)
        yield recent.get(source, recent[next_out])
        next_out += 1


# --------------------------------------------------------------------------- #
# Speaker choice and 9:16 frames
# --------------------------------------------------------------------------- #

def frame_candidates(tracks: list[dict], scores: list, n_frames: int) -> list[list[dict]]:
    """Every tracked face in every frame, with its speaking score averaged over +-30 frames."""
    faces = [[] for _ in range(n_frames)]
    for tidx, track in enumerate(tracks):
        score_array = scores[tidx]
        for fidx, frame in enumerate(track["track"]["frame"].tolist()):
            if frame >= n_frames:
                continue
            score_slice = score_array[max(fidx - SMOOTH_FRAMES, 0):min(fidx + SMOOTH_FRAMES, len(score_array))]
            avg_score = float(np.mean(score_slice) if len(score_slice) > 0 else 0)
            faces[frame].append({"track": tidx, "score": avg_score, "s": track["proc_track"]["s"][fidx],
                                 "x": track["proc_track"]["x"][fidx], "y": track["proc_track"]["y"][fidx]})
    return faces


def choose_faces(tracks: list[dict], scores: list, n_frames: int) -> list[dict | None]:
    """For each frame, the face to follow (or None), exactly as the old create_vertical_video:
    the face whose score averaged over +-30 frames is highest, if that score is >= 0."""
    chosen = []
    for current in frame_candidates(tracks, scores, n_frames):
        best = max(current, key=lambda face: face["score"]) if current else None
        chosen.append(best if best and best["score"] >= 0 else None)
    return chosen


def quiet_mode() -> str:
    """QUIET_FRAMING: what a frame shows when nobody's speaking score is >= 0.
    'speaker' (default): stay on the person who spoke last in this shot, or on the only
    face in it; 'only-face': the only face, else the whole frame; 'off': the whole frame
    (the old rule)."""
    mode = (os.environ.get("QUIET_FRAMING") or "speaker").strip().lower()
    return mode if mode in ("speaker", "only-face", "off") else "speaker"


def fill_quiet(candidates: list[list[dict]], chosen: list[dict | None], ranges: list[tuple[int, int]],
               mode: str = "speaker") -> tuple[list[dict | None], dict]:
    """Frames where nobody scores as speaking, inside each shot.

    The old rule shows the whole frame (blurred fill) whenever no face scores >= 0. LR-ASD
    scores a real speaker below 0 for whole stretches (a microphone in front of the mouth,
    a profile, low light), so a one-person shot flipped between the close crop and the
    whole frame every few seconds (65% of one 70 s clip). Now such a frame shows:
    - the person who last spoke in this shot, while they are still tracked ('speaker'),
      or, at the start of a shot, the first person who will speak in it;
    - else the only face in the frame;
    - else (several people, nobody speaking yet or ever) the whole frame, as before.
    Returns the new choice and how many frames changed."""
    out = list(chosen)
    if mode == "off":
        return out, {"quietFilled": 0}
    filled = 0
    for start, end in ranges:
        for order in (range(start, end), range(end - 1, start - 1, -1)):
            last = None
            for i in order:
                face = out[i]
                if face is not None and not face.get("quiet"):
                    last = face["track"]
                    continue
                if face is not None:
                    continue
                by_track = {c["track"]: c for c in candidates[i]}
                pick = None
                if mode == "speaker" and last is not None and last in by_track:
                    pick = by_track[last]
                elif len(by_track) == 1:
                    pick = next(iter(by_track.values()))
                if pick is not None:
                    out[i] = dict(pick, quiet=True)
                    filled += 1
    return out, {"quietFilled": filled}


# --------------------------------------------------------------------------- #
# Steady speaker switching
# --------------------------------------------------------------------------- #

def min_hold_frames() -> int:
    """SPEAKER_MIN_HOLD_SECONDS (default 0.5 s) in frames; 0 turns the hold off."""
    try:
        seconds = float(os.environ.get("SPEAKER_MIN_HOLD_SECONDS") or 0.5)
    except ValueError:
        seconds = 0.5
    return max(0, math.ceil(seconds * FPS - 1e-9))


def scene_ranges(scenes: list, n_frames: int) -> list[tuple[int, int]]:
    """Source shots as [start, end) frame ranges covering 0..n_frames (cuts are hard boundaries)."""
    cuts = sorted({int(s[0].frame_num) for s in scenes if 0 < int(s[0].frame_num) < n_frames})
    bounds = [0, *cuts, n_frames]
    return [(a, b) for a, b in zip(bounds, bounds[1:]) if b > a]


def _runs(labels: list, start: int, end: int) -> list[list]:
    runs: list[list] = []
    for i in range(start, end):
        if runs and runs[-1][0] == labels[i]:
            runs[-1][2] = i + 1
        else:
            runs.append([labels[i], i, i + 1])
    return runs


def steady_faces(candidates: list[list[dict]], chosen: list[dict | None], ranges: list[tuple[int, int]],
                 min_hold: int) -> tuple[list[dict | None], dict]:
    """Remove crop changes shorter than min_hold frames inside each source shot.

    The per-frame choice (follow the face with the best speaking score, or show the whole
    frame) can flip for a few frames when two people score about the same, or drop to the
    whole frame for a frame where no face is tracked. Inside each shot, the shortest
    stretch below min_hold is absorbed into a neighbouring stretch, repeatedly:
    - a neighbour whose face is tracked over those frames keeps following that face (if
      both neighbours qualify, the one with the higher speaking score there wins);
    - the whole frame (no face) can always absorb a stretch;
    - otherwise the neighbour's crop is held where it was (the face was briefly lost).
    Source cuts are never crossed, so a cut to another camera still switches at once.
    Returns the new per-frame choice and counts for the log."""
    labels = [face["track"] if face else None for face in chosen]
    out = list(chosen)
    stats = {"shortStretches": 0, "framesChanged": 0}
    if min_hold <= 1:
        return out, stats
    by_track = [{c["track"]: c for c in frame} for frame in candidates]

    for start, end in ranges:
        while True:
            runs = _runs(labels, start, end)
            short = [r for r in runs if r[2] - r[1] < min_hold]
            if len(runs) < 2 or not short:
                break
            label, a, b = min(short, key=lambda r: (r[2] - r[1], r[1]))
            k = next(i for i, r in enumerate(runs) if r[1] == a)
            neighbours = [runs[i] for i in (k - 1, k + 1) if 0 <= i < len(runs)]
            options = []
            for nb in neighbours:
                target = nb[0]
                if target is None:
                    options.append((0.0, nb, "fit"))
                elif all(target in by_track[f] for f in range(a, b)):
                    score = float(np.mean([by_track[f][target]["score"] for f in range(a, b)]))
                    options.append((score, nb, "follow"))
            if options:
                _, nb, how = max(options, key=lambda o: o[0])
                for f in range(a, b):
                    out[f] = None if how == "fit" else by_track[f][nb[0]]
                    labels[f] = nb[0]
            else:
                # No neighbour can follow its face here: hold the closest crop still.
                nb = neighbours[0]
                edge = nb[2] - 1 if nb[2] <= a else nb[1]
                held = out[edge]
                for f in range(a, b):
                    out[f] = dict(held, held=True) if held else None
                    labels[f] = nb[0]
            stats["shortStretches"] += 1
            stats["framesChanged"] += b - a
    return out, stats


def camera_framing(candidates: list[list[dict]], chosen: list[dict | None], ranges: list[tuple[int, int]],
                   width: int, height: int) -> tuple[list[dict | None], dict]:
    """Where the 9:16 window sits on each frame ({"x": centre} or None for the whole frame):
    camera.hold_switches (no camera-moving speaker change under SWITCH_MIN_SECONDS), then
    camera.plan's still framings, glides and cuts; or the old per-frame face centre when
    CAMERA_MODE=follow. Returns the framing and counts for the log."""
    mode = camera.camera_mode()
    if mode == "steady":
        held, short = camera.hold_switches(candidates, chosen, ranges, width, height, camera.switch_min_frames(FPS))
        path, stats = camera.plan(held, ranges, width, height, FPS)
        stats.update(short)
    else:
        path, stats = camera.follow_path(chosen), {}
    before = camera.motion_summary(camera.follow_path(chosen), width, height, FPS, ranges)
    after = camera.motion_summary(path, width, height, FPS, ranges)
    return ([{"x": x} if x is not None else None for x in path],
            {"mode": mode, **stats, "follow": before, "steady": after})


def count_switches(chosen: list[dict | None]) -> int:
    """How often the crop changes target: to another person, or between a person and the whole frame."""
    labels = [face.get("track") if face else None for face in chosen]
    return sum(1 for prev, cur in zip(labels, labels[1:]) if prev != cur)


def crop_frame(img: np.ndarray, face_x: float) -> np.ndarray:
    """Full-height 9:16 window centred on the speaker (the old 'crop' mode). The old code
    scaled the whole frame up to 1920 px high and then cut 1080 px out of it; this
    computes only the 1080 px it keeps, with the same pixel mapping."""
    import cv2

    height, width = img.shape[:2]
    scale = TARGET_H / height
    frame_width = int(round(width * scale))
    center_x = int(face_x * scale)
    top_x = max(min(center_x - TARGET_W // 2, frame_width - TARGET_W), 0)
    if scale < 1 or frame_width < TARGET_W:    # downscaling or a narrow source: the old way
        resized = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        out = resized[0:TARGET_H, top_x:top_x + TARGET_W]
        if out.shape[:2] != (TARGET_H, TARGET_W):
            out = cv2.resize(out, (TARGET_W, TARGET_H), interpolation=cv2.INTER_AREA)
        return np.ascontiguousarray(out)
    matrix = np.float32([[scale, 0, 0.5 * scale - 0.5 - top_x], [0, scale, 0.5 * scale - 0.5]])
    return cv2.warpAffine(img, matrix, (TARGET_W, TARGET_H), flags=cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_REPLICATE)


def fit_frame(img: np.ndarray) -> np.ndarray:
    """The whole frame, fitted to the width over a blurred fill (the old 'resize' mode).
    The background is blurred at quarter size: with a 121 px kernel the result looks
    the same and costs a fraction of the time."""
    import cv2

    height, width = img.shape[:2]
    scale = TARGET_W / width
    resized_height = int(height * scale)
    resized = cv2.resize(img, (TARGET_W, resized_height), interpolation=cv2.INTER_AREA)

    scale_bg = max(TARGET_W / width, TARGET_H / height)
    bg_w, bg_h = int(width * scale_bg), int(height * scale_bg)
    q = 4
    small = cv2.resize(img, (max(1, round(bg_w / q)), max(1, round(bg_h / q))), interpolation=cv2.INTER_AREA)
    sigma = 0.3 * ((BLUR_KERNEL - 1) * 0.5 - 1) + 0.8     # OpenCV's sigma for a 121 px kernel
    small = cv2.GaussianBlur(small, (0, 0), sigma / q)
    crop_x, crop_y = (bg_w - TARGET_W) // 2, (bg_h - TARGET_H) // 2
    x0, y0 = crop_x / q, crop_y / q
    matrix = np.float32([[q, 0, -x0 * q + 0.5 * q - 0.5], [0, q, -y0 * q + 0.5 * q - 0.5]])
    background = cv2.warpAffine(small, matrix, (TARGET_W, TARGET_H), flags=cv2.INTER_LINEAR,
                                borderMode=cv2.BORDER_REPLICATE)

    if resized_height > TARGET_H:              # taller than 9:16: keep the middle
        top = (resized_height - TARGET_H) // 2
        return np.ascontiguousarray(resized[top:top + TARGET_H])
    center_y = (TARGET_H - resized_height) // 2
    background[center_y:center_y + resized_height, :] = resized
    return background


def vertical_frame(img: np.ndarray, face: dict | None) -> np.ndarray:
    return crop_frame(img, face["x"]) if face else fit_frame(img)


# --------------------------------------------------------------------------- #
# Subtitles
# --------------------------------------------------------------------------- #

def _text(words: list[tuple]) -> str:
    return " ".join(w for _, _, w in words)


def _fits(words: list[tuple], max_words: int, line_chars: int) -> bool:
    """Whether these words fit one caption: at most max_words, and SUBTITLE_MAX_LINES lines of
    at most line_chars characters (a single word longer than a line still gets a caption)."""
    if len(words) > max_words:
        return False
    if len(words) == 1:
        return True
    return len(two_lines([w for _, _, w in words], line_chars)) <= SUBTITLE_MAX_LINES and \
        all(len(line) <= line_chars for line in two_lines([w for _, _, w in words], line_chars))


def two_lines(words: list[str], line_chars: int = SUBTITLE_LINE_CHARS) -> list[str]:
    """A caption's words as one line when they fit, else as two lines split where the longer line
    is shortest (and, among equal splits, after a comma), so the two lines look balanced."""
    one = " ".join(words)
    if len(one) <= line_chars or len(words) < 2:
        return [one]
    best = None
    for k in range(1, len(words)):
        first, second = " ".join(words[:k]), " ".join(words[k:])
        key = (max(len(first), len(second)), 0 if words[k - 1].endswith(SUBTITLE_PHRASE_END) else 1)
        if best is None or key < best[0]:
            best = (key, [first, second])
    return best[1]


def _split_evenly(phrase: list[tuple], max_words: int, line_chars: int) -> list[list[tuple]]:
    """A phrase as the fewest captions that fit, with the longest one as short as possible, so
    they look even ("And that was the / moment I realized / everything changed.", not 3 + 2 + 2 + 2)."""
    n = len(phrase)
    best: list[tuple | None] = [None] * (n + 1)     # best[i]: (captions, longest, cut points) for phrase[:i]
    best[0] = (0, 0, [])
    for i in range(1, n + 1):
        for j in range(i):
            chunk = phrase[j:i]
            if best[j] is None or not _fits(chunk, max_words, line_chars):
                continue
            count, longest, cuts = best[j]
            candidate = (count + 1, max(longest, len(_text(chunk))), cuts + [j])
            if best[i] is None or candidate[:2] < best[i][:2]:
                best[i] = candidate
    cuts = best[n][2] + [n]
    return [phrase[a:b] for a, b in zip(cuts, cuts[1:])]


def _pack(sentence: list[tuple], max_words: int, line_chars: int) -> list[list[tuple]]:
    """One sentence as captions: whole phrases (split at commas) packed together while they fit;
    a phrase too long for one caption is split into as few, evenly sized captions as fit (7
    words: 4 + 3, not 5 + 2)."""
    phrases: list[list[tuple]] = []
    current: list[tuple] = []
    for word in sentence:
        current.append(word)
        if word[2].endswith(SUBTITLE_PHRASE_END):
            phrases.append(current)
            current = []
    if current:
        phrases.append(current)
    pieces: list[list[tuple]] = []
    for phrase in phrases:
        pieces.extend(_split_evenly(phrase, max_words, line_chars))
    captions: list[list[tuple]] = []
    for piece in pieces:
        if captions and _fits(captions[-1] + piece, max_words, line_chars):
            captions[-1] = captions[-1] + piece
        else:
            captions.append(list(piece))
    return _no_lone_words(captions, max_words, line_chars)


def _no_lone_words(captions: list[list[tuple]], max_words: int, line_chars: int) -> list[list[tuple]]:
    """A one-word caption borrows a word from a neighbour of three or more words in the same
    sentence (4 + 1 becomes 3 + 2), when both still fit. A one-word sentence and a word that is a
    phrase of its own ("Honestly,") stay as they are."""
    for i in range(len(captions)):
        if len(captions[i]) != 1 or captions[i][0][2].endswith(SUBTITLE_PHRASE_END):
            continue
        for j in (i - 1, i + 1):
            if not 0 <= j < len(captions) or len(captions[j]) < 3:
                continue
            if j < i:
                neighbour, lone = captions[j][:-1], captions[j][-1:] + captions[i]
            else:
                neighbour, lone = captions[j][1:], captions[i] + captions[j][:1]
            if _fits(neighbour, max_words, line_chars) and _fits(lone, max_words, line_chars):
                captions[j], captions[i] = neighbour, lone
                break
    return captions


def caption_groups(words: list, clip_start: float, clip_end: float, max_words: int = SUBTITLE_MAX_WORDS,
                   line_chars: int = SUBTITLE_LINE_CHARS, pause_s: float = SUBTITLE_PAUSE_S) -> list[list[tuple]]:
    """The clip's words as captions: [[(start, end, word), ...], ...] in clip time. The words are
    first split into sentences (at .?! and at pauses of pause_s or more), so a caption never runs
    across a sentence, then each sentence into captions of up to max_words words on at most
    SUBTITLE_MAX_LINES lines of line_chars characters, keeping phrases (split at commas) together
    where they fit and leaving no one-word caption where a neighbour can spare a word."""
    sentences: list[list[tuple]] = []
    current: list[tuple] = []
    last_start = 0.0
    for segment in words:
        word = (segment.get("word") or "").strip()
        seg_start, seg_end = segment.get("start"), segment.get("end")
        if not word or seg_start is None or seg_end is None:
            continue
        if not (seg_end > clip_start and seg_start < clip_end):
            continue
        start_rel = max(0.0, seg_start - clip_start, last_start)
        end_rel = max(start_rel + 0.05, min(seg_end, clip_end) - clip_start)
        last_start = start_rel
        if current and (start_rel - current[-1][1] >= pause_s or current[-1][2].endswith(SUBTITLE_SENTENCE_END)):
            sentences.append(current)
            current = []
        current.append((start_rel, end_rel, word))
    if current:
        sentences.append(current)
    return [caption for sentence in sentences for caption in _pack(sentence, max_words, line_chars)]


def _ass_text(word: str) -> str:
    """A word as plain ASS text: braces start override blocks and a backslash starts a tag."""
    return word.replace("\\", "/").replace("{", "(").replace("}", ")")


def headline_lines(text: str | None, line_chars: int = HEADLINE_LINE_CHARS) -> tuple[list[str], int]:
    """The hook headline in capitals on one line, or two balanced lines, and the font size that
    fits its longest line ([], 0 when there is no headline)."""
    words = " ".join(str(text or "").split()).upper().split(" ")
    words = [w for w in words if w]
    if not words:
        return [], 0
    one = " ".join(words)
    lines = [one]
    if len(one) > line_chars and len(words) > 1:
        splits = [(" ".join(words[:i]), " ".join(words[i:])) for i in range(1, len(words))]
        lines = list(min(splits, key=lambda pair: (max(len(pair[0]), len(pair[1])), len(pair[1]))))
    longest = max(len(line) for line in lines)
    size = HEADLINE_FONT_SIZE if longest <= line_chars else \
        max(HEADLINE_MIN_FONT_SIZE, int(HEADLINE_FONT_SIZE * line_chars / longest))
    return lines, size


def add_headline(subs, headline: str | None, duration: float) -> bool:
    """The hook headline as one ASS event on `subs` (a pysubs2 file): style "Hook", from the
    first frame to HEADLINE_SECONDS, then a HEADLINE_FADE_S fade. False when there is none."""
    import pysubs2

    lines, size = headline_lines(headline)
    if not lines or duration < HEADLINE_MIN_CLIP_S:
        return False
    style = pysubs2.SSAStyle()
    style.fontname, style.fontsize = "Anton", size
    style.primarycolor = pysubs2.Color(0, 0, 0)
    # BorderStyle 3: an opaque box behind each line, in the outline colour (libass draws the
    # shadow box in the back colour: white too, and no shadow).
    style.borderstyle = 3
    style.outlinecolor = pysubs2.Color(255, 255, 255)
    style.backcolor = pysubs2.Color(255, 255, 255)
    style.outline, style.shadow = float(HEADLINE_PAD), 0.0
    style.alignment = pysubs2.Alignment.BOTTOM_CENTER       # ASS alignment 2: grows upwards
    style.marginl = style.marginr = HEADLINE_MARGIN_H
    style.marginv = HEADLINE_BOTTOM + HEADLINE_PAD
    subs.styles["Hook"] = style
    text = rf"{{\fad(0,{int(HEADLINE_FADE_S * 1000)})}}" + "\\N".join(_ass_text(line) for line in lines)
    subs.events.append(pysubs2.SSAEvent(start=0, end=pysubs2.make_time(s=HEADLINE_SECONDS + HEADLINE_FADE_S),
                                        text=text, style="Hook"))
    return True


def write_subtitles(words: list, clip_start: float, clip_end: float, path: pathlib.Path,
                    max_words: int = SUBTITLE_MAX_WORDS, lift_at: float | None = None,
                    headline: str | None = None) -> int:
    """Word-timed ASS captions: one line of up to five words (about 20 characters), white Anton
    100 px with a black outline, 25% up from the bottom, the word being spoken in amber with a short
    pop. One event per word, each showing its whole caption, back to back; a caption stays up at
    least SUBTITLE_MIN_S unless the next one starts sooner. From `lift_at` (clip time, the end
    card's start) the captions sit just above the card (bottom at END_CARD_CAPTION_Y); an event
    running across that moment is split there. `headline`: the hook over the first seconds
    (add_headline). Returns the number of captions."""
    import pysubs2

    groups = caption_groups(words, clip_start, clip_end, max_words)
    subs = pysubs2.SSAFile()
    subs.info.update({"WrapStyle": 0, "ScaledBorderAndShadow": "yes", "PlayResX": TARGET_W,
                      "PlayResY": TARGET_H, "ScriptType": "v4.00+"})
    style = pysubs2.SSAStyle()
    style.fontname, style.fontsize = "Anton", SUBTITLE_FONT_SIZE
    style.primarycolor = pysubs2.Color(255, 255, 255)
    style.outlinecolor = pysubs2.Color(0, 0, 0)
    style.outline, style.shadow = 5.0, 2.0
    style.shadowcolor = pysubs2.Color(0, 0, 0, 128)
    style.alignment = pysubs2.Alignment.BOTTOM_CENTER        # ASS alignment 2
    style.marginl = style.marginr = SUBTITLE_MARGIN_H
    style.marginv = SUBTITLE_MARGIN_V
    style.spacing = 0.0
    subs.styles["Default"] = style
    for index, group in enumerate(groups):
        next_start = groups[index + 1][0][0] if index + 1 < len(groups) else clip_end - clip_start
        last_end = group[-1][1]
        wanted = max(last_end + SUBTITLE_HOLD_S, group[0][0] + SUBTITLE_MIN_S)
        group_end = max(last_end, min(wanted, next_start))
        texts = [_ass_text(w) for _, _, w in group]
        lines = two_lines([w for _, _, w in group])     # one line, since every caption fits one
        first_line_words = len(lines[0].split(" "))     # where the line break goes (\N), same for every event
        for k, (start, _, _) in enumerate(group):
            end = group[k + 1][0] if k + 1 < len(group) else group_end
            if end <= start:
                continue
            marked = [SUBTITLE_ACTIVE + t + "{\\r}" if i == k else t for i, t in enumerate(texts)]
            line = " ".join(marked[:first_line_words])
            if len(lines) > 1:
                line += "\\N" + " ".join(marked[first_line_words:])
            lifted = rf"{{\an2\pos({TARGET_W // 2},{END_CARD_CAPTION_Y})}}" + line
            if lift_at is None or end <= lift_at:
                spans = [(start, end, line)]
            elif start >= lift_at:
                spans = [(start, end, lifted)]
            else:
                spans = [(start, lift_at, line), (lift_at, end, lifted)]
            for a, b, text in spans:
                subs.events.append(pysubs2.SSAEvent(start=pysubs2.make_time(s=a), end=pysubs2.make_time(s=b),
                                                    text=text, style="Default"))
    add_headline(subs, headline, clip_end - clip_start)
    subs.save(str(path))
    return len(groups)


def audio_fade(duration: float) -> str:
    """A short fade in and out, so a clip never starts or stops on a click."""
    duration = max(duration, 1.0)
    fade_out = min(0.35, duration / 4)
    return f"afade=t=in:st=0:d=0.12,afade=t=out:st={duration - fade_out:.2f}:d={fade_out:.2f}"


def loudness_enabled() -> bool:
    return os.environ.get("CLIP_LOUDNORM", "on").strip().lower() not in ("off", "0", "false", "no")


def measure_loudness(media: pathlib.Path) -> dict | None:
    """First pass of FFmpeg's loudnorm on the clip's audio: its measured loudness, or None when
    there is no audio, it is silent, or FFmpeg can't measure it (the clip then keeps its level)."""
    cmd = [FFMPEG, "-hide_banner", "-nostats", "-i", str(media), "-vn",
           "-af", f"loudnorm=I={LOUDNESS_I}:TP={LOUDNESS_TP}:LRA={LOUDNESS_LRA}:print_format=json",
           "-f", "null", "-"]
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError):
        return None
    text = done.stderr or ""
    start, end = text.rfind("{"), text.rfind("}")
    if done.returncode != 0 or start < 0 or end < start:
        return None
    try:
        data = json.loads(text[start:end + 1])
        values = {key: float(data[key]) for key in
                  ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")}
    except (ValueError, KeyError, TypeError):
        return None
    if not all(math.isfinite(v) for v in values.values()) or values["input_i"] < -70:
        return None
    return values


def audio_filter(duration: float, loudness: dict | None) -> str:
    """The clip's audio chain: loudness to LOUDNESS_I (second loudnorm pass, linear: the measured
    gain applied evenly, no pumping), then 48 kHz stereo named explicitly (loudnorm works at
    192 kHz, and on Modal's FFmpeg 4.4 a bare aresample left the channel layout open, so the
    fade after it could not be linked: "Cannot select channel layout"), then the fades."""
    chain = []
    if loudness:
        chain.append(f"loudnorm=I={LOUDNESS_I}:TP={LOUDNESS_TP}:LRA={LOUDNESS_LRA}"
                     f":measured_I={loudness['input_i']:.2f}:measured_TP={loudness['input_tp']:.2f}"
                     f":measured_LRA={loudness['input_lra']:.2f}:measured_thresh={loudness['input_thresh']:.2f}"
                     f":offset={loudness['target_offset']:.2f}:linear=true")
        chain.append("aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo")
    chain.append(audio_fade(duration))
    return ",".join(chain)


# --------------------------------------------------------------------------- #
# One clip
# --------------------------------------------------------------------------- #

def detect_pass(models, segment: pathlib.Path, width: int, height: int, conf_th: float, tick,
                replace: dict[int, int] | None = None) -> list[list[dict]]:
    faces, batch = [], []

    def flush():
        results = fast_asd.detect_faces_batch(models.s3fd, np.stack(batch), width, height, conf_th, models.device)
        for bboxes in results:
            faces.append(fast_asd.frame_detections(len(faces), bboxes))
        batch.clear()
        tick(len(faces))

    for frame in iter_clean_frames(segment, width, height, replace):
        batch.append(fast_asd.s3fd_input(frame))
        if len(batch) >= DETECT_BATCH:
            flush()
    if batch:
        flush()
    return faces


def crop_pass(segment: pathlib.Path, width: int, height: int, tracks: list[dict],
              replace: dict[int, int] | None = None) -> list[tuple[dict, np.ndarray]]:
    """Smoothed boxes and the grey face crops of every track, in one decode of the clip."""
    smoothed = [fast_asd.smooth_track(track) for track in tracks]
    wanted: dict[int, list[tuple[int, int]]] = {}
    for tidx, track in enumerate(tracks):
        for fidx, frame in enumerate(track["frame"].tolist()):
            wanted.setdefault(frame, []).append((tidx, fidx))
    crops = [[None] * len(track["frame"]) for track in tracks]
    for frame_index, frame in enumerate(iter_clean_frames(segment, width, height, replace)):
        for tidx, fidx in wanted.get(frame_index, ()):
            crops[tidx][fidx] = fast_asd.face_crop(frame, smoothed[tidx], fidx)
    out = []
    for track, dets, faces in zip(tracks, smoothed, crops):
        faces = [f for f in faces if f is not None]
        out.append(({"track": track, "proc_track": dets}, np.array(faces)))
    return out


def end_card_start(duration: float) -> float:
    """When the end card appears (clip time): END_CARD_SECONDS before the end, never in the
    clip's first half."""
    return round(max(duration - END_CARD_SECONDS, duration / 2), 2)


def end_card_filter(subtitles_name: str, card_start: float) -> str:
    """The filter graph with the end card: captions on the frames, then the card (input 2) faded
    in and risen into place over them from card_start (cubic ease-out), shown to the end."""
    t0, rise, rise_s = f"{card_start:.2f}", END_CARD_RISE_PX, END_CARD_IN_S
    y = f"if(lt(t,{t0}+{rise_s}),{rise}*pow(1-(t-{t0})/{rise_s},{END_CARD_EASE_POWER}),0)"
    return (f"[0:v]ass={subtitles_name}[base];"
            f"[2:v]format=rgba,fade=t=in:st={t0}:d={END_CARD_FADE_S}:alpha=1[card];"
            f"[base][card]overlay=x=0:y='{y}':enable='gte(t,{t0})':eof_action=pass:shortest=1[v]")


def encode_pass(segment: pathlib.Path, width: int, height: int, chosen: list, subtitles: pathlib.Path,
                duration: float, out: pathlib.Path, encoder: str, tick, replace: dict[int, int] | None = None,
                audio_chain: str | None = None, card: pathlib.Path | None = None,
                card_start: float | None = None) -> None:
    # FFmpeg runs in the subtitles' folder and gets only the file name: a full path in a
    # filter would need escaping ("C:\\..." on Windows breaks the ass filter's option parsing).
    # The end card is an input (a path there needs no escaping), looped as a still.
    if card is not None:
        start = end_card_start(duration) if card_start is None else card_start
        video = ["-loop", "1", "-framerate", str(FPS), "-t", f"{duration + 1:.2f}", "-i", str(card.resolve()),
                 "-filter_complex", end_card_filter(subtitles.name, start), "-map", "[v]"]
    else:
        video = ["-map", "0:v:0", "-vf", f"ass={subtitles.name}"]
    cmd = [FFMPEG, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{TARGET_W}x{TARGET_H}", "-r", str(FPS), "-i", "-",
           "-i", str(segment.resolve()), *video, "-map", "1:a:0?",
           "-af", audio_chain or audio_fade(duration),
           *ENCODERS[encoder]["final"], "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(out.resolve())]
    log_path = out.with_suffix(".ffmpeg.log")
    with open(log_path, "w") as log:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=log, cwd=str(subtitles.resolve().parent))
        frames = iter_clean_frames(segment, width, height, replace)
        try:
            try:
                for index, frame in enumerate(frames):
                    face = chosen[index] if index < len(chosen) else None
                    # The frame's own buffer, not a .tobytes() copy: the same bytes reach FFmpeg.
                    proc.stdin.write(memoryview(np.ascontiguousarray(vertical_frame(frame, face))).cast("B"))
                    if index % 50 == 0:
                        tick(index)
                proc.stdin.close()
            except BrokenPipeError:
                pass
            code = proc.wait()
        except BaseException:
            # Anything else (a decode error, a bug, a stop): no stray encoder left behind.
            proc.kill()
            try:
                proc.stdin.close()
            except OSError:
                pass
            proc.wait()
            raise
        finally:
            close = getattr(frames, "close", None)     # ends the decoder if the loop stopped early
            if close:
                close()
    if code != 0:
        raise RenderError(f"encoding failed ({encoder}): {log_path.read_text()[-600:]}")


def render_clip(models, source: pathlib.Path, start: float, end: float, words: list, out_path: pathlib.Path,
                work_dir: pathlib.Path, encoder: str = "nvenc", progress=None, conf_th: float = fast_asd.CONF_TH,
                debug_dir: pathlib.Path | None = None, target_us: int | None = None,
                card: pathlib.Path | None = None, headline: str | None = None) -> dict:
    """Render source[start:end] as a 1080x1920 clip with subtitles at out_path.
    `headline`: the hook shown over the first seconds (write_subtitles), None for none.
    source is the whole video, or the clip's footage with target_us (see segments.py);
    start and end are times in the whole video either way. `card`: the clip's end card
    (endcard.py), laid over its last seconds; dropped (never the clip) if that encode fails.
    `progress(fraction)` is called as the work advances. Returns timings and counts."""
    work_dir.mkdir(parents=True, exist_ok=True)
    duration = end - start
    timings: dict[str, float] = {}
    done = {"cut": 0.0, "detect": 0.0, "score": 0.0, "render": 0.0}

    def report(step: str, fraction: float):
        done[step] = max(0.0, min(1.0, fraction))
        if progress:
            progress(sum(STEP_WEIGHTS[k] * v for k, v in done.items()))

    t = time.time()
    segment = work_dir / "segment.mkv"
    if target_us is not None:
        check_footage_seek(source, start, target_us)
    try:
        cut_segment(source, start, duration, segment, encoder, target_us)
    except RenderError:
        if encoder != "nvenc":
            raise
        encoder = "x264"
        cut_segment(source, start, duration, segment, encoder, target_us)
    width, height = video_size(segment)
    audio = read_audio_16k(segment)
    loudness = measure_loudness(segment) if loudness_enabled() else None
    thumbs = frame_thumbs(segment)
    flashes = flash_frames(thumbs, flash_max_frames())
    expected_frames = max(1, int(round(duration * FPS)))
    timings["cut"] = time.time() - t
    report("cut", 1)

    t = time.time()
    if SCENE_DETECT_IN_THREAD:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="scenes") as pool:
            pending_scenes = pool.submit(fast_asd.scene_detect, str(segment))
            faces = detect_pass(models, segment, width, height, conf_th,
                                lambda n: report("detect", n / expected_frames), flashes)
            source_scenes = pending_scenes.result()
    else:
        source_scenes = fast_asd.scene_detect(str(segment))
        faces = detect_pass(models, segment, width, height, conf_th,
                            lambda n: report("detect", n / expected_frames), flashes)
    scenes = drop_flash_cuts(source_scenes, flashes, thumbs)
    n_frames = len(faces)
    timings["detect"] = time.time() - t
    report("detect", 1)

    t = time.time()
    tracks = fast_asd.find_tracks(scenes, faces)
    cropped = crop_pass(segment, width, height, tracks, flashes)
    vid_tracks, scores = [], []
    for k, (vid_track, face_crops) in enumerate(cropped):
        vid_tracks.append(vid_track)
        scores.append(fast_asd.score_track(models, fast_asd.track_audio(audio, vid_track["track"]), face_crops))
        report("score", (k + 1) / max(1, len(cropped)))
    if debug_dir is not None:
        fast_asd.save_debug(debug_dir, vid_tracks, scores)
    raw_chosen = choose_faces(vid_tracks, scores, n_frames)
    candidates = frame_candidates(vid_tracks, scores, n_frames)
    ranges = scene_ranges(scenes, n_frames)
    voiced, quiet = fill_quiet(candidates, raw_chosen, ranges, quiet_mode())
    chosen, steady = steady_faces(candidates, voiced, ranges, min_hold_frames())
    framing, cam = camera_framing(candidates, chosen, ranges, width, height)
    timings["score"] = time.time() - t
    report("score", 1)

    t = time.time()
    subtitles = work_dir / "subtitles.ass"
    write_subtitles(words, start, end, subtitles, headline=headline)
    card_start = end_card_start(duration) if card is not None else None
    if card is not None:
        write_subtitles(words, start, end, work_dir / "subtitles_card.ass", lift_at=card_start, headline=headline)
    tmp_out = work_dir / "clip.mp4"
    tick = lambda i: report("render", i / max(1, n_frames))  # noqa: E731
    used = {"card": False}

    def encode(enc: str, chain: str, use_card: bool = False) -> None:
        used["card"] = use_card
        subs = work_dir / "subtitles_card.ass" if use_card else subtitles
        encode_pass(segment, width, height, framing, subs, duration, tmp_out, enc, tick, flashes, chain,
                    card if use_card else None, card_start)

    encoder, loudness = encode_with_fallbacks(encode, encoder, duration, loudness, card=card is not None)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(tmp_out), str(out_path))
    timings["render"] = time.time() - t
    report("render", 1)

    followed = sum(1 for face in chosen if face)
    return {"timings": {k: round(v, 2) for k, v in timings.items()}, "frames": n_frames, "tracks": len(vid_tracks),
            "speakerFrames": followed, "encoder": encoder, "endCard": used["card"],
            "headline": bool(headline_lines(headline)[0]) and duration >= HEADLINE_MIN_CLIP_S,
            "loudness": round(loudness["input_i"], 1) if loudness else None, "chosen": chosen, "rawChosen": raw_chosen,
            "switches": {"before": count_switches(raw_chosen), "after": count_switches(chosen),
                         "sourceCuts": max(0, len(ranges) - 1), **steady, **quiet,
                         "flashFrames": len(flashes)},
            "camera": cam}


def encode_with_fallbacks(encode, encoder: str, duration: float, loudness: dict | None,
                          card: bool = False) -> tuple[str, dict | None]:
    """Encode the clip, falling back so an optional step never costs the clip: first as planned;
    if that fails with the loudness step, the same encoder with the plain audio fades (the clip
    keeps its own level); then without the end card (`card`); if NVENC still fails, libx264.
    A DecodeError (the source itself) is not retried. Returns the encoder used and the loudness
    actually applied (None if dropped). With `card`, encode(encoder, chain, use_card) is called,
    else encode(encoder, chain)."""
    plain = audio_fade(duration)
    planned = audio_filter(duration, loudness)
    attempts = [(encoder, planned, loudness, card)]
    if planned != plain:
        attempts.append((encoder, plain, None, card))
    if card:
        attempts.append((encoder, plain, None, False))
    if encoder == "nvenc":
        attempts.append(("x264", plain, None, False))
    for number, (enc, chain, applied, use_card) in enumerate(attempts):
        try:
            if card:
                encode(enc, chain, use_card)
            else:
                encode(enc, chain)
            return enc, applied
        except RenderError as exc:
            if isinstance(exc, DecodeError) or number == len(attempts) - 1:
                raise
            following = attempts[number + 1]
            dropped = [name for name, before, after in (("the loudness step", applied, following[2]),
                                                        ("the end card", use_card, following[3]))
                       if before and not after]
            what = f"without {' and '.join(dropped)}" if dropped else ""
            print(f"{enc} encode failed ({str(exc)[-200:].strip()}); retrying with {following[0]} {what}".rstrip())
    raise AssertionError("unreachable")


def chosen_summary(chosen: list) -> list:
    """Per-frame crop decision as (mode, centre x) - what parity checks compare."""
    return [("crop", round(float(face["x"]), 1)) if face else ("fit", None) for face in chosen]


def offset_samples(n_new: int, max_offset: int = 2, samples: int = 20) -> list[int]:
    """The new-clip frame indices frame_offset() compares."""
    return list(range(max_offset, n_new - max_offset, max(1, (n_new - 2 * max_offset) // samples)))


def frame_offset(get_old, n_old: int, new_frames: dict[int, np.ndarray], max_offset: int = 2) -> int:
    """How many frames the old clip leads by: old[i + offset] shows the same picture as new[i].
    The old cut (seek after decoding, then a 25 fps AVI) can start a frame earlier.
    `get_old(i)` returns old frame i; `new_frames` holds the new frames at offset_samples()."""
    best, best_diff = 0, None
    for offset in sorted(range(-max_offset, max_offset + 1), key=abs):
        diffs = [np.abs(get_old(i + offset).astype(np.int16) - frame.astype(np.int16)).mean()
                 for i, frame in new_frames.items() if 0 <= i + offset < n_old]
        if diffs and (best_diff is None or np.mean(diffs) < best_diff):
            best, best_diff = offset, float(np.mean(diffs))
    return best


def compare_decisions(old: list, new: list, source_height: int, offset: int = 0) -> dict:
    """Old vs new per-frame crop decisions (chosen_summary lists), old[i + offset] vs new[i].
    Crop centre shifts are in output pixels (the 9:16 clip is 1080 px wide)."""
    a, b = (old[offset:], new) if offset >= 0 else (old, new[-offset:])
    n = min(len(a), len(b))
    same = sum(1 for x, y in zip(a[:n], b[:n]) if x[0] == y[0])
    shifts = [abs(x[1] - y[1]) * TARGET_H / source_height for x, y in zip(a[:n], b[:n]) if x[0] == y[0] == "crop"]
    return {"frameOffset": offset, "framesCompared": n, "sameDecision": round(same / max(n, 1), 4),
            "meanShiftPx": round(sum(shifts) / len(shifts), 2) if shifts else 0.0,
            "maxShiftPx": round(max(shifts), 1) if shifts else 0.0,
            "framesShiftedOver10Px": sum(1 for s in shifts if s > 10)}


def differing_segments(old: list, new: list, source_height: int, offset: int = 0, min_shift_px: float = 10.0,
                       merge_gap: int = 5) -> list[dict]:
    """Stretches of frames where old[i + offset] and new[i] crop differently: one follows a
    speaker and the other shows the whole frame, or both follow a speaker more than
    min_shift_px (output pixels) apart, which means different people. Gaps of up to
    merge_gap frames are merged. Frame numbers are the new clip's."""
    a, b = (old[offset:], new) if offset >= 0 else (old, new[-offset:])
    start = -offset if offset < 0 else 0
    segments: list[dict] = []
    for i, (x, y) in enumerate(zip(a, b)):
        if x[0] != y[0]:
            kind = "old follows a speaker, new shows the whole frame" if x[0] == "crop" else \
                "old shows the whole frame, new follows a speaker"
        elif x[0] == "crop" and abs(x[1] - y[1]) * TARGET_H / source_height > min_shift_px:
            kind = "different person"
        else:
            continue
        frame = i + start
        last = segments[-1] if segments else None
        if last and last["kind"] == kind and frame - last["endFrame"] <= merge_gap + 1:
            last["endFrame"] = frame
        else:
            segments.append({"kind": kind, "startFrame": frame, "endFrame": frame})
    for seg in segments:
        mid = (seg["startFrame"] + seg["endFrame"]) // 2
        seg["midFrame"] = mid
        seg["frames"] = seg["endFrame"] - seg["startFrame"] + 1
        seg["old"], seg["new"] = a[mid - start], b[mid - start]
    return segments


__all__ = ["render_clip", "cut_segment", "check_footage_seek", "probe_encoder", "frame_thumbs", "flash_frames",
           "iter_clean_frames", "drop_flash_cuts", "choose_faces", "frame_candidates", "steady_faces", "scene_ranges",
           "count_switches", "min_hold_frames", "write_subtitles", "audio_fade", "chosen_summary",
           "frame_offset", "compare_decisions", "differing_segments", "RenderError", "DecodeError"]
