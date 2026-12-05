"""The proposal model (GEMINI_PROPOSE_MODEL, Flash-Lite by default) reads the transcript in
15-minute pieces; the judge stays on the ranking model (GEMINI_MODELS)."""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from test_clip_quality import ids_in, make_words_long, quiet, verdict  # noqa: E402

import moments  # noqa: E402
import settings  # noqa: E402


def fake_gemini(calls):
    """Proposes the 3rd to 5th line of each piece; the judge keeps every candidate."""

    def generate(client, model, system, user, schema, report=None, log=print):
        stage = "judge" if user.startswith("Candidates") else "propose"
        calls.append((stage, model))
        report.setdefault("usage", []).append({"model": model, "served": model, "ok": True})
        if stage == "judge":
            return [verdict(i) for i in ids_in(user)]
        stamps = [line for line in user.splitlines() if line.startswith("[")]
        start = float(stamps[2][1:].split("-")[0])
        end = float(stamps[7][1:].split("]")[0].split("-")[1])
        return [{"start": start, "end": end, "title": "t", "hook": "h", "reason": "r", "hotspot": "",
                 "hook_score": 6, "standalone": 6, "payoff_score": 6, "emotion": 6, "value": 6,
                 "shareability": 6}]

    return generate


def test_proposals_come_from_the_propose_model_and_the_judge_from_the_ranking_model():
    words = make_words_long(300)          # ~32 min: three 15-minute pieces
    calls, report = [], {}
    moments.select_moments(words, 3, None, "gemini-3.8-flash", None, generate=fake_gemini(calls), log=quiet,
                           report=report, min_clips=1, propose_model="gemini-3.5-flash-lite")
    proposals = [m for stage, m in calls if stage == "propose"]
    assert len(proposals) == len(moments.split_windows(moments.build_lines(words))) == 3
    assert set(proposals) == {"gemini-3.5-flash-lite"}
    assert [m for stage, m in calls if stage == "judge"] == ["gemini-3.8-flash"]
    assert report["proposedBy"] == "gemini-3.5-flash-lite"


def test_default_propose_model_is_flash_lite_and_a_short_video_is_one_piece(monkeypatch):
    monkeypatch.setattr(moments, "GEMINI_PROPOSE_MODEL", moments.DEFAULT_PROPOSE_MODEL)
    words = make_words_long(120)          # ~13 min
    calls = []
    moments.select_moments(words, 3, None, "gemini-3.8-flash", None, generate=fake_gemini(calls), log=quiet,
                           report={}, min_clips=1)
    assert calls == [("propose", "gemini-3.5-flash-lite"), ("judge", "gemini-3.8-flash")]


def test_a_failing_propose_model_falls_back_to_the_ranking_chain(monkeypatch):
    monkeypatch.setattr(moments, "GEMINI_MODELS", ["gemini-3.8-flash", "gemini-3.6-flash"])
    assert moments.model_chain("gemini-3.5-flash-lite") == ["gemini-3.5-flash-lite", "gemini-3.8-flash",
                                                             "gemini-3.6-flash"]


def test_the_propose_model_setting_reaches_the_containers():
    assert settings.container_settings({"GEMINI_PROPOSE_MODEL": "gemini-3.8-flash"}) == {
        "GEMINI_PROPOSE_MODEL": "gemini-3.8-flash"}
