"""
The virtual camera: where the 9:16 window sits on every frame of a clip.

render.py decides *who* to show on each frame (the speaker, or the whole frame); this
module decides *how the window moves*. It used to sit on the speaker's face centre every
frame, so each nod, lean or hand near the face moved the picture (measured on 48 real
clips: the window moved on 19% of frames, with 3-4 back-and-forth swings every 10 s).

The camera works like a locked-off operator (Google AutoFlip's "stationary" mode, the
dead zone of a PTZ tracking camera):

- hold: inside a shot, the window stays still for as long as the person's face, over
  that whole stretch, fits inside it with a margin on both sides (for a close-up, the
  central part of the face: see FACE_KEEP). Ordinary movement never moves it.
- glide: only when the face would leave that safe zone does the window move, in one
  eased glide (slow in, slow out), to a new still framing.
- speaker change inside a shot: if the new speaker already sits inside the current
  framing, nothing moves; if their framing overlaps the current one a lot, the window
  glides there (a cut between two nearly identical framings reads as a jump cut);
  otherwise it cuts, like a multicam edit, rather than panning across the room.
- a source cut, or a switch to or from the whole-frame layout, is always a cut.

Positions are in source pixels (the x of the window's centre); None = whole frame.
"""

from __future__ import annotations

import math
import os

import numpy as np

TARGET_W, TARGET_H = 1080, 1920
MARGIN = 0.05            # share of the window kept clear between the kept face and the window's edge
FACE_KEEP = 0.30         # the face kept inside: its box, but at most this share of the window each side of
                         # its centre (in a close-up the face box nearly fills the window; holding it whole
                         # would move the window on every lean, so the edges of a big face may touch it)
PLAN_SMOOTH_FRAMES = 25  # the face's extent is median-filtered over ~1 s before planning holds
GLIDE_MIN_S = 0.4        # a glide takes 0.4 s, plus up to 0.8 s more for a full window width
GLIDE_PER_WINDOW_S = 0.8
GLIDE_MAX_S = 1.2
SWITCH_GLIDE_MAX = 0.5   # a speaker change glides when the move is at most half a window, else cuts
SWITCH_MIN_SECONDS = 1.5 # a speaker change that moves the window needs the new speaker for this long
                         # (GAZED's minimum shot length); a shorter interjection stays on the speaker


def switch_min_frames(fps: float = 25.0) -> int:
    """SWITCH_MIN_SECONDS (default 1.5 s) in frames; 0 turns it off."""
    try:
        seconds = float(os.environ.get("SWITCH_MIN_SECONDS") or SWITCH_MIN_SECONDS)
    except ValueError:
        seconds = SWITCH_MIN_SECONDS
    return max(0, math.ceil(seconds * fps - 1e-9))


def camera_mode() -> str:
    """CAMERA_MODE: 'steady' (default, this module) or 'follow' (the old per-frame face centre)."""
    mode = (os.environ.get("CAMERA_MODE") or "steady").strip().lower()
    return mode if mode in ("steady", "follow") else "steady"


def window_width(frame_width: int, frame_height: int) -> float:
    """Width in source pixels of the full-height 9:16 window (render.crop_frame)."""
    return min(float(frame_width), TARGET_W * frame_height / TARGET_H)


def _medfilt(values: np.ndarray, size: int) -> np.ndarray:
    if len(values) < 3 or size < 3:
        return values
    size = min(size, len(values) if len(values) % 2 else len(values) - 1)
    half = size // 2
    padded = np.pad(values, half, mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, size)
    return np.median(windows, axis=1)


def smootherstep(t: np.ndarray) -> np.ndarray:
    """Ease in and out (zero speed and acceleration at both ends)."""
    t = np.clip(t, 0.0, 1.0)
    return t * t * t * (t * (6 * t - 15) + 10)


def glide_frames(distance: float, window: float, fps: float) -> int:
    seconds = GLIDE_MIN_S + GLIDE_PER_WINDOW_S * min(1.0, abs(distance) / max(window, 1.0))
    return max(2, int(round(min(GLIDE_MAX_S, seconds) * fps)))


