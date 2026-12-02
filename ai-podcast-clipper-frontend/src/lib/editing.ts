import fs from "node:fs";
import path from "node:path";
import {
  isActive,
  type ClipDraft,
  type ClipRange,
  type Job,
} from "./job-types";
import { inputPath, jobDir } from "./paths";
import { CLIP_LIMITS } from "./sentences";
import { isCancelling } from "./stale-jobs";
import { keptVideoPath } from "./video-store";

/**
 * The light editor's rules on the server (the runner checks them again, editor.py).
 * Server only.
 */

/** The video on this laptop: the job folder's input.mp4, else the kept one; null if neither. */
export function sourceVideo(job: Pick<Job, "id">): string | null {
  const own = inputPath(job.id);
  try {
    if (fs.statSync(own).size > 0) return own;
  } catch {
    // not in the job folder
  }
  return keptVideoPath(job.id);
}

/**
 * Why a clip of this job can't be edited now, in words for the page, or null when it can.
 * `clip`: the clip to edit, when one is named.
 */
export function editBlocker(job: Job, clip?: string): string | null {
  if (isActive(job) || isCancelling(job.id))
    return "This video is running. Edit its clips once it is done.";
  if (job.comparison)
    return "A re-rank's new clips are waiting. Keep a set first.";
  if (clip !== undefined && !job.clips.includes(clip))
    return "That clip is not one of this video's clips.";
  const dir = jobDir(job.id);
  if (
    !fs.existsSync(path.join(dir, "transcript.json")) ||
    !fs.existsSync(path.join(dir, "moments.json"))
  )
    return "This video's transcript or moments are missing. Re-rank it to edit clips.";
  if (job.source === "upload" && sourceVideo(job) === null)
    return "The video is no longer on this laptop. Re-rank adds the MP4 again; then its clips can be edited.";
  return null;
}

/**
 * Caption words fixed in transcript.json (job.json transcriptEdits): per word index, the
 * word the transcript had first (a word that reads it again is no longer "fixed").
 */
export function wordFixes(job: Pick<Job, "transcriptEdits">) {
  const first = new Map<number, string>();
  for (const edit of job.transcriptEdits ?? [])
    if (!first.has(edit.index)) first.set(edit.index, edit.from);
  return first;
}

/** Why a range can't be a clip's, in the page's words, or null when it can. */
export function rangeProblem(start: unknown, end: unknown): string | null {
  const s = Number(start);
  const e = Number(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s)
    return "A clip needs a start and an end in seconds";
  const length = e - s;
  if (
    length < CLIP_LIMITS.min - 0.5 ||
    length > CLIP_LIMITS.max + CLIP_LIMITS.grace + 0.5
  )
    return "A clip runs 30 seconds to 2 minutes";
  return null;
}

/**
 * The clip's range as it will render: its draft's range when it has one, else its range
 * now (padded, as saved). Null when the clip has no saved range.
 */
export function plannedRange(job: Job, clip: string): ClipRange | null {
  const draft: ClipDraft | undefined = job.clipDrafts?.[clip];
  if (draft?.start != null && draft.end != null)
    return { start: draft.start, end: draft.end };
  const detail = job.clipDetails?.find((d) => d.name === clip);
  if (detail?.start == null || detail.end == null) return null;
  return { start: detail.start, end: detail.end };
}
