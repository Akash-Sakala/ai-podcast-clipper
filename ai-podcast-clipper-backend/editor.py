"""The light editor: one clip of a finished video at a time (laptop only, never bundled).

  edit      move a clip's start and end by whole sentences, then render only that clip again
            (runner.py --edit-clip clip_N.mp4 --start S --end E). Undo (--undo-edit) renders
            the range the run first picked. Only that clip's footage is cut and sent (phases.
            render_again_on_modal with one moment): nothing is transcribed and Gemini is not
            asked. The new clip replaces the old one once it is saved; until then, and when
            anything fails, the old clip stays.
  rewrite   ask Gemini (Modal write_post, one call) for a new title, caption and hashtags for a
            clip's current range (runner.py --rewrite-post clip_N.mp4). The credit line and
            the posted marks stay.

After an edit the clip keeps its rank, score, title and post text. moments.json and job.json
clipDetails get the new start and end, plus "original": the range the run picked, kept until
an Undo or an edit back to it. job.json "clipEdit" says how the last edit went
({clip, undo, start, end, status: running | done | failed, error, at}) and "postRewrite" how
the last Rewrite went ({clip, status: done | failed, error, at}).
"""

from __future__ import annotations

import json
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
from clipsets import EDIT_DIR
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
RUNNING = ("queued", "downloading", "uploading", "processing", "transcribing", "selecting", "rendering",
           "saving")


class EditError(ValueError):
    """An edit or rewrite that can't be made; nothing was changed."""


def clip_number(clip: str) -> int:
    """clip_2.mp4 -> 3 (its place on the page); 0 for a name that is not a clip's."""
    match = CLIP_NAME.fullmatch(str(clip))
    return int(match.group(1)) + 1 if match else 0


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


