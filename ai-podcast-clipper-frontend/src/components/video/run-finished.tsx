import { Check, Play } from "lucide-react";
import { m } from "motion/react";
import { stepTime } from "~/lib/format";
import { rerankOutcome, type Job } from "~/lib/job-types";
import { popIn } from "~/lib/motion";
import { useOpenClip } from "./clip-viewer";

/**
 * "5 clips ready in 6 min 12 s": what the progress strip becomes when a run ends here,
 * and what a finished set shows the first time it is opened (with the clips-ready reveal).
 * Watch #1 opens the best clip. A re-rank next to earlier clips says "5 new clips ready"
 * (the choice is right below).
 */
export function RunFinished({
  clips,
  seconds,
  fresh = false,
  text,
  watch,
}: {
  clips: number;
  seconds: number | null;
  /** The clips are a re-rank's new set, waiting next to the earlier ones. */
  fresh?: boolean;
  /** Words in place of "5 clips ready" (the light editor: "Clip 3 rendered again", editedText). */
  text?: string;
  /** The best clip's file name: the banner offers Watch #1. */
  watch?: string | null;
}) {
  const openClip = useOpenClip();
  const watchFirst = () => {
    if (!watch) return;
    const card = document.querySelector<HTMLElement>(
      `#${watch.replace(/\.mp4$/, "")} button[aria-label^="Play clip"]`,
    );
    openClip?.("main", watch, card?.getBoundingClientRect() ?? null);
  };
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
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">{text ?? readyText(clips, fresh)}</span>
        {seconds != null && (
          <span className="text-muted-foreground">
            {" "}
            in <span className="whitespace-nowrap">{stepTime(seconds)}</span>
          </span>
        )}
      </p>
      {watch && openClip && (
        <button
          type="button"
          onClick={watchFirst}
          className="bg-tally text-tally-ink hover:bg-tally/90 press inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-3 text-sm font-semibold pointer-coarse:h-11"
        >
          <Play className="size-3.5 fill-current" aria-hidden />
          Watch #1
        </button>
      )}
    </m.div>
  );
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
