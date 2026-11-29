"""The virtual camera (camera.py): still framings, eased glides, speaker changes."""

import numpy as np

import camera

W, H = 1920, 1080                      # a 1080p source: the 9:16 window is 607.5 px wide
WINDOW = camera.window_width(W, H)


def face(x, track=0, s=90.0):
    return {"track": track, "x": float(x), "y": 400.0, "s": s, "score": 1.0}


def moves(path):
    return [abs(q - p) for p, q in zip(path, path[1:]) if p is not None and q is not None and abs(q - p) > 1e-6]


def test_window_width_is_the_full_height_crop():
    assert abs(WINDOW - 607.5) < 1e-9
    assert camera.window_width(400, 1080) == 400          # a narrow source: the whole width


def test_nods_and_gestures_keep_the_window_still():
    rng = np.random.default_rng(1)
    xs = 900 + 40 * np.sin(np.arange(250) / 7) + rng.normal(0, 6, 250)   # +-40 px sway plus detector noise
    chosen = [face(x) for x in xs]
    path, stats = camera.plan(chosen, [(0, 250)], W, H)
    assert len(set(path)) == 1 and stats["holds"] == 1 and stats["movingFrames"] == 0
    assert abs(path[0] - np.median(xs)) < 1                              # centred on the person
    # the old behaviour moved on almost every frame
    assert len(moves(camera.follow_path(chosen))) > 200


def test_a_real_move_is_one_eased_glide_between_two_still_framings():
    xs = [700.0] * 100 + [1150.0] * 100                                  # leans far over and stays
    path, stats = camera.plan([face(x) for x in xs], [(0, 200)], W, H)
    assert stats["holds"] == 2 and stats["glides"] == 1
    assert path[0] == 700.0 and path[-1] == 1150.0
    steps = moves(path)
    assert 10 <= len(steps) <= int(camera.GLIDE_MAX_S * 25)              # one glide, no hops
    diffs = np.diff([p for p in path])
    assert np.all(diffs >= -1e-9)                                        # never moves back
    assert max(steps) < 60                                               # eased, not a jump


def test_the_face_stays_inside_the_window_through_a_glide():
    xs = np.concatenate([np.full(60, 700.0), np.linspace(700, 1200, 40), np.full(60, 1200.0)])
    chosen = [face(x) for x in xs]
    path, _ = camera.plan(chosen, [(0, len(xs))], W, H)
    for f, centre in zip(chosen, path):
        assert centre - WINDOW / 2 <= f["x"] - f["s"] and f["x"] + f["s"] <= centre + WINDOW / 2


def test_speaker_change_far_apart_is_a_cut():
    chosen = [face(500, 0)] * 80 + [face(1400, 1)] * 80
    path, stats = camera.plan(chosen, [(0, 160)], W, H)
    assert stats["switchCuts"] == 1 and stats["switchGlides"] == 0
    assert path[79] == 500 and path[80] == 1400


def test_speaker_change_close_by_glides():
    chosen = [face(800, 0)] * 80 + [face(1060, 1)] * 80                 # 260 px: under half a window
    path, stats = camera.plan(chosen, [(0, 160)], W, H)
    assert stats["switchGlides"] == 1 and stats["switchCuts"] == 0
    assert path[79] == 800 and path[-1] == 1060 and max(moves(path)) < 60


def test_speaker_change_inside_the_framing_does_not_move():
    chosen = [face(900, 0, s=60)] * 80 + [face(1010, 1, s=60)] * 80     # both fit in one framing
    path, stats = camera.plan(chosen, [(0, 160)], W, H)
    assert stats["switchStill"] == 1 and len(set(path)) == 1


def test_a_source_cut_and_the_whole_frame_are_cuts():
    chosen = [face(600)] * 50 + [face(1300, 1)] * 50 + [None] * 30 + [face(1250, 1)] * 40
    path, stats = camera.plan(chosen, [(0, 50), (50, 170)], W, H)
    assert path[49] == 600 and path[50] == 1300                          # new shot: straight there
    assert path[100:130] == [None] * 30
    assert path[130] == 1250 and stats["switchGlides"] == stats["switchCuts"] == 0


