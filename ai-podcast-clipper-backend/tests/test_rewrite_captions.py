"""tools/rewrite_captions.py: captions of finished clips written again with the current
prompt. Only the caption changes; posted clips and hand-edited text are left alone."""

import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from tools import rewrite_captions  # noqa: E402


def words_of(text: str) -> list[dict]:
    return [{"start": 0.4 * i, "end": 0.4 * i + 0.3, "word": w} for i, w in enumerate(text.split())]


def make_job(tmp_path: pathlib.Path, status: str = "done") -> pathlib.Path:
    job_dir = tmp_path / "jobs" / "20261205-000000-abcdef"
    job_dir.mkdir(parents=True)
    posts = [{"title": "Hiring too fast", "caption": "Old caption one.", "hashtags": ["#hiring"],
              "credit": "Clip from Show"},
             {"title": "Posted one", "caption": "Old caption two.", "posted": {"shorts": "2026-12-04T10:00:00Z"}},
             {"title": "Edited one", "caption": "My own words.", "edited": True}]
    moments = [{"start": 4.0 * i, "end": 4.0 * i + 4, "title": p["title"], "reason": "r", "hook": "h",
                "post": dict(p)} for i, p in enumerate(posts)]
    job = {"id": job_dir.name, "title": "Ep", "status": status, "clips": [f"clip_{i}.mp4" for i in range(3)],
           "meta": {"channel": "Show"},
           "clipDetails": [{"name": f"clip_{i}.mp4", "score": 80, "post": dict(p)} for i, p in enumerate(posts)]}
    (job_dir / "job.json").write_text(json.dumps(job), encoding="utf-8")
    (job_dir / "moments.json").write_text(json.dumps(moments), encoding="utf-8")
    (job_dir / "transcript.json").write_text(json.dumps(words_of("word " * 40)), encoding="utf-8")
    return job_dir


def fake_generate(captions):
    def generate(client, model, system, user, schema, report=None, log=print):
        report["calls"] = 1
        report.setdefault("usage", []).append({"model": model, "input": 100, "output": 10, "ok": True})
        return [{"id": i, "title": "A new title", "caption": c, "hashtags": ["new"]} for i, c in enumerate(captions)]
    return generate


def test_only_the_caption_changes_and_posted_or_edited_clips_are_left_alone(tmp_path):
    job_dir = make_job(tmp_path)
    saved = rewrite_captions.rewrite(job_dir, object(), "m", dry_run=False, include_posted=False,
                                     include_edited=False, generate=fake_generate(["Hook first. Then more?"]))
    assert saved == 1
    job = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
    moments = json.loads((job_dir / "moments.json").read_text(encoding="utf-8"))
    first = job["clipDetails"][0]["post"]
    assert first == {"title": "Hiring too fast", "caption": "Hook first. Then more?", "hashtags": ["#hiring"],
                     "credit": "Clip from Show"}                      # title, hashtags, credit kept
    assert moments[0]["post"]["caption"] == "Hook first. Then more?"
    assert job["clipDetails"][1]["post"]["caption"] == "Old caption two."   # posted
    assert job["clipDetails"][2]["post"]["caption"] == "My own words."      # changed by hand


def test_a_dry_run_saves_nothing_and_a_running_video_is_skipped(tmp_path):
    job_dir = make_job(tmp_path)
    before = (job_dir / "job.json").read_text(encoding="utf-8")
    assert rewrite_captions.rewrite(job_dir, object(), "m", dry_run=True, include_posted=True,
                                    include_edited=True, generate=fake_generate(["a.", "b.", "c."])) == 3
    assert (job_dir / "job.json").read_text(encoding="utf-8") == before
    running = make_job(tmp_path / "other", status="processing")
    assert rewrite_captions.rewrite(running, object(), "m", dry_run=False, include_posted=True,
                                    include_edited=True, generate=fake_generate(["a."])) == 0
