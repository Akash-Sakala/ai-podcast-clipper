import { timecode } from "./format";
import type { ClipDetail } from "./job-types";

/** Picked without Gemini: from the transcript's pacing, or around a replay hotspot. */
export function isFallback(detail?: ClipDetail) {
  return detail?.source === "fallback" || detail?.source === "replay";
}

/**
 * A clip's one title, the same on its card, in the viewer, in a download's name and in
 * the post: the post title (Gemini writes it for Shorts; editing it renames the clip), else
 * the title Gemini gave the moment. A clip picked without Gemini would otherwise carry a
 * raw transcript sentence, which never goes on a card; until it has a post title it gets a
 * neutral one from its place in the video.
 */
export function clipTitle(detail: ClipDetail | undefined, rank: number) {
  const post = detail?.post?.title?.trim();
  if (post) return post;
  if (isFallback(detail)) {
    return detail?.start != null && detail?.end != null
      ? `Clip ${rank}, ${timecode(detail.start)} to ${timecode(detail.end)}`
      : `Clip ${rank}`;
  }
  return detail?.title?.trim() ? detail.title.trim() : `Clip ${rank}`;
}
