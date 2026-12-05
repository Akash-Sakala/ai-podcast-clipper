"""The light editor (editor.py): clips moved by whole sentences or words and rendered again
(one at a time or as a batch), caption fixes, drafts, Undo, the edit log and Rewrite (new post
text from Gemini), with the fake Modal of test_two_phase."""

import json
import pathlib
import sys
import types

import pytest
from test_two_phase import JOB_ID, World, make_job, read

import cancel
import clipsets
import editor
import moments
import notify
import phases
import transfer

SENTENCE_S = 6.0


def words(n_sentences=60, per=12):
    """Sentences of SENTENCE_S seconds (12 words each, the last ending with a full stop),
    with a short pause between sentences."""
    out = []
    for s in range(n_sentences):
        base = s * SENTENCE_S
        step = (SENTENCE_S - 0.5) / per
        for w in range(per):
            text = f"w{s}_{w}" + ("." if w == per - 1 else "")
            out.append({"word": text, "start": round(base + w * step, 3),
                        "end": round(base + (w + 1) * step - 0.02, 3)})
    return out


def sentence(i):
    """(start of sentence i's first word, end of its last word)."""
    ws = [w for w in words() if w["word"].startswith(f"w{i}_")]
    return ws[0]["start"], ws[-1]["end"]


# Two clips cut by the run (padded like every cut): sentences 10-17 (48 s) and 30-37.
MOMENTS = [{"start": 59.74, "end": 107.74, "rank": 1, "score": 81, "title": "a",
            "post": {"title": "First", "caption": "c", "hashtags": ["#a"]}},
           {"start": 179.74, "end": 227.74, "rank": 2, "score": 77, "title": "b",
            "post": {"title": "Second", "caption": "c2", "hashtags": ["#b"], "credit": "Mine",
                     "posted": {"shorts": "2026-12-01T10:00:00Z"}}}]


def edit_job(tmp_path, **fields):
    data = {"status": "done", "mode": "full", "clips": ["clip_0.mp4", "clip_1.mp4"],
            "clipDetails": [{"name": "clip_0.mp4", "rank": 1, "start": 59.74, "end": 107.74,
                             "post": MOMENTS[0]["post"]},
                            {"name": "clip_1.mp4", "rank": 2, "start": 179.74, "end": 227.74,
                             "post": MOMENTS[1]["post"]}],
            "engine": {"transcriber": "parakeet"}, "ranking": {"model": "gemini-3.8-flash", "valid": 2}, **fields}
    job_dir = make_job(tmp_path, **data)
    (job_dir / "transcript.json").write_text(json.dumps(words()))
    (job_dir / "moments.json").write_text(json.dumps(MOMENTS))
    (job_dir / "clips").mkdir()
    for i in range(2):
        (job_dir / "clips" / f"clip_{i}.mp4").write_bytes(f"old {i}".encode())
        (job_dir / "clips" / f"clip_{i}.jpg").write_bytes(f"old poster {i}".encode())
    return job_dir


def one_clip(world, ok=True):
    """render_clips for the one edited moment: it writes clip_0 (or fails)."""
    def outcome(call):
        if not ok:
            return {"clips": [], "errors": ["clip_0: encoding failed"], "timings": {"render": 30.0}, "usages": []}
        world.files[f"/{JOB_ID}/clips/clip_0.mp4"] = b"edited clip"
        return {"clips": ["clip_0.mp4"], "errors": [], "timings": {"render": 52.0}, "gpu": "A10",
                "clipTimings": [{"clip": "clip_0.mp4", "seconds": 50.0}], "cost": {"usd": 0.03}, "usages": [],
                "orchestratorSeconds": 55.0, "orchestrator": {"cpu": 0.125, "memoryGiB": 0.25}}
    return outcome


@pytest.fixture
def world(tmp_path, monkeypatch):
    w = World(tmp_path, monkeypatch)
    w.outcomes["render_clips"] = one_clip(w)
    monkeypatch.setattr(editor, "save_clip_poster", lambda clip: clip.with_suffix(".jpg").write_bytes(b"poster"))
    monkeypatch.setattr(editor, "refresh_modal_bill", lambda *a, **k: None)
    return w


# --------------------------------------------------------------------------- #
# Planning an edit
# --------------------------------------------------------------------------- #

