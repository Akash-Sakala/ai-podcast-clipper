import { NextResponse } from "next/server";
import { editBlocker } from "~/lib/editing";
import { readJob } from "~/lib/job-store";
import { getJob } from "~/lib/jobs";
import { isValidClipName, isValidJobId } from "~/lib/paths";
import { runForJob } from "~/lib/runner";

/** Jobs whose Rewrite is under way: one at a time per video. */
const rewriting = ((
  globalThis as { __clipperRewriting?: Set<string> }
).__clipperRewriting ??= new Set<string>());

/**
 * Rewrite: new post text (title, caption, hashtags) for a clip's current range, from one
 * Gemini call on Modal (runner.py --rewrite-post). Waits for it (about 10-20 s) and
 * answers with the new text; the credit line and the posted marks stay.
 */
export async function POST(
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
  const blocker = editBlocker(job, name);
  if (blocker) return NextResponse.json({ error: blocker }, { status: 409 });
  if (rewriting.has(jobId)) {
    return NextResponse.json(
      { error: "Gemini is already writing text for this video" },
      { status: 409 },
    );
  }
  rewriting.add(jobId);
  try {
    const ok = await runForJob(jobId, ["--rewrite-post", name]);
    const after = await readJob(jobId);
    const result = after?.postRewrite;
    if (!ok || result?.clip !== name || result.status !== "done") {
      return NextResponse.json(
        {
          error: rewriteError(
            result?.clip === name ? result.error : undefined,
            ok,
          ),
        },
        { status: 502 },
      );
    }
    const post = after?.clipDetails?.find((d) => d.name === name)?.post;
    return NextResponse.json({ post: post ?? null });
  } finally {
    rewriting.delete(jobId);
  }
}

/** The runner's reason in the page's words (no paths, no stack traces). */
function rewriteError(error: string | undefined, started: boolean) {
  const text = (error ?? "").toLowerCase();
  if (text.includes("write_post") || text.includes("modal deploy"))
    return "The Modal app needs a new deploy (modal deploy main.py) for Rewrite.";
  if (text.includes("no text")) return "Gemini wrote no text. Try again.";
  if (!started && !error) return "Couldn't start the runner.";
  return "Couldn't reach Gemini. Try again.";
}