def plan_edit(job: Job, clip: str, start: float | None = None, end: float | None = None,
              undo: bool = False) -> tuple[int, list, dict]:
    """(index, the saved moments, the edited moment) for an edit of `clip`, or EditError.

    start and end are where the first and last chosen sentences start and end (the app's
    sentence list); they are matched to the transcript's lines (moments.build_lines) and
    padded like every cut (moments._pad). The clip must stay within limits(). Undo goes back
    to the moment's "original" range exactly."""
    index, moments = _clip_moment(job, clip)
    moment = moments[index]
    original = moment.get("original") if isinstance(moment.get("original"), dict) else None
    if undo:
        if original is None:
            raise EditError(f"Clip {index + 1} has not been edited")
        edited = {k: v for k, v in moment.items() if k != "original"}
        edited.update(start=float(original["start"]), end=float(original["end"]))
        return index, moments, edited
    if start is None or end is None:
        raise EditError("An edit needs a start and an end")
    lines = moment_selection.build_lines(_load_words(job))
    if not lines:
        raise EditError("The transcript is empty")
    first = min(range(len(lines)), key=lambda i: abs(lines[i]["start"] - float(start)))
    last = min(range(len(lines)), key=lambda i: abs(lines[i]["end"] - float(end)))
    if last < first:
        raise EditError("The clip must end after it starts")
    length = lines[last]["end"] - lines[first]["start"]
    shortest, longest = limits()
    if length < shortest - 0.5 or length > longest + 0.5:
        raise EditError(f"A clip runs {shortest:.0f} s to {longest:.0f} s; this one would run {length:.0f} s")
    new_start, new_end = moment_selection._pad(lines, first, last)
    if _same(new_start, moment["start"]) and _same(new_end, moment["end"]):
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
    open in the app for a moment: replace_file retries. If it still fails, the old clip stays."""
    target = job.dir / "clips" / clip
    replace_file(new_clip, target)
    poster = new_clip.with_suffix(".jpg")
    if poster.exists():
        replace_file(poster, target.with_suffix(".jpg"))
    else:
        save_clip_poster(target)


def run_edit_clip(job_dir: pathlib.Path, clip: str, start: float | None = None, end: float | None = None,
                  undo: bool = False, keep_remote: bool = False, keep_video: bool = False) -> int:
    """Render one clip again over a new range (or its original one, with undo). 0 when the new
    clip is in place, 1 when it could not be made (the old clip stays), 2 when the edit was
    refused before anything ran."""
    import modal

    job = Job(job_dir)
    number = clip_number(clip)
    edit = {"clip": clip, "undo": bool(undo)}
    try:
        index, moments, edited = plan_edit(job, clip, start, end, undo)
    except EditError as exc:
        log(f"Edit refused: {exc}")
        job.update(status="done" if job.data.get("clips") else "failed", progress=None,
                   message=f"Couldn't edit clip {number}: {exc}",
                   clipEdit={**edit, "status": "failed", "error": str(exc), "at": now_iso()})
        return 2
    edit.update(start=edited["start"], end=edited["end"])
    what = f"clip {number} back to its original range" if undo else f"clip {number} with its new range"
    log(f"Rendering {what}: {edited['start']:.2f}-{edited['end']:.2f} s")
    job.update(pid=os.getpid(), error=None, failedStage=None, cancelledAt=None, status="queued", progress=None,
               videoTransfer=None, liveClips=None, liveClipsSet=None, plannedClips=None, mode="edit",
               clipEdit={**edit, "status": "running", "at": now_iso()}, message=f"Rendering {what}")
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
        result = phases.render_again_on_modal(job, volume, [edited], timings, saver)
        names = [name for name in result.get("clips") or [] if CLIP_NAME.fullmatch(str(name))]
        if not names:
            saver.close()
            errors = result.get("errors") or []
            raise RuntimeError(errors[0] if errors else "The clip did not render")
        failed_stage = "saving"
        job.update(status="saving", message="Saving the clip")
        set_progress(job, "saving")
        saving = time.time()
        saver.finish(names[:1])
        put_clip_in_place(job, edit_dir / names[0], clip)
        moments[index] = edited
        write_moments(job, moments)
        timings["save"] = round(time.time() - saving, 1)
        timings["total"] = round(time.time() - started, 1)
        cost = job_cost(result, job.dir.parent.parent)
        extra = run_diagnostics(result)
        runs = record_run(job, mode="edit", status="done", started=started, timings=timings, cost=cost,
                          clips=[clip], extra=extra)
        job.update(status="done", message=f"Clip {number} rendered again" if not undo
                   else f"Clip {number} is back to its original range",
                   clipDetails=edited_details(job.data.get("clipDetails") or [], clip, edited), timings=timings,
                   cost=cost, runs=runs, progress=None, pendingSave=None,
                   clipEdit={**edit, "status": "done", "at": now_iso()}, **extra)
        log(f"Clip {number} rendered again in {timings['total']:.0f}s")
        settle_video(job, keep_video)
        refresh_modal_bill(job.dir.parent.parent)
        return 0
    except Exception as exc:  # noqa: BLE001 - any failure: the old clip stays, say why
        traceback.print_exc()
        cancel_remote_call(job)
        timings["total"] = round(time.time() - started, 1)
        stage = (job.data.get("progress") or {}).get("stage") or failed_stage
        runs = record_run(job, mode="edit", status="failed", started=started, timings=timings, failed_stage=stage)
        job.update(status="done", message=f"Couldn't render clip {number} again; the clip is unchanged",
                   progress=None, runs=runs, timings=timings, pendingSave=None,
                   clipEdit={**edit, "status": "failed", "stage": stage, "error": f"{type(exc).__name__}: {exc}",
                             "at": now_iso()})
        return 1
    except BaseException:   # a stop signal or Ctrl+C
        stopped(job, failed_stage, keep_clips=True)
        job.update(clipEdit={**edit, "status": "failed", "error": "Stopped", "at": now_iso()})
        raise
    finally:
        finish_cleanup(job, volume, keep_remote)
        shutil.rmtree(edit_dir, ignore_errors=True)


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


__all__ = ["run_edit_clip", "run_rewrite_post", "plan_edit", "EditError", "limits", "EDIT_DIR"]