def test_extending_by_sentences_pads_like_every_cut_and_keeps_the_original(tmp_path):
    job_dir = edit_job(tmp_path)
    start, _ = sentence(28)
    _, end = sentence(39)
    index, moments, edited = editor.plan_edit(editor.Job(job_dir), "clip_1.mp4", start, end)
    assert index == 1 and len(moments) == 2
    assert start - 0.3 <= edited["start"] < start and end < edited["end"] <= end + 0.6      # breathing room
    assert edited["original"] == {"start": 179.74, "end": 227.74}
    assert edited["score"] == 77 and edited["post"] == MOMENTS[1]["post"]                  # rank, score, text stay


def test_an_edit_back_to_the_original_range_drops_the_original(tmp_path):
    job_dir = edit_job(tmp_path)
    moments = [dict(m) for m in MOMENTS]
    moments[1] = {**moments[1], "start": 167.74, "end": 239.74, "original": {"start": 179.74, "end": 227.74}}
    (job_dir / "moments.json").write_text(json.dumps(moments))
    _, _, edited = editor.plan_edit(editor.Job(job_dir), "clip_1.mp4", sentence(30)[0], sentence(37)[1])
    assert "original" not in edited and (edited["start"], edited["end"]) == (179.74, 227.74)


def test_undo_goes_back_to_the_original_range_exactly(tmp_path):
    job_dir = edit_job(tmp_path)
    moments = [dict(m) for m in MOMENTS]
    moments[0] = {**moments[0], "start": 47.8, "end": 107.74, "original": {"start": 59.74, "end": 107.74}}
    (job_dir / "moments.json").write_text(json.dumps(moments))
    _, _, edited = editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", undo=True)
    assert (edited["start"], edited["end"]) == (59.74, 107.74) and "original" not in edited


@pytest.mark.parametrize("first,last,why", [
    (10, 13, r"would run 2\d s"),          # too short (4 sentences)
    (5, 30, r"would run 1[45]\d s"),       # too long
    (10, 17, "Nothing changed"),           # the clip's own range
])
def test_edits_outside_the_rules_are_refused(tmp_path, first, last, why):
    job_dir = edit_job(tmp_path)
    with pytest.raises(editor.EditError, match=why):
        editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", sentence(first)[0], sentence(last)[1])


def test_no_edit_while_a_comparison_waits_or_for_an_unknown_clip(tmp_path):
    job_dir = edit_job(tmp_path, comparison={"new": {"clips": ["clip_0.mp4"]}})
    with pytest.raises(editor.EditError, match="keep a set first"):
        editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", 0, 60)
    job_dir = edit_job(tmp_path / "b")
    with pytest.raises(editor.EditError, match="not one of this video's clips"):
        editor.plan_edit(editor.Job(job_dir), "clip_7.mp4", 0, 60)
    with pytest.raises(editor.EditError, match="has not been edited"):
        editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", undo=True)


# --------------------------------------------------------------------------- #
# Running an edit
# --------------------------------------------------------------------------- #

def test_an_edit_renders_only_that_clip_and_puts_it_in_place(tmp_path, world):
    job_dir = edit_job(tmp_path)
    start, end = sentence(28)[0], sentence(39)[1]
    assert editor.run_edit_clip(job_dir, "clip_1.mp4", start, end) == 0

    assert [name for name, _ in world.spawns] == ["render_clips"]                # no transcription, no Gemini
    rendered = world.spawns[0][1][1]
    assert len(rendered) == 1 and rendered[0]["original"] == {"start": 179.74, "end": 227.74}
    assert [remote for _, remote in world.uploads if "footage" in remote] == [f"/{JOB_ID}/footage/clip_0.mp4"]
    assert (job_dir / "clips" / "clip_1.mp4").read_bytes() == b"edited clip"
    assert (job_dir / "clips" / "clip_1.jpg").read_bytes() == b"poster"
    assert (job_dir / "clips" / "clip_0.mp4").read_bytes() == b"old 0"          # the other clips stay
    assert not (job_dir / editor.EDIT_DIR).exists()

    data = read(job_dir)
    assert data["status"] == "done" and data["mode"] == "edit" and data["message"] == "Clip 2 rendered again"
    assert data["clips"] == ["clip_0.mp4", "clip_1.mp4"]
    detail = data["clipDetails"][1]
    assert detail["start"] == rendered[0]["start"] and detail["end"] == rendered[0]["end"]
    assert detail["original"] == {"start": 179.74, "end": 227.74} and detail["post"] == MOMENTS[1]["post"]
    assert data["clipEdit"]["status"] == "done" and data["clipEdit"]["clips"] == ["clip_1.mp4"]
    assert data["clipEdit"]["results"] == {"clip_1.mp4": "done"} and data["clipEdit"]["errors"] == {}
    assert data["runs"][-1]["mode"] == "edit" and data["runs"][-1]["clips"] == 1
    assert "clipSources" not in data["runs"][-1]
    saved = json.loads((job_dir / "moments.json").read_text())
    assert saved[1]["start"] == detail["start"] and saved[1]["original"] == detail["original"]
    assert saved[0] == MOMENTS[0]