def test_window_stays_inside_the_frame():
    path, _ = camera.plan([face(40)] * 30 + [face(1900)] * 30, [(0, 30), (30, 60)], W, H)
    assert path[0] == WINDOW / 2 and path[-1] == W - WINDOW / 2


def test_motion_summary_counts_back_and_forth():
    still = camera.motion_summary([900.0] * 100, W, H)
    assert still == {"movingShare": 0.0, "pxPerSecond": 0.0, "reversalsPer10s": 0.0}
    wobble = camera.motion_summary([900 + 10 * ((i // 3) % 2) for i in range(100)], W, H)
    assert wobble["reversalsPer10s"] > 5


def test_camera_mode_setting(monkeypatch):
    monkeypatch.delenv("CAMERA_MODE", raising=False)
    assert camera.camera_mode() == "steady"
    monkeypatch.setenv("CAMERA_MODE", "follow")
    assert camera.camera_mode() == "follow"
    monkeypatch.setenv("CAMERA_MODE", "nonsense")
    assert camera.camera_mode() == "steady"


def test_a_close_up_holds_still_even_though_the_face_nearly_fills_the_window():
    xs = 960 + 60 * np.sin(np.arange(300) / 11)                          # a big face (424 px) leaning +-60 px
    path, stats = camera.plan([face(x, s=212) for x in xs], [(0, 300)], W, H)
    assert len(set(path)) == 1 and stats["glides"] == 0
    for x, centre in zip(xs, path):                                      # its centre part stays in view
        keep = camera.FACE_KEEP * WINDOW
        assert centre - WINDOW / 2 <= x - keep and x + keep <= centre + WINDOW / 2


def _two(n, speaking, xs=(500.0, 1400.0)):
    """Two people tracked in every frame; `speaking` = track id (or None) per frame."""
    candidates = [[face(xs[0], 0), face(xs[1], 1)] for _ in range(n)]
    chosen = [None if t is None else candidates[f][t] for f, t in enumerate(speaking)]
    return candidates, chosen


def test_a_short_interjection_far_away_does_not_cut_there_and_back():
    speaking = [0] * 60 + [1] * 17 + [0] * 60                           # 0.7 s from the other side of the room
    candidates, chosen = _two(len(speaking), speaking)
    out, stats = camera.hold_switches(candidates, chosen, [(0, len(speaking))], W, H, 38)
    assert [c["track"] for c in out] == [0] * len(speaking) and stats == {"shortSwitches": 1}
    path, plan_stats = camera.plan(out, [(0, len(speaking))], W, H)
    assert len(set(path)) == 1 and plan_stats["switchCuts"] == 0


def test_a_long_enough_switch_and_an_invisible_one_are_kept():
    speaking = [0] * 60 + [1] * 40 + [0] * 60                           # 1.6 s: a real turn
    candidates, chosen = _two(len(speaking), speaking)
    out, stats = camera.hold_switches(candidates, chosen, [(0, len(speaking))], W, H, 38)
    assert [c["track"] for c in out] == speaking and stats["shortSwitches"] == 0
    speaking = [0] * 60 + [1] * 15 + [0] * 60                           # side by side: no move, nothing to fix
    candidates, chosen = _two(len(speaking), speaking, xs=(900.0, 1000.0))
    out, _ = camera.hold_switches(candidates, chosen, [(0, len(speaking))], W, H, 38)
    assert [c["track"] for c in out] == speaking


def test_switch_min_setting(monkeypatch):
    monkeypatch.delenv("SWITCH_MIN_SECONDS", raising=False)
    assert camera.switch_min_frames() == 38
    monkeypatch.setenv("SWITCH_MIN_SECONDS", "0")
    assert camera.switch_min_frames() == 0
