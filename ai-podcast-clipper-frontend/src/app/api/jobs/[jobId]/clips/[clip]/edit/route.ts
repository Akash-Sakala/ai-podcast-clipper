import { NextResponse } from "next/server";
import { editBlocker } from "~/lib/editing";
import { updateJob } from "~/lib/job-store";
import { getJob } from "~/lib/jobs";
import { isValidClipName, isValidJobId } from "~/lib/paths";
import { startRunner } from "~/lib/runner";
import { CLIP_LIMITS } from "~/lib/sentences";

/**
 * The light editor: render one clip again over a new range (runner.py --edit-clip with
 * --start and --end: where its first sentence starts and its last one ends), or back over
 * the range the run picked ({"undo": true}). The video runs while the clip renders; the
 * old clip stays until the new one is saved.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string; clip: string }> },
) {
  const { jobId, clip } = await params;
  const name = `${clip.replace(/\.mp4$/, "")}.mp4`;
  if (!isValidJobId(jobId) || !isValidClipName(name)) {
    return NextResponse.json({ error: "Invalid clip" }, { status: 400 });
  }
  let body: { start?: unknown; end?: unknown; undo?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const job = await getJob(jobId);
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  const blocker = editBlocker(job, name);
  if (blocker) return NextResponse.json({ error: blocker }, { status: 409 });

  const undo = body.undo === true;
  const detail = job.clipDetails?.find((d) => d.name === name);
  let args: string[];
  if (undo) {
    if (!detail?.original) {
      return NextResponse.json(
        { error: "This clip has not been edited" },
        { status: 409 },
      );
    }
    args = ["--edit-clip", name, "--undo-edit"];
  } else {
    const start = Number(body.start);
    const end = Number(body.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      return NextResponse.json(
        { error: "An edit needs a start and an end in seconds" },
        { status: 400 },
      );
    }
    const length = end - start;
    if (
      length < CLIP_LIMITS.min - 0.5 ||
      length > CLIP_LIMITS.max + CLIP_LIMITS.grace + 0.5
    ) {
      return NextResponse.json(
        { error: "A clip runs 30 seconds to 2 minutes" },
        { status: 400 },
      );
    }
    args = [
      "--edit-clip",
      name,
      "--start",
      start.toFixed(3),
      "--end",
      end.toFixed(3),
    ];
  }

  await updateJob(jobId, {
    status: "queued",
    message: "Waiting to start",
    error: null,
    progress: null,
    mode: "edit",
    queuedAt: new Date().toISOString(),
    videoTransfer: null,
    pid: undefined,
    clipEdit: { clip: name, undo, status: "queued" },
  });
  await startRunner(jobId, args);
  return NextResponse.json({ ok: true }, { status: 202 });
}