def test_a_failed_render_keeps_the_old_clip(tmp_path, world):
    world.outcomes["render_clips"] = one_clip(world, ok=False)
    job_dir = edit_job(tmp_path)
    assert editor.run_edit_clip(job_dir, "clip_0.mp4", sentence(8)[0], sentence(17)[1]) == 1
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"]["status"] == "failed"
    assert "encoding failed" in data["clipEdit"]["errors"]["clip_0.mp4"] and "unchanged" in data["message"]
    assert data["clipEdit"]["results"] == {"clip_0.mp4": "failed"}
    assert (job_dir / "clips" / "clip_0.mp4").read_bytes() == b"old 0"
    assert json.loads((job_dir / "moments.json").read_text()) == MOMENTS
    assert data["clipDetails"][0]["start"] == 59.74 and data["runs"][-1]["status"] == "failed"


def test_undo_renders_the_original_range(tmp_path, world):
    job_dir = edit_job(tmp_path)
    assert editor.run_edit_clip(job_dir, "clip_1.mp4", sentence(28)[0], sentence(39)[1]) == 0
    assert editor.run_edit_clip(job_dir, "clip_1.mp4", undo=True) == 0
    assert world.spawns[-1][1][1][0]["start"] == 179.74
    data = read(job_dir)
    assert data["message"] == "Clip 2 is back to its original range"
    assert "original" not in data["clipDetails"][1] and data["clipDetails"][1]["start"] == 179.74
    assert "original" not in json.loads((job_dir / "moments.json").read_text())[1]


def test_a_refused_edit_runs_nothing(tmp_path, world):
    job_dir = edit_job(tmp_path, status="queued", mode="edit")      # as the app leaves it before the runner starts
    assert editor.run_edit_clip(job_dir, "clip_0.mp4", sentence(10)[0], sentence(12)[1]) == 2
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"]["status"] == "failed" and "would run" in data["message"]
    assert world.spawns == [] and world.uploads == []


# --------------------------------------------------------------------------- #
# Rewrite
# --------------------------------------------------------------------------- #

def test_rewrite_asks_gemini_for_the_current_range_and_keeps_credit_and_posted(tmp_path, monkeypatch):
    job_dir = edit_job(tmp_path)
    sent = {}

    def remote(moments, words_, context):
        sent.update(moments=moments, words=words_, context=context)
        return {"posts": [{"title": "New title", "caption": "New caption", "hashtags": ["#new"]}],
                "ranking": {"usage": []}, "cost": {"usd": 0.001}, "usages": [], "orchestratorSeconds": 4.0,
                "orchestrator": {"cpu": 0.125, "memoryGiB": 0.5}}

    monkeypatch.setattr(editor, "lookup_functions",
                        lambda names: {names[0]: types.SimpleNamespace(remote=remote)})
    assert editor.run_rewrite_post(job_dir, "clip_1.mp4") == 0
    assert sent["moments"][0]["start"] == 179.74
    assert min(w["start"] for w in sent["words"]) >= 179.74 - editor.WORDS_AROUND_S
    assert max(w["start"] for w in sent["words"]) <= 227.74 + editor.WORDS_AROUND_S
    data = read(job_dir)
    post = data["clipDetails"][1]["post"]
    assert post == {"title": "New title", "caption": "New caption", "hashtags": ["#new"], "credit": "Mine",
                    "posted": {"shorts": "2026-12-01T10:00:00Z"}}
    assert data["postRewrite"]["status"] == "done" and "runs" not in data      # the ledger only
    ledger = (tmp_path / "stats" / "runs.jsonl").read_text().splitlines()
    assert json.loads(ledger[-1])["mode"] == "post"


