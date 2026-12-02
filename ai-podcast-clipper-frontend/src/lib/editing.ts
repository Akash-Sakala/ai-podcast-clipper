import fs from "node:fs";
import path from "node:path";
import { isActive, type Job } from "./job-types";
import { inputPath, jobDir } from "./paths";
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
