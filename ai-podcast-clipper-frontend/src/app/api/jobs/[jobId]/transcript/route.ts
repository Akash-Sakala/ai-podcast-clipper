import path from "node:path";
import { NextResponse } from "next/server";
import { editBlocker, plannedRange, wordFixes } from "~/lib/editing";
import { mutateJob, writeFileAtomic } from "~/lib/job-store";
import type { ClipDraft, Job, TranscriptEdit } from "~/lib/job-types";
import { isValidJobId, jobDir } from "~/lib/paths";
import { readTranscript } from "~/lib/sentences";

/** A fixed word may lie this far outside a clip's range (the editor shows a little more). */
const NEAR_CLIP_S = 30;
const MAX_WORD_CHARS = 40;

/**
 * Fix a caption word in the transcript itself (transcript.json), so this clip, the other
 * clips and later re-ranks all use it. Only the word's text changes, never its timing.
 *
 *   PATCH {index, text}           index: the word's position in transcript.json
 *   PATCH {index, restore: true}  back to the word the transcript had first
 *
 * The word must lie in or near one of the video's clips. Each fix is added to job.json
 * transcriptEdits, and every clip whose range (its draft's, else its own) covers the word
 * gets a draft marked `captions`: it needs a render to show the fix. Refused while the video
 * runs. Answers {word: {i, text, was?}, clips: the clips marked}.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }
  let body: { index?: unknown; text?: unknown; restore?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const index = Number(body.index);
  const restore = body.restore === true;
  const text =
    typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (!Number.isInteger(index) || index < 0) {
    return NextResponse.json({ error: "Which word?" }, { status: 400 });
  }
  if (!restore && (text.length < 1 || text.length > MAX_WORD_CHARS)) {
    return NextResponse.json(
      { error: `A word is 1 to ${MAX_WORD_CHARS} characters` },
      { status: 400 },
    );
  }

  const outcome: {
    error: string | null;
    status: number;
    word: { i: number; text: string; was?: string } | null;
    clips: string[];
  } = { error: null, status: 200, word: null, clips: [] };
  const refuse = (error: string, status: number) => {
    outcome.error = error;
    outcome.status = status;
    return null;
  };

  const job = await mutateJob(jobId, async (job: Job) => {
    const blocker = editBlocker(job);
    if (blocker) return refuse(blocker, 409);
    const words = await readTranscript(jobId);
    if (!Array.isArray(words))
      return refuse("The transcript can't be read", 409);
    const item = words[index] as Record<string, unknown> | undefined;
    if (!item || typeof item !== "object" || typeof item.word !== "string")
      return refuse("That word is not in the transcript", 404);
    const start = Number(item.start);
    const end = Number(item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end))
      return refuse("That word has no time in the transcript", 409);

    const ranges = job.clips.map((clip) => ({
      clip,
      range: plannedRange(job, clip),
    }));
    const near = ranges.some(
      ({ range }) =>
        range &&
        end >= range.start - NEAR_CLIP_S &&
        start <= range.end + NEAR_CLIP_S,
    );
    if (!near) return refuse("That word is not in or near a clip", 409);

    const current = item.word.trim();
    const first = wordFixes(job).get(index);
    let next = text;
    if (restore) {
      if (first === undefined) return refuse("That word was not fixed", 409);
      next = first;
    }
    if (next === current) {
      outcome.word = { i: index, text: current };
      if (first !== undefined && first !== current) outcome.word.was = first;
      return null;
    }

    const patched: unknown[] = [...(words as unknown[])];
    patched[index] = { ...item, word: next };
    await writeFileAtomic(
      path.join(jobDir(jobId), "transcript.json"),
      JSON.stringify(patched),
    );

    const at = new Date().toISOString();
    const edit: TranscriptEdit = { index, from: current, to: next, at };
    if (restore) edit.restore = true;
    const drafts: Record<string, ClipDraft> = { ...(job.clipDrafts ?? {}) };
    for (const { clip, range } of ranges) {
      if (!range || end < range.start || start > range.end) continue;
      drafts[clip] = { ...drafts[clip], captions: true, at };
      outcome.clips.push(clip);
    }
    const was = first ?? current;
    outcome.word = { i: index, text: next, ...(was !== next ? { was } : {}) };
    return {
      transcriptEdits: [...(job.transcriptEdits ?? []), edit],
      clipDrafts: Object.keys(drafts).length ? drafts : null,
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
  return NextResponse.json({ word: outcome.word, clips: outcome.clips });
}