def test_a_failed_rewrite_leaves_the_text(tmp_path, monkeypatch):
    job_dir = edit_job(tmp_path)

    def broken(names):
        raise RuntimeError("The deployed Modal app has no write_post function")

    monkeypatch.setattr(editor, "lookup_functions", broken)
    assert editor.run_rewrite_post(job_dir, "clip_0.mp4") == 1
    data = read(job_dir)
    assert data["clipDetails"][0]["post"] == MOMENTS[0]["post"]
    assert data["postRewrite"]["status"] == "failed" and "write_post" in data["postRewrite"]["error"]


# --------------------------------------------------------------------------- #
# Notifications and Cancel
# --------------------------------------------------------------------------- #

def test_notifications_name_the_edited_clip():
    done = {"status": "done", "mode": "edit", "clips": ["clip_0.mp4", "clip_1.mp4"], "title": "Show",
            "clipEdit": {"clip": "clip_1.mp4", "status": "done"}, "timings": {"total": 95}}
    assert notify.finished_heading(done) == "Clip 2 is ready again"
    assert notify.finished_body(done) == "Show. Took 1 min 35 s."
    failed = {**done, "clipEdit": {"clip": "clip_1.mp4", "status": "failed"}}
    assert notify.finished_heading(failed) == "Couldn't render clip 2 again"
    assert notify.finished_body(failed) == "Show. The clip is unchanged."


def test_cancelling_an_edit_keeps_the_clips(tmp_path, monkeypatch):
    job_dir = edit_job(tmp_path, status="processing", mode="edit", pid=4242,
                       clipEdit={"clip": "clip_0.mp4", "status": "running"}, progress={"stage": "rendering"})
    (job_dir / editor.EDIT_DIR).mkdir()
    (job_dir / editor.EDIT_DIR / "clip_0.mp4").write_bytes(b"half")
    monkeypatch.setattr(transfer, "cancel_call_id", lambda call_id: True)

    class Volume:
        def remove_file(self, path, recursive=False):
            pass

    assert cancel.cancel_job(job_dir, open_volume=Volume, stop=lambda pid: True, runner_check=lambda pid: True,
                             alive=lambda pid: True, sleep=lambda s: None) == 0
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"] is None and data["cancelledAt"]
    assert not (job_dir / editor.EDIT_DIR).exists() and (job_dir / "clips" / "clip_0.mp4").read_bytes() == b"old 0"


# --------------------------------------------------------------------------- #
# v2: word snap, batches, caption fixes, drafts, the edit log
# --------------------------------------------------------------------------- #

def word(sentence_i, word_i):
    """(start, end) of one word of words()."""
    w = [w for w in words() if w["word"].rstrip(".") == f"w{sentence_i}_{word_i}"][0]
    return w["start"], w["end"]


def test_word_snap_pads_within_the_gaps(tmp_path):
    job_dir = edit_job(tmp_path)
    start, _ = word(10, 3)                       # mid-sentence: 0.02 s from the word before
    _, end = word(17, 5)
    _, _, edited = editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", start + 0.04, end - 0.03, snap="word")
    assert edited["start"] == round(start - 0.01, 3) and edited["end"] == round(end + 0.01, 3)   # half the gap
    first, _ = word(8, 0)                        # a sentence start: 0.52 s of pause before it
    _, last = word(17, 11)
    _, _, edited = editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", first, last, snap="word")
    assert edited["start"] == round(first - editor.WORD_LEAD_S, 3)
    assert edited["end"] == round(last + editor.WORD_TAIL_S, 3)
    assert edited["original"] == {"start": 59.74, "end": 107.74}


def test_a_word_range_under_30_seconds_is_refused(tmp_path):
    job_dir = edit_job(tmp_path)
    with pytest.raises(editor.EditError, match=r"would run 2\d s"):
        editor.plan_edit(editor.Job(job_dir), "clip_0.mp4", word(10, 0)[0], word(14, 5)[1], snap="word")


