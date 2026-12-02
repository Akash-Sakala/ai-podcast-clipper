import path from "node:path";
import { NextResponse } from "next/server";
import { editBlocker, rangeProblem } from "~/lib/editing";
import { mutateJob, writeFileAtomic } from "~/lib/job-store";
import { clipNumber, draftClips, type Job } from "~/lib/job-types";
import { isValidClipName, isValidJobId, jobDir } from "~/lib/paths";
import { startRunner } from "~/lib/runner";

/** Where the edits go for runner.py (--edit-clips @file, which deletes it). */
const SPEC_FILE = "edit-spec.json";

type Spec = {
  clip: string;
  start?: number;
  end?: number;
  snap?: "sentence" | "word";
  captions?: boolean;
  undo?: boolean;
};

/**
 * The light editor renders its drafts (runner.py --edit-clips): every clip in one run, in
 * parallel on Modal, each replacing its old clip once saved.
 *
 *   POST   {clips?: ["clip_2.mp4", ...]}  those clips' drafts (default: every clip with one)
 *   POST   {clip, undo: true}            that clip back to the range the run picked
 *   DELETE                               Discard all: every draft goes, nothing renders
 *
 * The video runs while its clips render; the old clips stay until the new ones are saved.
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
    clips?: unknown;
    clip?: unknown;
    undo?: unknown;
  } | null;

  const outcome: { error: string | null; status: number; specs: Spec[] } = {
    error: null,
    status: 200,
    specs: [],
  };
  const refuse = (error: string, status: number) => {
    outcome.error = error;
    outcome.status = status;
    return null;
  };
  const job = await mutateJob(jobId, (job: Job) => {
    const blocker = editBlocker(job);
    if (blocker) return refuse(blocker, 409);
    let specs: Spec[];
    if (body?.undo === true) {
      const clip = typeof body.clip === "string" ? body.clip : "";
      if (!isValidClipName(clip) || !job.clips.includes(clip))
        return refuse("That clip is not one of this video's clips.", 400);
      if (!job.clipDetails?.find((d) => d.name === clip)?.original)
        return refuse("This clip has not been edited.", 409);
      specs = [{ clip, undo: true }];
    } else {
      const asked = Array.isArray(body?.clips)
        ? (body.clips as unknown[]).map(String)
        : draftClips(job);
      if (!asked.length) return refuse("No clip has changes to render.", 409);
      specs = [];
      for (const clip of new Set(asked)) {
        const draft = job.clipDrafts?.[clip];
        if (!isValidClipName(clip) || !job.clips.includes(clip))
          return refuse("That clip is not one of this video's clips.", 400);
        if (!draft)
          return refuse(
            `Clip ${clipNumber(clip)} has no changes to render.`,
            409,
          );
        const ranged = draft.start != null && draft.end != null;
        if (ranged) {
          const problem = rangeProblem(draft.start, draft.end);
          if (problem)
            return refuse(`Clip ${clipNumber(clip)}: ${problem}.`, 409);
        } else if (!draft.captions) {
          return refuse(
            `Clip ${clipNumber(clip)} has no changes to render.`,
            409,
          );
        }
        specs.push({
          clip,
          ...(ranged
            ? {
                start: draft.start,
                end: draft.end,
                snap: draft.snap ?? "sentence",
              }
            : {}),
          ...(draft.captions ? { captions: true } : {}),
        });
      }
    }
    outcome.specs = specs;
    const undo = specs.length === 1 && !!specs[0]!.undo;
    return {
      status: "queued",
      message: "Waiting to start",
      error: null,
      progress: null,
      mode: "edit",
      queuedAt: new Date().toISOString(),
      videoTransfer: null,
      pid: undefined, // the runner records its own
      clipEdit: {
        clips: specs.map((s) => s.clip),
        status: "queued",
        undo,
        results: Object.fromEntries(specs.map((s) => [s.clip, "running"])),
        errors: {},
      },
    };
  });
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  if (outcome.error) {
    return NextResponse.json(
      { error: outcome.error },
      { status: outcome.status },
    );
  }

  const file = path.join(jobDir(jobId), SPEC_FILE);
  try {
    await writeFileAtomic(file, JSON.stringify(outcome.specs));
  } catch (error) {
    await mutateJob(jobId, () => ({
      status: "done",
      message: "Couldn't start rendering the edited clips",
      clipEdit: null,
    }));
    return NextResponse.json(
      { error: `Couldn't save the edits: ${(error as Error).message}` },
      { status: 500 },
    );
  }
  await startRunner(jobId, ["--edit-clips", `@${file}`]);
  return NextResponse.json(
    { ok: true, clips: outcome.specs.map((s) => s.clip) },
    { status: 202 },
  );
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }
  const outcome: { error: string | null } = { error: null };
  const job = await mutateJob(jobId, (job: Job) => {
    outcome.error = editBlocker(job);
    return outcome.error ? null : { clipDrafts: null };
  });
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  if (outcome.error)
    return NextResponse.json({ error: outcome.error }, { status: 409 });
  return NextResponse.json({ ok: true });
}