def _segments(chosen: list, ranges: list[tuple[int, int]]) -> list[tuple[int, int, object]]:
    """Runs of one target (track id, or None for the whole frame) inside each shot."""
    out = []
    for start, end in ranges:
        a = start
        for i in range(start + 1, end + 1):
            if i == end or _label(chosen[i]) != _label(chosen[a]):
                out.append((a, i, _label(chosen[a])))
                a = i
    return out


def _label(face):
    return None if face is None else face.get("track", -1)


def _room(frame_width: int, frame_height: int) -> tuple[float, float]:
    window = window_width(frame_width, frame_height)
    return window, window * (1 - 2 * MARGIN)


def _kept(face: dict, window: float) -> tuple[float, float]:
    s = min(float(face.get("s", 0.0)), FACE_KEEP * window)
    return float(face["x"]) - s, float(face["x"]) + s


def hold_switches(candidates: list[list[dict]], chosen: list, ranges: list[tuple[int, int]],
                  frame_width: int, frame_height: int, min_frames: int) -> tuple[list, dict]:
    """No camera-moving speaker change shorter than min_frames inside a shot.

    steady_faces already removes any change shorter than SPEAKER_MIN_HOLD_SECONDS (0.5 s).
    A change the viewer sees (one that moves the window: both faces do not fit one
    framing) needs more: cutting to someone for a one-word interjection and straight back
    is jarring. Such a stretch shows the neighbouring speaker instead, when that person is
    tracked over it (the one with the higher speaking score there if both are)."""
    out = list(chosen)
    stats = {"shortSwitches": 0}
    if min_frames <= 1:
        return out, stats
    window, room = _room(frame_width, frame_height)
    by_track = [{c["track"]: c for c in frame} for frame in candidates]
    labels = [_label(f) for f in out]

    def moves(a: int, b: int, target) -> bool:
        lo, hi = [], []
        for f in range(a, b):
            for face in (out[f], by_track[f][target]):
                low, high = _kept(face, window)
                lo.append(low)
                hi.append(high)
        return max(hi) - min(lo) > room

    for start, end in ranges:
        changed = True
        while changed:
            changed = False
            runs = []
            for i in range(start, end):
                if runs and runs[-1][0] == labels[i]:
                    runs[-1][2] = i + 1
                else:
                    runs.append([labels[i], i, i + 1])
            for k, (label, a, b) in sorted(enumerate(runs), key=lambda r: (r[1][2] - r[1][1], r[1][1])):
                if label is None or b - a >= min_frames or len(runs) < 2:
                    continue
                options = []
                for nb in (runs[i] for i in (k - 1, k + 1) if 0 <= i < len(runs)):
                    target = nb[0]
                    if target is None or not all(target in by_track[f] for f in range(a, b)):
                        continue
                    if not moves(a, b, target):
                        continue           # an invisible change (no move): steady_faces' 0.5 s is enough
                    score = float(np.mean([by_track[f][target]["score"] for f in range(a, b)]))
                    options.append((score, target))
                if options:
                    _, target = max(options, key=lambda o: o[0])
                    for f in range(a, b):
                        out[f] = dict(by_track[f][target], held=True)
                        labels[f] = target
                    stats["shortSwitches"] += 1
                    changed = True
                    break
    return out, stats


def _holds(lo: np.ndarray, hi: np.ndarray, x: np.ndarray, room: float, prev: float | None,
           bounds: tuple[float, float]) -> list[tuple[int, int, float]]:
    """Split one person's stretch into still framings: each is the longest run of frames
    whose face extent fits in `room`; it keeps the previous position when that still
    frames the run (no move), else centres the run's median face position."""
    holds = []
    n = len(x)
    i = 0
    while i < n:
        top, bottom = hi[i], lo[i]
        j = i + 1
        while j < n and max(top, hi[j]) - min(bottom, lo[j]) <= room:
            top, bottom = max(top, hi[j]), min(bottom, lo[j])
            j += 1
        half = room / 2
        feasible = (top - half, bottom + half)          # centres that keep [bottom, top] inside
        if feasible[0] > feasible[1]:                   # one frame wider than the room: centre it
            feasible = ((top + bottom) / 2, (top + bottom) / 2)
        if prev is not None and feasible[0] - 1e-6 <= prev <= feasible[1] + 1e-6:
            centre = prev
        else:
            centre = float(np.clip(np.median(x[i:j]), *feasible))
        centre = float(np.clip(centre, *bounds))
        holds.append((i, j, centre))
        prev = centre
        i = j
    return holds