def test_edit_specs_are_read_from_a_file_and_checked(tmp_path):
    spec = tmp_path / "edit-spec.json"
    spec.write_text(json.dumps([{"clip": "clip_0.mp4", "start": 48, "end": "107.5", "snap": "word"},
                                {"clip": "clip_1.mp4", "captions": True, "snap": "bogus"}]))
    assert editor.read_edit_specs(f"@{spec}") == [
        {"clip": "clip_0.mp4", "start": 48.0, "end": 107.5, "snap": "word", "captions": False, "undo": False},
        {"clip": "clip_1.mp4", "snap": "sentence", "captions": True, "undo": False}]
    assert not spec.exists()                                   # read once, then deleted
    assert editor.read_edit_specs('{"clip": "clip_2.mp4", "undo": true}')[0]["undo"] is True
    for bad in ("[]", '[{"start": 1}]', '[{"clip": "clip_0.mp4", "start": "soon"}]',
                '[{"clip": "clip_0.mp4", "start": -4, "end": 50}]', "not json"):
        with pytest.raises(editor.EditError):
            editor.read_edit_specs(bad)


def three_clip_job(tmp_path, **fields):
    """edit_job plus a third clip (sentences 50-57)."""
    moments = [*MOMENTS, {"start": 299.74, "end": 347.74, "rank": 3, "score": 70, "title": "c"}]
    job_dir = edit_job(tmp_path, clips=["clip_0.mp4", "clip_1.mp4", "clip_2.mp4"], **fields)
    data = read(job_dir)
    data["clipDetails"].append({"name": "clip_2.mp4", "rank": 3, "start": 299.74, "end": 347.74})
    (job_dir / "job.json").write_text(json.dumps(data))
    (job_dir / "moments.json").write_text(json.dumps(moments))
    (job_dir / "clips" / "clip_2.mp4").write_bytes(b"old 2")
    return job_dir, moments


def test_a_batch_renders_in_one_call_and_reports_each_clip(tmp_path, world):
    drafts = {"clip_0.mp4": {"start": sentence(8)[0], "end": sentence(17)[1], "snap": "sentence"},
              "clip_1.mp4": {"start": sentence(30)[0], "end": sentence(32)[1], "snap": "sentence"},
              "clip_2.mp4": {"captions": True}}
    job_dir, moments = three_clip_job(tmp_path, clipDrafts=drafts)

    def render(call):                       # the first clip renders, the second fails
        world.files[f"/{JOB_ID}/clips/clip_0.mp4"] = b"edited clip"
        return {"clips": ["clip_0.mp4"], "errors": ["clip_1: encoding failed"], "timings": {"render": 60.0},
                "gpu": "A10", "cost": {"usd": 0.06}, "usages": [], "orchestratorSeconds": 62.0,
                "orchestrator": {"cpu": 0.125, "memoryGiB": 0.25}}

    world.outcomes["render_clips"] = render
    specs = [{"clip": c, **d} for c, d in drafts.items()]
    assert editor.run_edit_clips(job_dir, specs) == 1

    assert [name for name, _ in world.spawns] == ["render_clips"]                       # one Modal call
    sent = world.spawns[0][1][1]
    assert len(sent) == 2 and sent[0]["original"] == {"start": 59.74, "end": 107.74}
    assert (sent[1]["start"], sent[1]["end"]) == (299.74, 347.74)                      # captions only: same range
    assert (job_dir / "clips" / "clip_0.mp4").read_bytes() == b"edited clip"
    assert (job_dir / "clips" / "clip_1.mp4").read_bytes() == b"old 1"
    assert (job_dir / "clips" / "clip_2.mp4").read_bytes() == b"old 2"

    data = read(job_dir)
    edit = data["clipEdit"]
    assert data["status"] == "done" and edit["status"] == "partial"
    assert edit["clips"] == ["clip_0.mp4", "clip_2.mp4"]
    assert edit["results"] == {"clip_0.mp4": "done", "clip_2.mp4": "failed"}
    assert "would run" in edit["errors"]["clip_1.mp4"] and "encoding failed" in edit["errors"]["clip_2.mp4"]
    assert set(data["clipDrafts"]) == {"clip_1.mp4", "clip_2.mp4"}                     # failed: drafts stay
    assert data["message"] == "1 of 2 clips rendered again; clip 3 is unchanged"
    assert data["clipDetails"][0]["start"] == sent[0]["start"] and data["clipDetails"][2]["start"] == 299.74
    saved = json.loads((job_dir / "moments.json").read_text())
    assert saved[0]["start"] == sent[0]["start"] and saved[1:] == moments[1:]
    assert [r["mode"] for r in data["runs"]] == ["edit"] and data["runs"][0]["clips"] == 1
    ledger = [json.loads(line) for line in (tmp_path / "stats" / "runs.jsonl").read_text().splitlines()]
    assert [(r["mode"], r["status"], r["clips"]) for r in ledger] == [("edit", "done", 1)]
    assert notify.finished_heading({**data, "title": "Show"}) == "1 of 2 clips are ready again"
    assert notify.finished_body({**data, "title": "Show"}) == "Show. Clips 2 and 3 are unchanged."

    log = [json.loads(line) for line in (tmp_path / "stats" / "edits.jsonl").read_text().splitlines()]
    assert len(log) == 1 and log[0]["clip"] == "clip_0.mp4" and log[0]["edge"] == "start"
    assert log[0]["sentencesAdded"] == 2 and log[0]["from"] == {"start": 59.74, "end": 107.74}


