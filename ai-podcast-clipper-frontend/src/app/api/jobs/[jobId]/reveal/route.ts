import { NextResponse } from "next/server";
import { readJob } from "~/lib/job-store";
import { isValidJobId } from "~/lib/paths";
import { markRevealed } from "~/lib/reveal";

/**
 * The page has shown a clip set (played its reveal, or watched its clips arrive, or kept
 * a re-rank's choice): { version } is the set's clipsVersion. Its reveal never plays again.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }
  const body = (await request.json().catch(() => ({}))) as {
    version?: unknown;
  };
  const version = body.version;
  if (typeof version !== "string" || !/^[0-9a-z]{1,16}$/.test(version)) {
    return NextResponse.json({ error: "Invalid version" }, { status: 400 });
  }
  if (!(await readJob(jobId))) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  await markRevealed(jobId, version);
  return NextResponse.json({ ok: true });
}