def _glide(path: list, a: int, b: int, start: float, end: float) -> None:
    """Eased move from `start` to `end` over frames [a, b)."""
    n = b - a
    for k in range(n):
        path[a + k] = start + (end - start) * float(smootherstep(np.array((k + 1) / n)))


def follow_path(chosen: list) -> list:
    """The old behaviour: the window centred on the face every frame."""
    return [face["x"] if face else None for face in chosen]


def plan(chosen: list, ranges: list[tuple[int, int]], frame_width: int, frame_height: int,
         fps: float = 25.0) -> tuple[list, dict]:
    """Window centre (source px) or None for each frame, and counts for the log."""
    n = len(chosen)
    path: list = [None] * n
    stats = {"holds": 0, "glides": 0, "switchGlides": 0, "switchCuts": 0, "switchStill": 0}
    window, room = _room(frame_width, frame_height)
    bounds = (window / 2, frame_width - window / 2)
    if bounds[0] > bounds[1]:
        bounds = (frame_width / 2, frame_width / 2)
    prev_shot = None
    prev: float | None = None
    for a, b, label in _segments(chosen, ranges):
        shot = next(r for r in ranges if r[0] <= a < r[1])
        if shot != prev_shot:
            prev, prev_shot = None, shot
        if label is None:
            prev = None
            continue
        faces = chosen[a:b]
        x = np.array([float(f["x"]) for f in faces])
        s = np.minimum([float(f.get("s", 0.0)) for f in faces], FACE_KEEP * window)
        lo = _medfilt(x - s, PLAN_SMOOTH_FRAMES)
        hi = _medfilt(x + s, PLAN_SMOOTH_FRAMES)
        holds = _holds(lo, hi, x, room, prev, bounds)
        for i, j, centre in holds:
            for f in range(a + i, a + j):
                path[f] = centre
        stats["holds"] += len(holds)

        # The speaker changed inside this shot: still, glide or cut to the new framing.
        if prev is not None:
            first = holds[0][2]
            move = first - prev
            if abs(move) < 0.5:
                stats["switchStill"] += 1
            elif abs(move) <= SWITCH_GLIDE_MAX * window:
                g = min(glide_frames(move, window, fps), holds[0][1] - holds[0][0])
                _glide(path, a, a + g, prev, first)
                stats["switchGlides"] += 1
            else:
                stats["switchCuts"] += 1

        # Moves between still framings of the same person: an eased glide centred on the
        # moment the face would leave the safe zone, kept inside the two holds.
        for (i0, j0, c0), (i1, j1, c1) in zip(holds, holds[1:]):
            if abs(c1 - c0) < 0.5:
                continue
            g = glide_frames(c1 - c0, window, fps)
            g = min(g, (j0 - i0) + (j1 - i1))
            start = max(a + i0, a + i1 - g // 2)
            end = min(a + j1, start + g)
            _glide(path, start, end, c0, c1)
            stats["glides"] += 1
        prev = holds[-1][2]
    moved = sum(1 for p, q in zip(path, path[1:]) if p is not None and q is not None and abs(q - p) >= 0.5)
    stats["movingFrames"] = moved
    return path, stats


def motion_summary(path: list, frame_width: int, frame_height: int, fps: float = 25.0,
                   ranges: list[tuple[int, int]] | None = None) -> dict:
    """How much the window moves inside shots, in output pixels (for comparing camera paths).
    Steps across a source cut (`ranges`) and jumps of half the output or more (a cut to
    another speaker) are not camera movement."""
    scale = TARGET_H / frame_height
    cuts = {a for a, _ in ranges or []}
    steps = [(q - p) * scale for i, (p, q) in enumerate(zip(path, path[1:]), start=1)
             if p is not None and q is not None and i not in cuts and abs(q - p) * scale < 0.5 * TARGET_W]
    seconds = max(len(path) / fps, 1e-9)
    moving = [s for s in steps if abs(s) >= 1.0]
    reversals = sum(1 for u, v in zip(moving, moving[1:]) if (u > 0) != (v > 0))
    return {"movingShare": round(len(moving) / max(len(steps), 1), 3),
            "pxPerSecond": round(float(sum(abs(s) for s in moving)) / seconds, 1),
            "reversalsPer10s": round(10 * reversals / seconds, 2)}
