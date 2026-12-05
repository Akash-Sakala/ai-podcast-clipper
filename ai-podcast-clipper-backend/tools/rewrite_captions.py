"""
Write the captions of finished videos' clips again with the current prompt
(prompts/post_text.md), on this laptop: one Gemini call per video, no GPU, no redeploy.

Only the caption changes. The title (the clip's one title: its card, file name and ZIP),
the hashtags, the credit line and the posted marks stay. Clips already marked posted and
captions changed by hand are left alone unless asked for.

    $env:GEMINI_API_KEY = "<your key>"        # or GEMINI_API_KEY=... in .env
    python tools/rewrite_captions.py --all --dry-run       # old and new captions, nothing saved
    python tools/rewrite_captions.py --all                 # every finished video
    python tools/rewrite_captions.py "<data dir>\\jobs\\<job id>" [...]
    python tools/rewrite_captions.py --all --include-posted --include-edited

Each video prints its Gemini tokens and estimated cost (about a cent for five clips).
Skipped: running videos, a re-rank waiting for a choice, videos without moments.json or a
transcript.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys

# Run as tools/rewrite_captions.py: the app's modules are in the backend folder above.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

# isort: split
import settings  # noqa: F401  (loads .env before moments reads its settings)

# isort: split
import fx
import gemini_costs
import moments
from editor import RUNNING, clip_number, write_moments
from jobstore import DEFAULT_DATA_DIR, Job
from pipeline import gemini_context


def usd_inr(data_dir: pathlib.Path) -> float | None:
    """The saved USD->INR rate (data/stats/fx.json), without a network call."""
    try:
        return (fx.usd_inr(data_dir, sources=(), log=lambda *_: None) or {}).get("rate")
    except Exception:  # noqa: BLE001
        return None


def why_not(job: Job) -> str | None:
    """Why this video's captions can't be rewritten now, or None."""
    if job.data.get("status") in RUNNING:
        return "it is running"
    if job.data.get("status") != "done":
        return f"it is {job.data.get('status')}"
    if job.data.get("comparison"):
        return "a re-rank's new clips are waiting for a choice"
    for name in ("moments.json", "transcript.json"):
        if not (job.dir / name).is_file():
            return f"it has no {name}"
    return None


def pick_clips(job: Job, saved: list, include_posted: bool, include_edited: bool) -> tuple[list, list]:
    """[(clip name, moment index)] to rewrite, and [(clip name, why it is skipped)]."""
    details = {d.get("name"): d for d in job.data.get("clipDetails") or [] if isinstance(d, dict)}
    chosen, skipped = [], []
    for clip in job.data.get("clips") or []:
        index = clip_number(clip) - 1
        if not 0 <= index < len(saved) or not isinstance(saved[index], dict):
            skipped.append((clip, "no moment for it"))
            continue
        post = (details.get(clip) or {}).get("post") or {}
        if not include_posted and any((post.get("posted") or {}).values()):
            skipped.append((clip, "already posted"))
        elif not include_edited and post.get("edited"):
            skipped.append((clip, "text changed by hand"))
        else:
            chosen.append((clip, index))
    return chosen, skipped


def with_caption(post: dict | None, caption: str) -> dict:
    """The clip's post with only its caption replaced."""
    return {**(post or {}), "caption": caption}


def rewrite(job_dir: pathlib.Path, client, model: str, dry_run: bool, include_posted: bool,
            include_edited: bool, generate=None, rate: float | None = None) -> int:
    """Rewrites one video's captions. Returns how many were saved (or would be, dry)."""
    job = Job(job_dir)
    print(f"\n{job.data.get('title') or job.id} ({job.id})")
    reason = why_not(job)
    if reason:
        print(f"  skipped: {reason}")
        return 0
    saved = json.loads((job.dir / "moments.json").read_text(encoding="utf-8"))
    chosen, skipped = pick_clips(job, saved, include_posted, include_edited)
    for clip, why in skipped:
        print(f"  {clip}: skipped, {why}")
    if not chosen:
        return 0
    words = json.loads((job.dir / "transcript.json").read_text(encoding="utf-8"))
    drafts = [{k: v for k, v in saved[i].items() if k not in ("post", "original")} for _, i in chosen]
    context = {k: v for k, v in gemini_context(job).items() if k in ("title", "channel")}
    report: dict = {}
    extra = {"generate": generate} if generate else {}
    moments.write_post_text(drafts, words if isinstance(words, list) else [], client, model, context,
                            report=report, log=lambda *_: None, **extra)
    new = {clip: (d.get("post") or {}).get("caption") for (clip, _), d in zip(chosen, drafts)}
    for clip, caption in new.items():
        if caption:
            old = next((d.get("post") or {} for d in job.data.get("clipDetails") or []
                        if isinstance(d, dict) and d.get("name") == clip), {}).get("caption")
            print(f"  {clip}\n    was: {old}\n    now: {caption}")
        else:
            print(f"  {clip}: Gemini wrote no caption, kept as it was")
    print("  " + gemini_costs.describe(gemini_costs.estimate(report.get("usage")), rate))
    written = {clip: caption for clip, caption in new.items() if caption}
    if dry_run or not written:
        return len(written)
    fresh = Job(job_dir)              # the page may have saved other text meanwhile
    details = [{**d, "post": with_caption(d.get("post"), written[d["name"]])}
               if isinstance(d, dict) and d.get("name") in written else d
               for d in fresh.data.get("clipDetails") or []]
    for clip, index in chosen:
        if clip in written:
            saved[index] = {**saved[index], "post": with_caption(saved[index].get("post"), written[clip])}
    write_moments(fresh, saved)
    fresh.update(clipDetails=details)
    print(f"  saved {len(written)} caption(s)")
    return len(written)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("jobs", nargs="*", type=pathlib.Path, help="job folders (data\\jobs\\<id>)")
    parser.add_argument("--all", action="store_true", help="every video in the data folder")
    parser.add_argument("--dry-run", action="store_true", help="show the new captions, save nothing")
    parser.add_argument("--include-posted", action="store_true", help="also clips marked posted")
    parser.add_argument("--include-edited", action="store_true", help="also captions changed by hand")
    args = parser.parse_args(argv)
    data_dir = pathlib.Path(os.environ.get("DATA_DIR") or DEFAULT_DATA_DIR)
    jobs = sorted(p for p in (data_dir / "jobs").iterdir() if (p / "job.json").is_file()) if args.all else args.jobs
    if not jobs:
        parser.error("name job folders or use --all")
    if not os.environ.get("GEMINI_API_KEY"):
        print("Set GEMINI_API_KEY (environment or .env) first.")
        return 2
    client = moments.make_client(os.environ["GEMINI_API_KEY"])
    rate = usd_inr(data_dir)
    total = sum(rewrite(job, client, moments.GEMINI_MODELS[0], args.dry_run, args.include_posted,
                        args.include_edited, rate=rate) for job in jobs)
    print(f"\n{total} caption(s) {'would be ' if args.dry_run else ''}rewritten")
    return 0


if __name__ == "__main__":
    sys.exit(main())