def test_a_caption_fix_renders_the_same_range_with_the_fixed_transcript(tmp_path, world, monkeypatch):
    job_dir = edit_job(tmp_path, clipDrafts={"clip_1.mp4": {"captions": True}})
    fixed = words()
    index = next(i for i, w in enumerate(fixed) if w["word"] == "w31_0")
    fixed[index]["word"] = "Nadella"
    (job_dir / "transcript.json").write_text(json.dumps(fixed))
    uploaded = []
    real_upload = phases.upload_transcript

    def upload(job, volume):
        uploaded.append(json.loads((job.dir / "transcript.json").read_text())[index]["word"])
        real_upload(job, volume)

    monkeypatch.setattr(phases, "upload_transcript", upload)
    assert editor.run_edit_clip(job_dir, "clip_1.mp4", captions=True) == 0
    assert uploaded == ["Nadella"]
    assert ("transcript.json", f"/{JOB_ID}/transcript.json") in world.uploads
    sent = world.spawns[0][1][1][0]
    assert (sent["start"], sent["end"]) == (179.74, 227.74) and "original" not in sent
    data = read(job_dir)
    assert data["message"] == "Clip 2 rendered again" and data["clipDrafts"] is None
    assert "original" not in data["clipDetails"][1]
    assert json.loads((job_dir / "moments.json").read_text()) == MOMENTS
    assert (job_dir / "clips" / "clip_1.mp4").read_bytes() == b"edited clip"


def test_every_refused_spec_runs_nothing(tmp_path, world):
    job_dir = edit_job(tmp_path, status="queued", mode="edit")
    specs = [{"clip": "clip_0.mp4", "start": sentence(10)[0], "end": sentence(12)[1]},
             {"clip": "clip_9.mp4", "captions": True}]
    assert editor.run_edit_clips(job_dir, specs) == 2
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"]["status"] == "failed"
    assert set(data["clipEdit"]["errors"]) == {"clip_0.mp4", "clip_9.mp4"}
    assert world.spawns == [] and world.uploads == []
    assert notify.finished_heading(data) == "Couldn't render the edited clips"


def test_batch_notifications_count_the_clips():
    base = {"status": "done", "mode": "edit", "title": "Show", "timings": {"total": 130}}
    every = {**base, "clipEdit": {"clips": ["clip_0.mp4", "clip_3.mp4"], "status": "done",
                                  "results": {"clip_0.mp4": "done", "clip_3.mp4": "done"}, "errors": {}}}
    assert notify.finished_heading(every) == "2 clips are ready again"
    assert notify.finished_body(every) == "Show. Took 2 min 10 s."
    none = {**base, "clipEdit": {"clips": ["clip_0.mp4", "clip_3.mp4"], "status": "failed",
                                 "results": {"clip_0.mp4": "failed", "clip_3.mp4": "failed"}, "errors": {}}}
    assert notify.finished_heading(none) == "Couldn't render the edited clips"
    assert notify.finished_body(none) == "Show. The clips are unchanged."


