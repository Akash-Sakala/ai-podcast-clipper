"""The light editor: clips of a finished video moved, fixed and rendered again (laptop only,
never bundled).

  edit      render clips again (runner.py --edit-clips @edit-spec.json, which the app writes;
            --edit-clip clip_N.mp4 --start S --end E for one clip). Each spec is
            {clip, start?, end?, snap?, captions?, undo?}: start and end are where the chosen
            first and last sentence (snap "sentence") or word (snap "word") start and end;
            captions alone renders the same range again with the transcript's fixed words;
            undo renders the range the run first picked. Every spec is planned first (a
            refused one is reported and skipped); the rest go to Modal in one render_clips
            call (phases.render_again_on_modal), one GPU per clip, in parallel. Nothing is
            transcribed and Gemini is not asked. Each new clip replaces the old one once it is
            saved; a clip that fails keeps its old file and its draft.
  rewrite   ask Gemini (Modal write_post, one call) for a new title, caption and hashtags for a
            clip's current range (runner.py --rewrite-post clip_N.mp4). The credit line and
            the posted marks stay.

After an edit the clip keeps its rank, score, title and post text. moments.json and job.json
clipDetails get the new start and end, plus "original": the range the run picked, kept until
an Undo or an edit back to it. job.json:
  clipDrafts   {clip: {start?, end?, snap?, captions?, at}}: edits saved by the app and not
               rendered yet; a clip's draft goes once it renders (it stays when it fails).
  clipEdit     the last edit run: {clips, status: queued | running | done | partial | failed,
               results: {clip: running | done | failed}, errors: {clip: why}, undo, at}.
               A refused spec is in errors only. v1 runs wrote {clip, status, error}.
  postRewrite  how the last Rewrite went ({clip, status: done | failed, error, at}).
Each rendered edit adds a line to <data>/stats/edits.jsonl (EDIT_LOG), for tuning the
automatic cuts later.
"""

from __future__ import annotations

import json
import math
import os
import pathlib
import re
import shutil
import time
import traceback

import moments as moment_selection
import phases
from billing import job_cost, refresh_modal_bill
from clipper_names import JOBS_VOLUME, POST_FUNCTION
from clipsets import EDIT_DIR, read_selection
from cloud import cancel_remote_call, lookup_functions
from jobstore import Job, log, now_iso, replace_file, set_progress
from media import save_clip_poster
from pipeline import (
    finish_cleanup,
    gemini_context,
    run_diagnostics,
    saved_moments,
    settle_video,
    start_run,
    stopped,
)
from run_history import record_run
from transfer import ClipSaver

CLIP_NAME = re.compile(r"clip_(\d+)\.mp4")
SAME_S = 0.05                         # bounds this close count as the same
WORDS_AROUND_S = 2.0                  # transcript words sent to Rewrite beyond the clip's ends
WORD_LEAD_S = 0.12                    # word snap: silence kept before the first word ...
WORD_TAIL_S = 0.25                    # ... and after the last one (each at most half the gap)
SNAPS = ("sentence", "word")
EDIT_LOG = pathlib.Path("stats") / "edits.jsonl"
RUNNING = ("queued", "downloading", "uploading", "processing", "transcribing", "selecting", "rendering",
           "saving")


class EditError(ValueError):
    """An edit or rewrite that can't be made; nothing was changed."""


def clip_number(clip: str) -> int:
    """clip_2.mp4 -> 3 (its place on the page); 0 for a name that is not a clip's."""
    match = CLIP_NAME.fullmatch(str(clip))
    return int(match.group(1)) + 1 if match else 0


def clip_list(numbers: list[int]) -> str:
    """[4] -> "clip 4", [4, 5] -> "clips 4 and 5", [2, 4, 5] -> "clips 2, 4 and 5"."""
    if len(numbers) == 1:
        return f"clip {numbers[0]}"
    return "clips " + ", ".join(str(n) for n in numbers[:-1]) + f" and {numbers[-1]}"


