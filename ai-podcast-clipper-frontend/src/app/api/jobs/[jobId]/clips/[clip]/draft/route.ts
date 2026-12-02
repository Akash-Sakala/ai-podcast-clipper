import { NextResponse } from "next/server";
import { editBlocker, rangeProblem } from "~/lib/editing";
import { mutateJob } from "~/lib/job-store";
import type { ClipDraft, Job } from "~/lib/job-types";
import { isValidClipName, isValidJobId } from "~/lib/paths";

type Params = { params: Promise<{ jobId: string; clip: string }> };

/**
 * The light editor's draft of one clip (job.json clipDrafts[clip]): a change saved but not
 * rendered yet, kept when the app closes.
 *
 *   PUT    {start, end, snap?}  the clip's new range (unpadded: where its first sentence or
 *                               word starts and its last one ends); {captions: true} marks a
 *                               fixed caption word. Other fields of the draft stay.
 *   DELETE                      Reset: the range goes, a caption mark stays (the fixed word
 *                               still needs a render). ?all=1 removes the whole draft.
 *
 * Answers {draft} (null when there is none). Refused while the video runs or a re-rank's
 * new set waits (editBlocker).
 */
export async function PUT(request: Request, { params }: Params) {
  const { jobId, name, bad } = await target(params);
  if (bad) return bad;
  let body: {
    start?: unknown;
    end?: unknown;
    snap?: unknown;
    captions?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const ranged = body.start != null || body.end != null;
  if (ranged) {
    const problem = rangeProblem(body.start, body.end);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  } else if (body.captions !== true) {
    return NextResponse.json(
      { error: "A draft needs a start and an end, or captions" },
      { status: 400 },
    );
  }
  return change(jobId, name, (draft) => ({
    ...draft,
    ...(ranged
      ? {
          start: Number(body.start),
          end: Number(body.end),
          snap: body.snap === "word" ? "word" : "sentence",
        }
      : {}),
    ...(body.captions === true ? { captions: true } : {}),
  }));
}

export async function DELETE(request: Request, { params }: Params) {
  const { jobId, name, bad } = await target(params);
  if (bad) return bad;
  const all = new URL(request.url).searchParams.get("all") === "1";
  return change(jobId, name, (draft) =>
    !all && draft?.captions ? { captions: true } : null,
  );
}

async function target(params: Params["params"]) {
  const { jobId, clip } = await params;
  const name = `${clip.replace(/\.mp4$/, "")}.mp4`;
  const bad =
    !isValidJobId(jobId) || !isValidClipName(name)
      ? NextResponse.json({ error: "Invalid clip" }, { status: 400 })
      : null;
  return { jobId, name, bad };
}

/** One read-modify-write of the clip's draft; `next` returns it, or null to remove it. */
async function change(
  jobId: string,
  name: string,
  next: (draft: ClipDraft | undefined) => ClipDraft | null,
) {
  const outcome: { refused: string | null; draft: ClipDraft | null } = {
    refused: null,
    draft: null,
  };
  const job = await mutateJob(jobId, (job: Job) => {
    outcome.refused = editBlocker(job, name);
    if (outcome.refused) return null;
    const drafts = { ...(job.clipDrafts ?? {}) };
    const updated = next(drafts[name]);
    if (updated) {
      outcome.draft = { ...updated, at: new Date().toISOString() };
      drafts[name] = outcome.draft;
    } else {
      delete drafts[name];
    }
    return { clipDrafts: Object.keys(drafts).length ? drafts : null };
  });
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  if (outcome.refused)
    return NextResponse.json({ error: outcome.refused }, { status: 409 });
  return NextResponse.json({ draft: outcome.draft });
}