def test_runner_reads_edit_clips_and_still_takes_edit_clip(tmp_path, monkeypatch):
    import runner

    job_dir = edit_job(tmp_path)
    spec = job_dir / "edit-spec.json"
    spec.write_text(json.dumps([{"clip": "clip_0.mp4", "start": 48, "end": 107.5, "snap": "word"},
                                {"clip": "clip_1.mp4", "captions": True}]))
    seen = []
    monkeypatch.setattr(runner, "notify_finished", lambda job_dir: None)
    monkeypatch.setattr(runner, "stop_on_signals", lambda: [])
    monkeypatch.setattr(runner.settings, "apply_user_settings", lambda data_dir: None)
    monkeypatch.setattr(runner, "run_edit_clips", lambda job_dir, specs, *a: seen.append(specs) or 0)
    monkeypatch.setattr(editor, "run_edit_clips", lambda job_dir, specs, *a: seen.append(specs) or 0)

    monkeypatch.setattr(sys, "argv", ["runner.py", "--job-dir", str(job_dir), "--edit-clips", f"@{spec}"])
    assert runner.main() == 0
    assert [s["clip"] for s in seen[0]] == ["clip_0.mp4", "clip_1.mp4"] and seen[0][0]["snap"] == "word"
    assert not spec.exists()

    monkeypatch.setattr(sys, "argv", ["runner.py", "--job-dir", str(job_dir), "--edit-clip", "clip_1.mp4",
                                      "--start", "168", "--end", "233.5"])
    assert runner.main() == 0
    assert seen[1] == [{"clip": "clip_1.mp4", "start": 168.0, "end": 233.5, "undo": False, "snap": "sentence",
                        "captions": False}]

    monkeypatch.setattr(sys, "argv", ["runner.py", "--job-dir", str(job_dir), "--edit-clips", "[]"])
    assert runner.main() == 2
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"]["status"] == "failed" and "no clips" in data["message"]


def test_cancelling_an_edit_keeps_the_drafts(tmp_path, monkeypatch):
    drafts = {"clip_0.mp4": {"start": 48.0, "end": 107.48, "snap": "sentence"}}
    job_dir = edit_job(tmp_path, status="processing", mode="edit", pid=4242, clipDrafts=drafts,
                       clipEdit={"clips": ["clip_0.mp4"], "status": "running", "results": {"clip_0.mp4": "running"}},
                       progress={"stage": "rendering"})
    monkeypatch.setattr(transfer, "cancel_call_id", lambda call_id: True)

    class Volume:
        def remove_file(self, path, recursive=False):
            pass

    assert cancel.cancel_job(job_dir, open_volume=Volume, stop=lambda pid: True, runner_check=lambda pid: True,
                             alive=lambda pid: True, sleep=lambda s: None) == 0
    data = read(job_dir)
    assert data["status"] == "done" and data["clipEdit"] is None and data["clipDrafts"] == drafts


def test_keeping_a_comparison_set_moves_drafts_with_their_clips(tmp_path):
    from test_compare_clips import pending_job

    job_dir = pending_job(tmp_path)          # previous scores 90, 70, 50; new 95, 60
    data = read(job_dir)
    data["clipDrafts"] = {"clip_0.mp4": {"captions": True}, "clip_2.mp4": {"start": 1.0, "end": 40.0}}
    (job_dir / "job.json").write_text(json.dumps(data))
    keep = [{"set": "new", "clip": "clip_0.mp4"}, {"set": "previous", "clip": "clip_0.mp4"}]
    assert clipsets.apply_comparison(job_dir, keep) == 0
    data = read(job_dir)
    assert data["clips"] == ["clip_0.mp4", "clip_1.mp4"]                    # new 0 (95), then previous 0 (90)
    assert data["clipDrafts"] == {"clip_1.mp4": {"captions": True}}         # moved; clip_2's draft is gone
    assert clipsets.carry_drafts({"clipDrafts": {"clip_0.mp4": {}}}, {}) == {"clipDrafts": None}
    assert clipsets.carry_drafts({}, {"clip_0.mp4": "clip_0.mp4"}) == {}


def test_the_web_app_cuts_lines_like_the_ranking():
    """The frontend's tests/sentences.test.ts checks lib/sentences.ts against the same file, so
    a change to either side's line rules fails one of the two suites."""
    fixture = (pathlib.Path(__file__).resolve().parents[2] / "ai-podcast-clipper-frontend" / "tests"
               / "fixtures" / "build-lines.json")
    data = json.loads(fixture.read_text(encoding="utf-8"))
    assert moments.build_lines(data["words"]) == data["lines"]
