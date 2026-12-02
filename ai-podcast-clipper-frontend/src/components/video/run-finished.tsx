import { Check } from "lucide-react";
import { m } from "motion/react";
import { stepTime } from "~/lib/format";
import { rerankOutcome, type EditOutcome, type Job } from "~/lib/job-types";
import { popIn } from "~/lib/motion";

/**
 * "5 clips ready in 6 min 12 s": what the progress strip becomes when a run ends here.
 * A re-rank next to earlier clips says "5 new clips ready" (the choice is right below).
 */
export function RunFinished({
  clips,
  seconds,
  fresh = false,
  text,
}: {
  clips: number;
  seconds: number | null;
  /** The clips are a re-rank's new set, waiting next to the earlier ones. */
  fresh?: boolean;
  /** Words in place of "5 clips ready" (the light editor: "Clip 3 rendered again"). */
  text?: string;
}) {
  return (
    <m.div
      role="status"
      variants={popIn}
      initial="hidden"
      animate="shown"
      exit="exit"
      className="bg-card flex origin-top items-center gap-3 rounded-xl border p-4 sm:p-5"
    >
      <span className="bg-tally text-tally-ink inline-flex size-8 shrink-0 items-center justify-center rounded-full">
        <Check className="size-4" strokeWidth={2.5} aria-hidden />
      </span>
      <p className="text-sm">
        <span className="font-medium">{text ?? readyText(clips, fresh)}</span>
        {seconds != null && (
          <span className="text-muted-foreground"> in {stepTime(seconds)}</span>
        )}
      </p>
    </m.div>
  );
}

/** What the light editor's run made, in the banner's and toast's words. */
export function editedText(edit: EditOutcome) {
  return edit.undo
    ? `Clip ${edit.clip} is back to its original range`
    : `Clip ${edit.clip} rendered again`;
}

export function readyText(clips: number, fresh = false) {
  const what = fresh ? "new clip" : "clip";
  return clips === 1 ? `1 ${what} ready` : `${clips} ${what}s ready`;
}

/**
 * What a run that just ended made, for its banner and toast: a re-rank next to earlier
 * clips counts its new set (job.comparison), any other run its clips. Null when it made
 * none (a failed run, or a re-rank that kept the earlier clips because it found nothing).
 */
export function finishedClips(
  job: Job,
): { clips: number; fresh: boolean } | null {
  if (job.status !== "done") return null;
  if (job.comparison) {
    const clips = job.comparison.new.clips.length;
    return clips ? { clips, fresh: true } : null;
  }
  // A re-rank that found nothing or failed keeps the previous clips: they are not news.
  if (rerankOutcome(job)) return null;
  return job.clips.length ? { clips: job.clips.length, fresh: false } : null;
}
