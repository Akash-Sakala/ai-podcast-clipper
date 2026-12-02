import { NextResponse } from "next/server";
import { editBlocker, sourceVideo, wordFixes } from "~/lib/editing";
import { getJob } from "~/lib/jobs";
import { isValidClipName, isValidJobId } from "~/lib/paths";
import { CLIP_LIMITS, clipSentences, readTranscript } from "~/lib/sentences";

/**
 * The light editor's data for one clip: the transcript's sentences and words around it
 * (a fixed caption word carries `was`, the word it replaced), the clip's own range
 * unpadded, the range the run picked (once edited), its unrendered draft, the length rule,
 * the video's length, whether the source video is on this laptop for the player, and why
 * the clip can't be edited now (null when it can).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ jobId: string; clip: string }> },
) {
  const { jobId, clip } = await params;
  const name = `${clip.replace(/\.mp4$/, "")}.mp4`;
  if (!isValidJobId(jobId) || !isValidClipName(name)) {
    return NextResponse.json({ error: "Invalid clip" }, { status: 400 });
  }
  const job = await getJob(jobId);
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  const detail = job.clipDetails?.find((d) => d.name === name);
  if (detail?.start == null || detail.end == null) {
    return NextResponse.json(
      { error: "This clip has no start and end saved" },
      { status: 404 },
    );
  }
  const transcript = await readTranscript(jobId);
  const found = clipSentences(transcript, {
    start: detail.start,
    end: detail.end,
  });
  if (!found) {
    return NextResponse.json(
      { error: "The transcript has no sentences for this clip" },
      { status: 404 },
    );
  }
  const fixes = wordFixes(job);
  const words = found.words.map((w) => {
    const was = fixes.get(w.i);
    return was !== undefined && was !== w.text ? { ...w, was } : w;
  });
  const lastWord = Array.isArray(transcript)
    ? Number((transcript.at(-1) as { end?: unknown } | undefined)?.end)
    : NaN;
  const preview = sourceVideo(job) !== null;
  return NextResponse.json(
    {
      ...found,
      words,
      original: detail.original ?? null,
      draft: job.clipDrafts?.[name] ?? null,
      limits: CLIP_LIMITS,
      duration:
        job.meta?.duration ??
        job.engine?.parakeet?.audioSeconds ??
        (Number.isFinite(lastWord) ? lastWord : found.window.end),
      preview,
      // A YouTube video no longer kept downloads again when the clip renders.
      downloads: !preview && job.source === "youtube",
      blocker: editBlocker(job, name),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