def limits() -> tuple[float, float]:
    """Shortest and longest clip in seconds (the ranking's own rule: CLIP_MIN_SECONDS to
    CLIP_MAX_SECONDS, plus CLIP_GRACE_SECONDS to finish a sentence)."""
    return moment_selection.MIN_CLIP_S, moment_selection.MAX_CLIP_S + moment_selection.CLIP_GRACE_S


def _same(a: float, b: float) -> bool:
    return abs(float(a) - float(b)) < SAME_S


def _load_words(job: Job) -> list:
    try:
        words = json.loads((job.dir / "transcript.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise EditError(f"The transcript can't be read ({type(exc).__name__}): make the clips again") from exc
    return words if isinstance(words, list) else []


def _clip_moment(job: Job, clip: str) -> tuple[int, list]:
    """The clip's index and the job's saved moments, or EditError."""
    if job.data.get("comparison"):
        raise EditError("A re-rank's new clips are waiting: keep a set first")
    if not CLIP_NAME.fullmatch(str(clip)) or clip not in (job.data.get("clips") or []):
        raise EditError(f"{clip} is not one of this video's clips")
    try:
        moments = saved_moments(job)
    except FileNotFoundError as exc:
        raise EditError(str(exc)) from None
    index = clip_number(clip) - 1
    if index >= len(moments) or not isinstance(moments[index], dict):
        raise EditError(f"moments.json has no moment for {clip}: re-rank this video")
    return index, moments


def _check_length(length: float) -> None:
    shortest, longest = limits()
    if length < shortest - 0.5 or length > longest + 0.5:
        raise EditError(f"A clip runs {shortest:.0f} s to {longest:.0f} s; this one would run {length:.0f} s")


def _timed_words(words: list) -> list[dict]:
    """The transcript's words that have text and both times, in order: {start, end}."""
    timed = []
    for word in words:
        if not isinstance(word, dict) or not str(word.get("word") or "").strip():
            continue
        try:
            timed.append({"start": float(word["start"]), "end": float(word["end"])})
        except (KeyError, TypeError, ValueError):
            continue
    return timed


def sentence_range(words: list, start: float, end: float) -> tuple[float, float]:
    """Sentence snap: the transcript's lines (moments.build_lines) whose start is nearest
    `start` and whose end is nearest `end`, padded like every cut (moments._pad)."""
    lines = moment_selection.build_lines(words)
    if not lines:
        raise EditError("The transcript is empty")
    first = min(range(len(lines)), key=lambda i: abs(lines[i]["start"] - start))
    last = min(range(len(lines)), key=lambda i: abs(lines[i]["end"] - end))
    if last < first:
        raise EditError("The clip must end after it starts")
    _check_length(lines[last]["end"] - lines[first]["start"])
    return moment_selection._pad(lines, first, last)


def word_range(words: list, start: float, end: float) -> tuple[float, float]:
    """Word snap: from the word whose start is nearest `start` to the word whose end is
    nearest `end`, with WORD_LEAD_S before and WORD_TAIL_S after, each at most half the gap
    to the neighbouring word (the same idea as moments._pad), so no other word is cut into."""
    timed = _timed_words(words)
    if not timed:
        raise EditError("The transcript is empty")
    first = min(range(len(timed)), key=lambda i: abs(timed[i]["start"] - start))
    last = min(range(len(timed)), key=lambda i: abs(timed[i]["end"] - end))
    if last < first:
        raise EditError("The clip must end after it starts")
    s, e = timed[first]["start"], timed[last]["end"]
    _check_length(e - s)
    lead = WORD_LEAD_S if first == 0 else min(WORD_LEAD_S, max(0.0, (s - timed[first - 1]["end"]) / 2))
    tail = WORD_TAIL_S if last == len(timed) - 1 else min(WORD_TAIL_S,
                                                           max(0.0, (timed[last + 1]["start"] - e) / 2))
    return round(max(0.0, s - lead), 3), round(e + tail, 3)


def plan_edit(job: Job, clip: str, start: float | None = None, end: float | None = None,
              undo: bool = False, snap: str = "sentence", captions: bool = False) -> tuple[int, list, dict]:
    """(index, the saved moments, the edited moment) for an edit of `clip`, or EditError.

    start and end are where the first and last chosen sentence (snap "sentence": matched to
    the transcript's lines) or word (snap "word") start and end; the result is padded so a
    clip never starts or ends on the first or last sound, and must stay within limits().
    captions: a caption word in the clip was fixed, so the clip renders even when its range
    stays (no start and end: the same range). Undo goes back to the moment's "original"
    range exactly."""
    index, moments = _clip_moment(job, clip)
    moment = moments[index]
    original = moment.get("original") if isinstance(moment.get("original"), dict) else None
    if undo:
        if original is None:
            raise EditError(f"Clip {index + 1} has not been edited")
        edited = {k: v for k, v in moment.items() if k != "original"}
        edited.update(start=float(original["start"]), end=float(original["end"]))
        return index, moments, edited
    if start is None and end is None and captions:
        return index, moments, dict(moment)             # the same range, with the fixed words
    if start is None or end is None:
        raise EditError("An edit needs a start and an end")
    if snap not in SNAPS:
        raise EditError(f"Unknown snap {snap!r}: sentence or word")
    snapped = word_range if snap == "word" else sentence_range
    new_start, new_end = snapped(_load_words(job), float(start), float(end))
    if _same(new_start, moment["start"]) and _same(new_end, moment["end"]):
        if captions:
            return index, moments, dict(moment)
        raise EditError("Nothing changed: that is the clip's current range")
    base = original or {"start": moment["start"], "end": moment["end"]}
    edited = {**moment, "start": new_start, "end": new_end}
    if _same(new_start, base["start"]) and _same(new_end, base["end"]):
        edited.pop("original", None)                    # back where the run put it
        edited.update(start=float(base["start"]), end=float(base["end"]))
    else:
        edited["original"] = {"start": float(base["start"]), "end": float(base["end"])}
    return index, moments, edited


def edited_details(details: list, clip: str, edited: dict) -> list:
    """job.json clipDetails with the clip's new range (and "original" while it differs)."""
    out = []
    for detail in details or []:
        if isinstance(detail, dict) and detail.get("name") == clip:
            detail = {**detail, "start": edited["start"], "end": edited["end"]}
            if edited.get("original"):
                detail["original"] = edited["original"]
            else:
                detail.pop("original", None)
        out.append(detail)
    return out


def write_moments(job: Job, moments: list) -> None:
    """moments.json written whole (a temp file, then replaced)."""
    target = job.dir / "moments.json"
    tmp = target.with_name(f"moments.json.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(moments, indent=2), encoding="utf-8")
    replace_file(tmp, target)


def put_clip_in_place(job: Job, new_clip: pathlib.Path, clip: str) -> None:
    """The edited clip (and its poster) in place of the old one. On Windows the old file may be
    open in the app for a moment: replace_file retries. If the clip still can't be replaced,
    OSError and the old clip stays; a poster that can't be replaced is only logged."""
    target = job.dir / "clips" / clip
    replace_file(new_clip, target)
    poster = new_clip.with_suffix(".jpg")
    try:
        if poster.exists():
            replace_file(poster, target.with_suffix(".jpg"))
        else:
            save_clip_poster(target)
    except OSError as exc:
        log(f"Could not replace the poster of {clip}: {exc}")


def read_edit_specs(value: str) -> list[dict]:
    """--edit-clips: a JSON list of specs (or one spec), or @<file> holding it (the app's
    edit-spec.json, deleted after reading). Each spec: {clip, start?, end?, snap?, captions?,
    undo?}. EditError when it can't be read."""
    try:
        raw = read_selection(value)
    except (OSError, ValueError) as exc:
        raise EditError(f"Could not read the edits ({type(exc).__name__}: {exc})") from None
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list) or not raw:
        raise EditError("There are no clips to edit")
    specs = []
    for item in raw:
        if not isinstance(item, dict) or not isinstance(item.get("clip"), str):
            raise EditError("Each edit needs a clip name")
        spec: dict = {"clip": item["clip"], "snap": item.get("snap") if item.get("snap") in SNAPS else "sentence",
                      "captions": bool(item.get("captions")), "undo": bool(item.get("undo"))}
        for key in ("start", "end"):
            if item.get(key) is None:
                continue
            try:
                spec[key] = float(item[key])
            except (TypeError, ValueError):
                raise EditError(f"The {key} of {item['clip']} is not a number") from None
            if not math.isfinite(spec[key]) or spec[key] < 0:
                raise EditError(f"The {key} of {item['clip']} is not a time in the video")
        specs.append(spec)
    return specs


def _plan_all(job: Job, specs: list[dict]) -> tuple[list[tuple[dict, int, dict]], list, dict[str, str]]:
    """Every spec planned: ([(spec, moment index, edited moment)], the saved moments, refusals
    {clip: why})."""
    plans: list[tuple[dict, int, dict]] = []
    moments: list = []
    refused: dict[str, str] = {}
    for spec in specs:
        clip = str(spec.get("clip"))
        try:
            if clip in refused or any(p[0]["clip"] == clip for p in plans):
                raise EditError(f"Clip {clip_number(clip)} is listed twice")
            index, moments, edited = plan_edit(job, clip, spec.get("start"), spec.get("end"),
                                               bool(spec.get("undo")), spec.get("snap") or "sentence",
                                               bool(spec.get("captions")))
        except EditError as exc:
            log(f"Edit of {clip} refused: {exc}")
            refused[clip] = str(exc)
            continue
        plans.append(({**spec, "clip": clip}, index, edited))
    return plans, moments, refused


def _what(plans: list[tuple[dict, int, dict]]) -> str:
    """What the run renders, for job.json "message" ("Rendering ...")."""
    if len(plans) > 1:
        return f"{len(plans)} edited clips"
    spec, index, _ = plans[0]
    if spec.get("undo"):
        return f"clip {index + 1} back to its original range"
    if spec.get("start") is None and spec.get("end") is None:
        return f"clip {index + 1} with its fixed captions"
    return f"clip {index + 1} with its new range"


def _finished_message(plans: list[tuple[dict, int, dict]], done: list[int], undo: bool) -> str:
    if len(done) == len(plans):
        if len(plans) > 1:
            return f"{len(plans)} clips rendered again"
        number = plans[0][1] + 1
        return f"Clip {number} is back to its original range" if undo else f"Clip {number} rendered again"
    unchanged = [plans[k][1] + 1 for k in range(len(plans)) if k not in done]
    return (f"{len(done)} of {len(plans)} clips rendered again; {clip_list(unchanged)} "
            f"{'is' if len(unchanged) == 1 else 'are'} unchanged")


def _failed_message(plans: list[tuple[dict, int, dict]]) -> str:
    if len(plans) == 1:
        return f"Couldn't render clip {plans[0][1] + 1} again; the clip is unchanged"
    return "Couldn't render the edited clips; they are unchanged"


def _sentences_in(lines: list[dict], start: float, end: float) -> int:
    """How many sentences (lines that start one, and the first line) lie inside a range."""
    span = moment_selection.line_span(lines, start, end)
    if span is None:
        return 0
    first, last = span
    return sum(1 for i in range(first, last + 1) if i == first or lines[i].get("starts_sentence"))


def log_edit(job: Job, clip: str, before: dict, after: dict, spec: dict, lines: list[dict]) -> None:
    """One line in <data>/stats/edits.jsonl for a rendered edit: where the clip was and where
    it is now, which edge moved and how many sentences that added (negative: removed). Never
    raises."""
    try:
        moved = (not _same(before["start"], after["start"]), not _same(before["end"], after["end"]))
        edge = {(True, True): "both", (True, False): "start", (False, True): "end"}.get(moved, "none")
        record = {"jobId": job.id, "clip": clip,
                  "from": {"start": float(before["start"]), "end": float(before["end"])},
                  "to": {"start": float(after["start"]), "end": float(after["end"])},
                  "edge": edge,
                  "sentencesAdded": (_sentences_in(lines, float(after["start"]), float(after["end"]))
                                     - _sentences_in(lines, float(before["start"]), float(before["end"]))),
                  "snap": spec.get("snap") or "sentence", "captions": bool(spec.get("captions")),
                  "undo": bool(spec.get("undo")), "at": now_iso()}
        path = job.dir.parent.parent / EDIT_LOG
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8", newline="\n") as edits:
            edits.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception as exc:  # noqa: BLE001 - the edit log is best effort
        log(f"Could not add the edit to the edit log: {exc}")


def run_edit_clips(job_dir: pathlib.Path, specs: list[dict], keep_remote: bool = False,
                   keep_video: bool = False) -> int:
    """Render the edited clips again, all in one Modal call (render_clips renders them as
    clip_0..clip_{n-1} in spec order; each is mapped back to its own name). 0 when every
    spec's clip is in place, 1 when one or more could not be made (they keep their old file
    and their draft), 2 when every spec was refused before anything ran."""
    import modal

    job = Job(job_dir)
    undo = len(specs) == 1 and bool(specs[0].get("undo"))
    plans, moments, errors = _plan_all(job, specs)
    clips = [spec["clip"] for spec, _, _ in plans]
    edit = {"clips": clips, "undo": undo}
    if not plans:
        reason = next(iter(errors.values()), "There are no clips to edit")
        number = clip_number(str(specs[0].get("clip"))) if len(specs) == 1 else 0
        job.update(status="done" if job.data.get("clips") else "failed", progress=None, mode="edit",
                   message=f"Couldn't edit clip {number}: {reason}" if number else f"Couldn't edit the clips: {reason}",
                   clipEdit={**edit, "status": "failed", "results": {}, "errors": errors, "at": now_iso()})
        return 2
    what = _what(plans)
    for spec, index, edited in plans:
        log(f"Rendering clip {index + 1} ({spec['clip']}): {edited['start']:.2f}-{edited['end']:.2f} s")
    results = {clip: "running" for clip in clips}
    job.update(pid=os.getpid(), error=None, failedStage=None, cancelledAt=None, status="queued", progress=None,
               videoTransfer=None, liveClips=None, liveClipsSet=None, plannedClips=None, mode="edit",
               clipEdit={**edit, "status": "running", "results": results, "errors": errors, "at": now_iso()},
               message=f"Rendering {what}")
    volume = modal.Volume.from_name(JOBS_VOLUME, create_if_missing=True)
    timings: dict = {"edit": True}
    started = time.time()
    failed_stage = "starting"
    edit_dir = job.dir / EDIT_DIR
    shutil.rmtree(edit_dir, ignore_errors=True)
    try:
        start_run(job, volume, keep_remote)
        failed_stage = "processing"
        saver = ClipSaver(job, volume, edit_dir)
        result = phases.render_again_on_modal(job, volume, [edited for _, _, edited in plans], timings, saver)
        for message in result.get("errors") or []:
            match = re.match(r"clip_(\d+)\b", str(message))
            if match and int(match.group(1)) < len(plans):
                errors[clips[int(match.group(1))]] = str(message)
        rendered = {str(name) for name in result.get("clips") or []}
        ready = [k for k in range(len(plans)) if f"clip_{k}.mp4" in rendered]
        if not ready:
            saver.close()
            reasons = result.get("errors") or []
            raise RuntimeError(reasons[0] if reasons else "The clips did not render")
        failed_stage = "saving"
        job.update(status="saving", message="Saving the clip" if len(plans) == 1 else "Saving the clips")
        set_progress(job, "saving", total=len(ready))
        saving = time.time()
        try:
            saver.finish([f"clip_{k}.mp4" for k in ready])
        except Exception as exc:  # noqa: BLE001 - the clips that did arrive still go in place
            log(f"Could not save every edited clip: {type(exc).__name__}: {exc}")
        done: list[int] = []
        for k in ready:
            clip = clips[k]
            new_clip = edit_dir / f"clip_{k}.mp4"
            if not new_clip.is_file():
                errors[clip] = "The new clip could not be downloaded from Modal"
                continue
            try:
                put_clip_in_place(job, new_clip, clip)
            except OSError as exc:
                errors[clip] = f"The old clip could not be replaced ({type(exc).__name__}: {exc})"
                continue
            done.append(k)
        if not done:
            raise RuntimeError(next(iter(errors.values()), "The clips could not be saved"))
        before = {k: dict(moments[plans[k][1]]) for k in done}
        details = job.data.get("clipDetails") or []
        for k in done:
            spec, index, edited = plans[k]
            moments[index] = edited
            details = edited_details(details, spec["clip"], edited)
            results[spec["clip"]] = "done"
        write_moments(job, moments)
        for clip in clips:
            if results[clip] != "done":
                results[clip] = "failed"
        try:
            lines = moment_selection.build_lines(_load_words(job))
        except EditError:
            lines = []
        for k in done:
            log_edit(job, clips[k], before[k], plans[k][2], plans[k][0], lines)
        timings["save"] = round(time.time() - saving, 1)
        timings["total"] = round(time.time() - started, 1)
        cost = job_cost(result, job.dir.parent.parent)
        extra = run_diagnostics(result)
        rendered_clips = [clips[k] for k in done]
        runs = record_run(job, mode="edit", status="done", started=started, timings=timings, cost=cost,
                          clips=rendered_clips, extra=extra)
        drafts = {clip: draft for clip, draft in (job.data.get("clipDrafts") or {}).items()
                  if clip not in rendered_clips}
        status = "done" if len(done) == len(plans) else "partial"
        message = _finished_message(plans, done, undo)
        job.update(status="done", message=message, clipDetails=details, timings=timings, cost=cost, runs=runs,
                   progress=None, pendingSave=None,
                   **({"clipDrafts": drafts or None} if "clipDrafts" in job.data else {}),
                   clipEdit={**edit, "status": status, "results": results, "errors": errors, "at": now_iso()},
                   **extra)
        log(f"{message} in {timings['total']:.0f}s")
        settle_video(job, keep_video)
        refresh_modal_bill(job.dir.parent.parent)
        return 0 if status == "done" and len(errors) == 0 else 1
    except Exception as exc:  # noqa: BLE001 - any failure: the old clips stay, say why
        traceback.print_exc()
        cancel_remote_call(job)
        timings["total"] = round(time.time() - started, 1)
        stage = (job.data.get("progress") or {}).get("stage") or failed_stage
        runs = record_run(job, mode="edit", status="failed", started=started, timings=timings, failed_stage=stage)
        for clip in clips:
            results[clip] = "failed"
            errors.setdefault(clip, f"{type(exc).__name__}: {exc}")
        job.update(status="done", message=_failed_message(plans), progress=None, runs=runs, timings=timings,
                   pendingSave=None,
                   clipEdit={**edit, "status": "failed", "stage": stage, "results": results, "errors": errors,
                             "at": now_iso()})
        return 1
    except BaseException:   # a stop signal or Ctrl+C
        stopped(job, failed_stage, keep_clips=True)
        for clip in clips:
            results[clip] = "failed"
            errors.setdefault(clip, "Stopped")
        job.update(clipEdit={**edit, "status": "failed", "results": results, "errors": errors, "at": now_iso()})
        raise
    finally:
        finish_cleanup(job, volume, keep_remote)
        shutil.rmtree(edit_dir, ignore_errors=True)


def run_edit_clip(job_dir: pathlib.Path, clip: str, start: float | None = None, end: float | None = None,
                  undo: bool = False, keep_remote: bool = False, keep_video: bool = False,
                  snap: str = "sentence", captions: bool = False) -> int:
    """One clip (runner.py --edit-clip): run_edit_clips with a single spec."""
    spec = {"clip": clip, "start": start, "end": end, "undo": undo, "snap": snap, "captions": captions}
    return run_edit_clips(job_dir, [spec], keep_remote, keep_video)


def clip_words(words: list, start: float, end: float, around: float = WORDS_AROUND_S) -> list:
    """The transcript words from `around` seconds before start to `around` after end."""
    out = []
    for word in words:
        try:
            at = float(word.get("start"))
        except (TypeError, ValueError, AttributeError):
            continue
        if start - around <= at <= end + around:
            out.append(word)
    return out


def rewritten_post(old: dict | None, new: dict) -> dict:
    """Gemini's new text, with the clip's credit line and posted marks kept."""
    post = {k: v for k, v in new.items() if k in ("title", "caption", "hashtags")}
    for kept in ("credit", "posted"):
        if (old or {}).get(kept):
            post[kept] = old[kept]
    return post


def run_rewrite_post(job_dir: pathlib.Path, clip: str) -> int:
    """Rewrite: new post text for one clip's current range (one Gemini call on Modal). 0 when it
    is saved, 1 when it could not be written (the text stays as it was)."""
    job = Job(job_dir)
    started = time.time()
    try:
        if job.data.get("status") in RUNNING:
            raise EditError("This video is running: rewrite the text once it is done")
        index, moments = _clip_moment(job, clip)
        moment = moments[index]
        words = clip_words(_load_words(job), float(moment["start"]), float(moment["end"]))
        context = {k: v for k, v in gemini_context(job).items() if k in ("title", "channel")}
        log(f"Rewriting the post text of clip {index + 1}")
        function = lookup_functions((POST_FUNCTION,))[POST_FUNCTION]
        result = function.remote([moment], words, context)
        post = (result.get("posts") or [None])[0]
        if not isinstance(post, dict) or not post.get("title"):
            errors = (result.get("ranking") or {}).get("errors") or []
            raise RuntimeError("Gemini wrote no text" + (f": {errors[-1]}" if errors else ""))
    except Exception as exc:  # noqa: BLE001 - the text stays as it was; say why
        log(f"Could not rewrite the post text: {type(exc).__name__}: {exc}")
        Job(job_dir).update(postRewrite={"clip": clip, "status": "failed", "error": str(exc), "at": now_iso()})
        return 1
    fresh = Job(job_dir)          # the page may have saved other text meanwhile
    details = []
    for detail in fresh.data.get("clipDetails") or []:
        if isinstance(detail, dict) and detail.get("name") == clip:
            detail = {**detail, "post": rewritten_post(detail.get("post"), post)}
        details.append(detail)
    moments[index] = {**moment, "post": rewritten_post(moment.get("post"), post)}
    try:
        write_moments(fresh, moments)
    except OSError as exc:
        log(f"Could not save the new text in moments.json: {exc}")
    cost = job_cost(result, fresh.dir.parent.parent)
    record_run(fresh, mode="post", status="done", started=started,
               timings={"total": round(time.time() - started, 1)}, cost=cost)   # the ledger only
    fresh.update(clipDetails=details, postRewrite={"clip": clip, "status": "done", "at": now_iso()})
    log(f"New post text for clip {index + 1}: {post.get('title')!r}")
    return 0


__all__ = ["run_edit_clips", "run_edit_clip", "run_rewrite_post", "read_edit_specs", "plan_edit",
           "EditError", "limits", "EDIT_DIR"]
