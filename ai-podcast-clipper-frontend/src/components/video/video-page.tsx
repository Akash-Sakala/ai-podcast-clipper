"use client";

import {
  ArrowLeft,
  Clapperboard,
  Download,
  Info,
  ListRestart,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { responseError } from "~/lib/request-error";
import {
  currentStage,
  displayTitle,
  failedStepIndex,
  failureSentence,
  fallbackCount,
  STEP_LABELS,
  youtubeTroubleText,
} from "~/lib/format";
import { jobsChanged, useJob } from "~/lib/job-sync";
import {
  clipList,
  draftClips,
  editClips,
  editedText,
  editHeading,
  editOutcome,
  isActive,
  rerankOutcome,
  type Job,
  type ProgressStage,
} from "~/lib/job-types";
import { duration, ease } from "~/lib/motion";
import { defaultCredit } from "~/lib/post-text";
import type { Currency } from "~/lib/settings-types";
import { useStable } from "~/lib/use-stable";
import { cn } from "~/lib/utils";
import { ClipCard } from "../clip-card";
import { Popover } from "../popover";
import { RelativeTime } from "../relative-time";
import { ReplayWave } from "../replay-wave";
import { IconButton } from "../ui/icon-button";
import { InlineConfirm } from "../ui/inline-confirm";
import { ActionButton } from "./action-button";
import { useComparisonSelection } from "./compare-selection";
import {
  ClipViewerProvider,
  type ViewerClip,
  type ViewerEdit,
  type ViewerList,
} from "./clip-viewer";
import { clipVersionOf, CompareView, RerankProgressView } from "./compare-view";
import { DetailsPanel } from "./details-panel";
import { ClipPlaces, LiveClips } from "./live-clips";
import { Notice } from "./notice";
import { FailedRail, ProgressStrip } from "./progress-strip";
import { DraftsBar } from "./drafts-bar";
import { finishedClips, readyText, RunFinished } from "./run-finished";
import { useJobActions } from "./use-job-actions";
import { YouTubeIcon } from "../youtube-icon";

type FinishedRun = {
  clips: number;
  seconds: number | null;
  fresh: boolean;
  /** The light editor's words ("Clip 3 rendered again"). */
  text?: string;
};

/** The banner for a run that just ended ("5 clips ready in 6 min 12 s"), or null (none). */
function finishedRunOf(job: Job): FinishedRun | null {
  if (job.mode === "edit") {
    // Only when every clip made it: a failure (or partial one) says so in a notice, a
    // cancelled run says nothing.
    const edit = editOutcome(job);
    if (!edit?.ok || edit.ok < edit.clips.length || job.status !== "done")
      return null;
    const total = job.timings?.total;
    return {
      clips: edit.ok,
      fresh: false,
      seconds: typeof total === "number" ? total : null,
      text: editedText(edit),
    };
  }
  // A re-rank that made no new set next to earlier clips: the page stays as it was.
  if (rerankOutcome(job) && job.clips.length) return null;
  const result = finishedClips(job);
  if (!result) return null;
  const total = job.timings?.total;
  return { ...result, seconds: typeof total === "number" ? total : null };
}

/** The reveal's beats (ms): the first card lands after START, each next one STEP later. */
const REVEAL = { start: 120, step: 60, land: 200, ring: 1400 };

/**
 * Clip sets this tab has shown already: Back to a page Next.js keeps in its cache never
 * plays a reveal twice (the server's record covers new loads).
 */
const shownHere = new Set<string>();

/**
 * The banner over a revealed set: "5 clips ready in 7 min 31 s", from the run that made
 * it (the job's own mode and timings may belong to a later run).
 */
function revealRunOf(job: Job): FinishedRun {
  const run = [...(job.runs ?? [])]
    .reverse()
    .find((r) => r.status === "done" && r.mode !== "post");
  const total = run?.timings?.total;
  return {
    clips: job.clips.length,
    fresh: false,
    seconds: typeof total === "number" ? total : null,
  };
}

/** The best clip of the set (rank 1), for Watch #1. */
function firstClip(job: Job): string | null {
  const best = job.clipDetails?.find(
    (d) => d.rank === 1 && job.clips.includes(d.name),
  );
  return best?.name ?? job.clips[0] ?? null;
}

/** The toast for a run that just ended, in the same words as its banner. */
function toastRunEnd(job: Job) {
  const id = `finished-${job.id}`;
  if (job.mode === "edit") {
    const edit = editOutcome(job);
    if (!edit || job.cancelledAt) return;
    if (edit.ok && edit.ok === edit.clips.length)
      toast.success(editedText(edit), { id });
    else if (edit.ok)
      toast.error(editedText(edit), {
        id,
        description: "Its changes are kept: render it again from its Edit tab.",
      });
    else
      toast.error(editHeading(edit), {
        id,
        description:
          edit.unchanged.length > 1
            ? "The clips are unchanged; their changes are kept."
            : "The clip is unchanged; its changes are kept.",
      });
    return;
  }
  const outcome = rerankOutcome(job);
  if (outcome && job.clips.length) {
    const kept = "Your previous clips are kept.";
    if (outcome === "failed")
      toast.error("The re-rank failed", { id, description: kept });
    else
      toast("No new clips came out of the re-rank", { id, description: kept });
    return;
  }
  const result = finishedClips(job);
  if (result) toast.success(readyText(result.clips, result.fresh), { id });
}

export function VideoPage({
  initialJob,
  servedAt,
  currency = "usd",
  rate = null,
  clipEditor = false,
  reveal = false,
}: {
  initialJob: Job;
  /** Server time the job was read at (see lib/job-sync.ts). */
  servedAt: number;
  currency?: Currency;
  rate?: number | null;
  /** Settings > Clip editor: the viewer's Edit tab. */
  clipEditor?: boolean;
  /** The first look at this finished set (lib/reveal.ts): play the clips-ready reveal. */
  reveal?: boolean;
}) {
  // The tab's live copy of this job (lib/job-sync.ts): read again when the page opens
  // (also with Back), every 3 s while it runs, and as soon as its row in the list
  // changes; what this page reads also updates the home list.
  const job = useJob(initialJob, servedAt);
  const active = isActive(job);

  // A run that ends while the page is open (a first run or a re-rank): the strip turns
  // into "5 clips ready in 6 min 12 s" (a re-rank next to earlier clips: "5 new clips
  // ready"), with a toast that says the same.
  // The first look at a finished set: the cards land in rank order and #1's frame lights,
  // under the same banner. A click or key skips it; it never plays twice for one set.
  const [revealing, setRevealing] = useState(
    () =>
      reveal && !shownHere.has(`${initialJob.id}:${initialJob.clipsVersion}`),
  );
  const [finishedRun, setFinishedRun] = useState<FinishedRun | null>(() =>
    revealing ? revealRunOf(initialJob) : null,
  );
  // Cancel and Delete each ask once, in place, before they act.
  const [asking, setAsking] = useState<"cancel" | "delete" | null>(null);
  // React's "adjust state when a value changes", in render: a run that just ended shows
  // its banner (and drops a Cancel question still open), a new run removes the last banner.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    setFinishedRun(active ? null : finishedRunOf(job));
    if (!active && asking === "cancel") setAsking(null);
  }
  // The toast for that ending (a side effect, so in an effect).
  const toastedFor = useRef(active);
  useEffect(() => {
    const before = toastedFor.current;
    toastedFor.current = active;
    if (before && !active) toastRunEnd(job);
  }, [active, job]);

  // A set shown on this page (revealed, watched arriving, kept from a re-rank, edited) is
  // recorded, so its reveal never plays on a later visit.
  const setVersion = job.clipsVersion;
  const shown = !active && !job.comparison && job.clips.length > 0;
  useEffect(() => {
    if (!shown || !setVersion) return;
    const key = `${job.id}:${setVersion}`;
    if (shownHere.has(key)) return;
    shownHere.add(key);
    void fetch(`/api/jobs/${job.id}/reveal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: setVersion }),
    }).catch(() => undefined);
  }, [job.id, setVersion, shown]);

  const revealCount = job.clips.length;
  useEffect(() => {
    if (!revealing) return;
    const stop = () => setRevealing(false);
    const timer = window.setTimeout(
      stop,
      REVEAL.start +
        (revealCount - 1) * REVEAL.step +
        REVEAL.land +
        REVEAL.ring,
    );
    window.addEventListener("pointerdown", stop);
    window.addEventListener("keydown", stop);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [revealing, revealCount]);

  const { busy, rerank, retry, renderAgain, cancel, remove } = useJobActions();
  const isBusy = busy === job.id;
  // The light editor renders edited clips again: the page stays as it is, their cards say so.
  const editing = active && job.mode === "edit";
  const editingClips = useStable(
    editing
      ? editClips(job.clipEdit).filter(
          (clip) => job.clipEdit?.results?.[clip] !== "done",
        )
      : [],
  );
  const lastEdit = !active && !job.cancelledAt ? editOutcome(job) : null;
  const failedEdit = lastEdit?.unchanged.length ? lastEdit : null;
  const drafts = useStable(draftClips(job));
  const saving = job.progress?.stage === "saving";
  // Parts that rarely change keep their identity between polls, so the clip cards
  // and the replay wave (memoised) don't re-render while only the progress moves.
  const clipDetails = useStable(job.clipDetails);
  const replay = useStable(job.replay);
  const details = useMemo(
    () => new Map((clipDetails ?? []).map((d) => [d.name, d])),
    [clipDetails],
  );
  const clipNames = useStable(job.clips);
  const waveClips = useMemo(
    () =>
      clipNames.map((clip) => details.get(clip)).filter((d) => d !== undefined),
    [clipNames, details],
  );
  // Clips of a running first run appear as soon as they are saved. A re-rank of a job with
  // clips shows its new clips as they are saved above the current ones; once it is done,
  // both sets wait side by side until the owner keeps a choice (job.comparison).
  const liveClips = useStable(job.liveClips);
  const plannedClips = useStable(job.plannedClips);
  // A re-rank next to earlier clips shows its new set above them (RerankProgressView);
  // any other run (a first run, Try again, Render again, a re-rank of a video without
  // clips) shows its clips the same way, here.
  const rerankLive = active && job.mode === "rerank" && job.clips.length > 0;
  const live =
    active && !rerankLive && (!!liveClips?.length || !!plannedClips?.length);
  // A re-rank saves into clips_new/ until its clips are swapped in.
  const liveSet = job.liveClipsSet === "new" ? ("new" as const) : undefined;
  const comparison = useStable(job.comparison);
  const selection = useComparisonSelection(comparison);
  const comparing = !!comparison && !active;
  const liveTotal = live ? (job.progress?.total ?? 0) : 0;
  const clipVersion = (clip: string) =>
    job.clipVersions?.[clip] ?? job.clipsVersion ?? job.createdAt;
  const fallbacks = fallbackCount(job);
  const done = job.status === "done";

  const rerankButton = !!job.canRerank && !active && !comparing && (
    <ActionButton
      icon={<ListRestart className="size-4" />}
      onClick={() => rerank(job)}
      busy={isBusy}
    >
      Re-rank
    </ActionButton>
  );
  const downloadAll = job.clips.length > 1 && !active && !comparing && (
    <ActionButton
      icon={<Download className="size-4" aria-hidden />}
      href={`/api/media/${job.id}/all`}
      compact
    >
      Download all
    </ActionButton>
  );
  // Re-rank sits in the header only when no notice already offers it.
  const headerRerank =
    done && fallbacks === 0 && job.clips.length > 0 && !comparing;

  // What the clip viewer moves through: the clips on the page ("main": saved so far
  // during a run, else the live set, which is the previous set in a comparison) and a
  // re-rank's new set ("new").
  const viewerLists = useMemo(() => {
    const liveViewer = (liveClips ?? []).map((d) => ({
      name: d.name,
      detail: d,
      version: clipVersionOf(job, "new", d.name),
    }));
    const main: ViewerClip[] = live
      ? liveSet === "new"
        ? []
        : (liveClips ?? []).map((d) => ({
            name: d.name,
            detail: d,
            version:
              job.clipVersions?.[d.name] ?? job.clipsVersion ?? job.createdAt,
          }))
      : clipNames.map((name) => ({
          name,
          detail: details.get(name),
          version:
            job.clipVersions?.[name] ?? job.clipsVersion ?? job.createdAt,
        }));
    const newSet: ViewerClip[] = comparison
      ? comparison.new.clips.map((name) => ({
          name,
          detail: comparison.new.details.find((d) => d.name === name),
          version: clipVersionOf(job, "new", name),
        }))
      : (rerankLive || live) && liveSet === "new"
        ? liveViewer
        : [];
    return { main, new: newSet };
  }, [
    live,
    liveSet,
    liveClips,
    clipNames,
    details,
    comparison,
    rerankLive,
    job,
  ]);
  // The light editor in the clip viewer: why it can't edit now, the clips it is rendering,
  // and how to render drafts (or Undo).
  const renderEdits = useCallback(
    async (body: { clips: string[] } | { clip: string; undo: true }) => {
      try {
        const response = await fetch(`/api/jobs/${job.id}/edits`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw await responseError(response);
        await jobsChanged(job.id);
        return true;
      } catch (error) {
        toast.error("Couldn't start rendering", {
          description: (error as Error).message,
        });
        return false;
      }
    },
    [job.id],
  );
  const editBlocked = comparison
    ? "A re-rank's new clips are waiting. Keep a set first."
    : active && !editing
      ? "This video is running. Edit its clips once it is done."
      : null;
  const viewerEdit = useMemo<ViewerEdit>(
    () => ({
      blocked: editBlocked,
      rendering: editingClips,
      render: renderEdits,
    }),
    [editBlocked, editingClips, renderEdits],
  );

  // Post text can be changed on the saved clips of a video that is not running.
  const viewerPost = useMemo(
    () => ({
      credit: defaultCredit(job),
      editable: active ? [] : (["main"] satisfies ViewerList[]),
    }),
    [job, active],
  );

  return (
    <ClipViewerProvider
      jobId={job.id}
      lists={viewerLists}
      replayWeight={job.ranking?.replay?.weight}
      post={viewerPost}
      edit={viewerEdit}
      editTab={clipEditor}
    >
      <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
        <Link
          href="/"
          className="text-muted-foreground hover:text-foreground press -ml-1.5 inline-flex h-8 items-center gap-1.5 rounded-md px-1.5 text-sm font-medium pointer-coarse:h-11"
        >
          <ArrowLeft className="size-4" aria-hidden />
          All videos
        </Link>

        <header className="mt-3 mb-6 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h1
              className="font-display text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-3xl"
              title={job.title}
            >
              {displayTitle(job)}
            </h1>
            <p className="text-muted-foreground mt-2 flex items-center gap-1.5 text-sm">
              {job.source === "youtube" ? (
                <YouTubeIcon className="size-3.5" aria-label="From YouTube" />
              ) : (
                <Upload className="size-3.5" aria-label="Uploaded" />
              )}
              <RelativeTime iso={job.createdAt} />
            </p>
          </div>
          <div className="-mr-1.5 flex shrink-0 items-center gap-0.5 sm:mr-0 pointer-coarse:gap-1">
            {downloadAll}
            {headerRerank && !!job.canRerank && (
              <ActionButton
                icon={<ListRestart className="size-4" aria-hidden />}
                onClick={() => rerank(job)}
                busy={isBusy}
                compact
              >
                Re-rank
              </ActionButton>
            )}
            <Popover
              label="Details"
              trigger={<Info className="size-4" aria-hidden />}
              align="end"
            >
              {() => <DetailsPanel job={job} currency={currency} rate={rate} />}
            </Popover>
            {!active && (
              <IconButton
                label="Delete video"
                onClick={() => setAsking("delete")}
                active={asking === "delete"}
              >
                <Trash2 className="size-4" aria-hidden />
              </IconButton>
            )}
          </div>
        </header>

        <div className="space-y-6">
          {asking === "delete" && !active && (
            <InlineConfirm
              question="Delete this video and its clips from this laptop? Its stats stay."
              confirmLabel="Delete"
              keepLabel="Keep it"
              busy={isBusy}
              onConfirm={() =>
                void remove(job).then((ok) => {
                  if (!ok) setAsking(null);
                })
              }
              onKeep={() => setAsking(null)}
              className="bg-destructive/10 rounded-lg px-3.5 py-2.5"
            />
          )}
          <AnimatePresence initial={false} mode="wait">
            {active ? (
              <m.div
                key="running"
                exit={{
                  opacity: 0,
                  transition: { duration: duration.exit, ease: ease.exit },
                }}
                className="bg-card rounded-xl border p-4 sm:p-5"
              >
                <ProgressStrip
                  job={job}
                  action={
                    saving ? null : asking === "cancel" ? (
                      <InlineConfirm
                        question="Stop this run?"
                        confirmLabel="Cancel run"
                        keepLabel="Keep going"
                        busy={isBusy}
                        onConfirm={() =>
                          void cancel(job).then(() => setAsking(null))
                        }
                        onKeep={() => setAsking(null)}
                      />
                    ) : (
                      <ActionButton
                        icon={<X className="size-4" aria-hidden />}
                        onClick={() => setAsking("cancel")}
                        compact
                      >
                        Cancel
                      </ActionButton>
                    )
                  }
                />
              </m.div>
            ) : finishedRun ? (
              <RunFinished
                key="finished"
                clips={finishedRun.clips}
                seconds={finishedRun.seconds}
                fresh={finishedRun.fresh}
                text={finishedRun.text}
                watch={
                  !finishedRun.fresh && !finishedRun.text && !active
                    ? firstClip(job)
                    : null
                }
              />
            ) : null}
          </AnimatePresence>

          {failedEdit && !comparing && (
            <Notice tone="error">
              {failedEdit.ok > 0
                ? `${editedText(failedEdit)}.`
                : `Couldn't render ${clipList(failedEdit.unchanged)} again, so ${failedEdit.unchanged.length === 1 ? "it is" : "they are"} unchanged${
                    job.clipEdit?.stage && job.clipEdit.stage in STEP_LABELS
                      ? ` (it stopped at ${STEP_LABELS[job.clipEdit.stage as ProgressStage].toLowerCase()})`
                      : ""
                  }.`}{" "}
              {failedEdit.unchanged.length === 1
                ? "Its changes are kept, so you can render it again."
                : "Their changes are kept, so you can render them again."}
            </Notice>
          )}

          {drafts.length > 0 && !active && !comparing && (
            <DraftsBar
              jobId={job.id}
              clips={drafts}
              onRender={() => renderEdits({ clips: drafts })}
            />
          )}

          {comparing && job.error && (
            <Notice tone="error">
              Couldn&apos;t keep the chosen clips, so nothing was changed. If a
              clip is open in a player, close it and try again.
            </Notice>
          )}

          {job.status === "failed" &&
            !comparing &&
            !job.cancelledAt &&
            failedStepIndex(job) >= 0 && (
              <div className="bg-card rounded-xl border p-4 sm:p-5">
                <FailedRail job={job} />
              </div>
            )}

          {job.status === "failed" && !comparing && (
            <Notice
              tone={job.cancelledAt ? "neutral" : "error"}
              action={
                <>
                  {job.mode !== "rerank" && (
                    <ActionButton
                      primary
                      icon={<RotateCcw className="size-4" />}
                      onClick={() => retry(job)}
                      busy={isBusy}
                    >
                      Try again
                    </ActionButton>
                  )}
                  {rerankButton}
                </>
              }
            >
              {failureSentence(job)}
              {job.clips.length > 0 && " Your previous clips are below."}
            </Notice>
          )}

          {done && !comparing && job.clips.length === 0 && (
            <Notice
              tone={job.clipErrors?.length ? "error" : "neutral"}
              action={
                <>
                  {job.canRenderAgain && !!job.clipErrors?.length && (
                    <ActionButton
                      primary
                      icon={<Clapperboard className="size-4" aria-hidden />}
                      onClick={() => renderAgain(job)}
                      busy={isBusy}
                    >
                      Render again
                    </ActionButton>
                  )}
                  {rerankButton}
                </>
              }
            >
              {job.clipErrors?.length
                ? `Gemini found the moments, but ${job.clipErrors.length === 1 ? "the clip" : `all ${job.clipErrors.length} clips`} failed to render, so nothing was saved. Render again uses the same moments without asking Gemini; Re-rank asks for new ones.`
                : "No clips came out of this video. Re-rank to ask Gemini again without transcribing a second time."}
            </Notice>
          )}

          {done && !comparing && fallbacks > 0 && (
            <Notice action={rerankButton}>
              {fallbacks === job.clips.length
                ? "Gemini was busy, so these clips were picked without it."
                : `Gemini was busy, so ${fallbacks} of these clips ${fallbacks === 1 ? "was" : "were"} picked without it.`}{" "}
              Re-rank to try Gemini again.
            </Notice>
          )}

          {job.youtubeTrouble && !active && !comparing && (
            <Notice>{youtubeTroubleText(job.youtubeTrouble)}</Notice>
          )}

          {replay?.available && job.clips.length > 0 && (
            <ReplayWave
              replay={replay}
              clips={waveClips}
              dimmed={active && !editing}
            />
          )}

          {comparing ? (
            <CompareView
              job={job}
              selection={selection}
              onStarted={() => jobsChanged(job.id)}
            />
          ) : rerankLive ? (
            <RerankProgressView job={job} />
          ) : live ? (
            <LiveClips
              jobId={job.id}
              saved={liveClips ?? []}
              planned={plannedClips ?? null}
              total={liveTotal}
              stage={currentStage(job)}
              versionOf={
                liveSet === "new"
                  ? (clip) => clipVersionOf(job, "new", clip)
                  : clipVersion
              }
              replayWeight={job.ranking?.replay?.weight}
              set={liveSet}
            />
          ) : job.clips.length > 0 ? (
            <div
              className={cn(
                "grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 lg:grid-cols-5",
                active && !editing && "opacity-50",
              )}
            >
              {job.clips.map((clip, i) => (
                <ClipCard
                  key={`${clip}-${clipVersion(clip)}`}
                  jobId={job.id}
                  clip={clip}
                  version={clipVersion(clip)}
                  detail={details.get(clip)}
                  replayWeight={job.ranking?.replay?.weight}
                  rendering={editingClips.includes(clip)}
                  draft={!active && drafts.includes(clip)}
                  revealDelay={
                    revealing ? REVEAL.start + i * REVEAL.step : undefined
                  }
                  ringDelay={
                    revealing && clip === firstClip(job)
                      ? REVEAL.start +
                        (job.clips.length - 1) * REVEAL.step +
                        REVEAL.land
                      : undefined
                  }
                />
              ))}
            </div>
          ) : (
            active && <ClipPlaces />
          )}
        </div>
      </div>
    </ClipViewerProvider>
  );
}
