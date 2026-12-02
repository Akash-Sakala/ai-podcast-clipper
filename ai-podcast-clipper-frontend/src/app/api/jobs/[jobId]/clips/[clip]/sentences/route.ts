import { NextResponse } from "next/server";
import { editBlocker, sourceVideo } from "~/lib/editing";
import { getJob } from "~/lib/jobs";
import { isValidClipName, isValidJobId } from "~/lib/paths";
import { CLIP_LIMITS, clipSentences, readTranscript } from "~/lib/sentences";

/**
 * The light editor's sentence list for one clip: the transcript's sentences around it,
 * the clip's own first and last, the range the run picked (once edited), the length rule,
 * whether the source video is on this laptop for a preview, and why the clip can't be
 * edited now (null when it can).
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
  const found = clipSentences(await readTranscript(jobId), {
    start: detail.start,
    end: detail.end,
  });
  if (!found) {
    return NextResponse.json(
      { error: "The transcript has no sentences for this clip" },
      { status: 404 },
    );
  }
  const preview = sourceVideo(job) !== null;
  return NextResponse.json(
    {
      ...found,
      original: detail.original ?? null,
      limits: CLIP_LIMITS,
      preview,
      // A YouTube video no longer kept downloads again when the clip renders.
      downloads: !preview && job.source === "youtube",
      blocker: editBlocker(job, name),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
