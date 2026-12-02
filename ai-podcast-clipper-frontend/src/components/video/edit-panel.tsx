"use client";

import {
  Clapperboard,
  Eye,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
  Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { clipLength, timecode } from "~/lib/format";
import { clipNumber, type ClipDetail, type ClipRange } from "~/lib/job-types";
import { cn } from "~/lib/utils";

/** The light editor's hooks into the video page (clip-viewer.tsx passes them on). */
export type ViewerEdit = {
  /** Why no clip of this video can be edited now, or null when they can. */
  blocked: string | null;
  /** The clip being rendered again right now, if any. */
  rendering: string | null;
  /** Starts rendering the clip over a new range, or back over its original one. */
  start: (clip: string, change: ClipRange | { undo: true }) => Promise<boolean>;
};

type Sentence = { start: number; end: number; text: string };

type Loaded = {
  sentences: Sentence[];
  first: number;
  last: number;
  original: ClipRange | null;
  limits: { min: number; max: number; grace: number };
  preview: boolean;
  downloads: boolean;
  blocker: string | null;
};

/** Sentences shown before and after the clip at first, and added per "Show more". */
const AROUND = 3;
const MORE = 5;
/** A clip with more sentences than this shows its first and last few, the rest folded. */
const FOLD_OVER = 8;
const FOLD_KEEP = 3;

/**
 * The Edit tab of the clip viewer: the clip's sentences (amber bar) with a few before and
 * after. Clicking a sentence outside the clip extends it to there; clicking one inside
 * trims the nearer end to it. The length shows as you go; Preview plays the new range
 * from the source video; Render this clip renders only this clip again, which replaces
 * the current one when it is ready. Undo edit renders the range the run picked.
 */
export function EditPanel({
  jobId,
  clip,
  detail,
  edit,
  previewing,
  onPreview,
}: {
  jobId: string;
  clip: string;
  detail?: ClipDetail;
  edit: ViewerEdit;
  /** The range the stage is previewing, if any. */
  previewing: ClipRange | null;
  onPreview: (range: ClipRange | null) => void;
}) {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [before, setBefore] = useState(AROUND);
  const [after, setAfter] = useState(AROUND);
  const [unfolded, setUnfolded] = useState(false);
  const [starting, setStarting] = useState(false);
  const rendering = edit.rendering === clip;
  const renderingOther = !!edit.rendering && !rendering;

  // The sentence list of this clip, read again when the clip's range changes (an edit
  // that just finished) or a render starts or ends.
  const startS = detail?.start;
  const endS = detail?.end;
  useEffect(() => {
    const controller = new AbortController();
    const name = clip.replace(/\.mp4$/, "");
    fetch(`/api/jobs/${jobId}/clips/${name}/sentences`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = (await response.json()) as Loaded & { error?: string };
        if (!response.ok)
          throw new Error(body.error ?? `HTTP ${response.status}`);
        setData(body);
        setError(null);
        setRange([body.first, body.last]);
        setBefore(AROUND);
        setAfter(AROUND);
        setUnfolded(false);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setData(null);
        setError((e as Error).message);
      });
    return () => controller.abort();
  }, [jobId, clip, startS, endS, edit.rendering]);

  if (error)
    return (
      <p className="text-muted-foreground text-sm leading-relaxed">
        Couldn&apos;t load the sentences: {error}
      </p>
    );
  if (!data || !range)
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Loading the sentences
      </p>
    );

  const { sentences, limits } = data;
  const [first, last] = range;
  const startAt = sentences[first]!.start;
  const endAt = sentences[last]!.end;
  const length = endAt - startAt;
  const wasLength = sentences[data.last]!.end - sentences[data.first]!.start;
  const changed = first !== data.first || last !== data.last;
  const tooShort = length < limits.min - 0.5;
  const tooLong = length > limits.max + limits.grace + 0.5;
  const blocked = data.blocker ?? edit.blocked;
  const locked = rendering || renderingOther || starting || !!blocked;
  const canRender = changed && !tooShort && !tooLong && !locked;
  const number = clipNumber(clip);

  const choose = (i: number) => {
    if (locked) return;
    if (i < first) setRange([i, last]);
    else if (i > last) setRange([first, i]);
    else if (i - first <= last - i) setRange([i, last]);
    else setRange([first, i]);
    if (previewing) onPreview(null);
  };
  const hint = (i: number) =>
    i < first
      ? "Start here"
      : i > last
        ? "End here"
        : i === first || i === last
          ? null
          : i - first <= last - i
            ? "Start here"
            : "End here";

  const go = async (change: ClipRange | { undo: true }) => {
    onPreview(null);
    setStarting(true);
    const ok = await edit.start(clip, change);
    setStarting(false);
    if (ok)
      toast.success(
        "undo" in change
          ? `Clip ${number} goes back to its original range`
          : `Rendering clip ${number} again`,
        {
          description:
            "About 2 minutes. The current clip stays until the new one is ready.",
        },
      );
  };

  // Which sentences show: a few around the clip, the middle of a long clip folded.
  const from = Math.max(0, first - before);
  const to = Math.min(sentences.length - 1, last + after);
  const fold =
    !unfolded && last - first + 1 > FOLD_OVER
      ? { from: first + FOLD_KEEP, to: last - FOLD_KEEP }
      : null;
  const rows: (number | "fold")[] = [];
  for (let i = from; i <= to; i++) {
    if (fold && i >= fold.from && i <= fold.to) {
      if (i === fold.from) rows.push("fold");
      continue;
    }
    rows.push(i);
  }

  const more =
    "text-muted-foreground hover:text-foreground press inline-flex min-h-8 items-center rounded-md px-2 text-xs font-medium pointer-coarse:min-h-11";

  return (
    <section aria-label={`Edit clip ${number}`} className="space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-sm">
          <span className="text-muted-foreground">Length </span>
          <span className="tabular font-semibold">{clipLength(length)}</span>
          {changed && (
            <span className="text-muted-foreground tabular">
              {" "}
              (was {clipLength(wasLength)})
            </span>
          )}
        </p>
        <span className="text-muted-foreground tabular text-xs">
          {timecode(startAt)} to {timecode(endAt)}
        </span>
      </div>

      {rendering ? (
        <p
          role="status"
          className="bg-muted flex items-start gap-2 rounded-lg px-3 py-2 text-sm leading-snug"
        >
          <Loader2
            className="mt-0.5 size-4 shrink-0 animate-spin"
            aria-hidden
          />
          Rendering this clip again. It replaces the current one when it&apos;s
          ready.
        </p>
      ) : renderingOther ? (
        <p className="bg-muted rounded-lg px-3 py-2 text-sm leading-snug">
          Clip {clipNumber(edit.rendering!)} is rendering. Edit this one when
          it&apos;s done.
        </p>
      ) : blocked ? (
        <p className="bg-muted rounded-lg px-3 py-2 text-sm leading-snug">
          {blocked}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Click a sentence to start or end the clip there.
        </p>
      )}

      <div>
        {from > 0 && (
          <button
            type="button"
            className={more}
            onClick={() => setBefore((n) => n + MORE)}
          >
            Show earlier
          </button>
        )}
        <ol className="space-y-0.5">
          {rows.map((row) => {
            if (row === "fold") {
              const hidden = fold!.to - fold!.from + 1;
              return (
                <li key="fold" className="flex">
                  <span
                    aria-hidden
                    className="bg-tally mx-2 w-1 rounded-full"
                  />
                  <button
                    type="button"
                    className={more}
                    onClick={() => setUnfolded(true)}
                  >
                    Show {hidden} more sentences in the clip
                  </button>
                </li>
              );
            }
            const i = row;
            const inside = i >= first && i <= last;
            const label = hint(i);
            return (
              <li key={i}>
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => choose(i)}
                  className={cn(
                    "group/row press relative flex w-full items-stretch gap-2.5 rounded-md px-2 py-1.5 text-left text-sm leading-snug disabled:cursor-default pointer-coarse:min-h-11",
                    !locked && "hover:bg-accent",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "w-1 shrink-0 rounded-full",
                      inside ? "bg-tally" : "bg-border",
                    )}
                  />
                  <span
                    className={cn(
                      "line-clamp-4 flex-1",
                      inside ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    <span className="sr-only">
                      {inside ? "In the clip: " : "Not in the clip: "}
                    </span>
                    {sentences[i]!.text}
                  </span>
                  {label && !locked && (
                    <span className="bg-background text-foreground pointer-events-none absolute top-1 right-1 rounded-md border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap opacity-0 shadow-sm transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100">
                      {label}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
        {to < sentences.length - 1 && (
          <button
            type="button"
            className={more}
            onClick={() => setAfter((n) => n + MORE)}
          >
            Show later
          </button>
        )}
      </div>

      {(tooShort || tooLong) && (
        <p className="text-destructive text-xs">
          {tooShort
            ? `Too short: a clip runs at least ${clipLength(limits.min)}.`
            : `Too long: a clip runs at most ${clipLength(limits.max)}.`}
        </p>
      )}
      {!data.preview && !blocked && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {data.downloads
            ? "Preview needs the video on this laptop. Rendering downloads it again first."
            : "Preview needs the video on this laptop."}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {data.preview && (
          <button
            type="button"
            disabled={tooShort || tooLong}
            onClick={() =>
              onPreview(previewing ? null : { start: startAt, end: endAt })
            }
            className="bg-muted hover:bg-accent press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
          >
            {previewing ? (
              <Square className="size-3.5" aria-hidden />
            ) : (
              <Eye className="size-4" aria-hidden />
            )}
            {previewing ? "Stop preview" : "Preview"}
          </button>
        )}
        {changed ? (
          <>
            <button
              type="button"
              disabled={!canRender}
              onClick={() => void go({ start: startAt, end: endAt })}
              className="bg-foreground text-background hover:bg-foreground/85 press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
            >
              {starting ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Clapperboard className="size-4" aria-hidden />
              )}
              Render this clip
            </button>
            <button
              type="button"
              disabled={locked}
              onClick={() => {
                setRange([data.first, data.last]);
                if (previewing) onPreview(null);
              }}
              className="text-muted-foreground hover:text-foreground hover:bg-accent press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
            >
              <RotateCcw className="size-4" aria-hidden />
              Reset
            </button>
          </>
        ) : (
          data.original && (
            <button
              type="button"
              disabled={locked}
              onClick={() => void go({ undo: true })}
              className="text-muted-foreground hover:text-foreground hover:bg-accent press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
            >
              {starting ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Undo2 className="size-4" aria-hidden />
              )}
              Undo edit
            </button>
          )
        )}
      </div>
      {!changed && data.original && !locked && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Undo edit renders the clip again from {timecode(data.original.start)}{" "}
          to {timecode(data.original.end)}, as it was first cut.
        </p>
      )}
    </section>
  );
}

/**
 * The preview of a new range: the source video (16:9, no crop, no captions) from the
 * range's start, stopping at its end. Replaces the clip on the viewer's stage.
 */
export function SourcePreview({
  jobId,
  range,
  videoRef,
  muted,
  onClose,
}: {
  jobId: string;
  range: ClipRange;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  muted: boolean;
  onClose: () => void;
}) {
  const [at, setAt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const length = range.end - range.start;
  const toggle = () => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) return v.pause();
    if (v.currentTime >= range.end - 0.05) v.currentTime = range.start;
    void v.play().catch(() => undefined);
  };
  return (
    <div className="flex h-full w-full flex-col justify-center gap-3">
      <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
        <video
          ref={videoRef}
          src={`/api/media/${jobId}/source#t=${range.start.toFixed(2)}`}
          playsInline
          autoPlay
          muted={muted}
          aria-label="Preview of the new range"
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            v.currentTime = range.start;
            void v.play().catch(() => undefined);
          }}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setAt(Math.max(0, v.currentTime - range.start));
            if (v.currentTime >= range.end) {
              v.pause();
              v.currentTime = range.end;
            }
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onError={() => setFailed(true)}
          className="size-full object-contain"
        />
        {failed && (
          <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-white/80">
            The source video can&apos;t be played here.
          </p>
        )}
      </div>
      <div className="flex items-center justify-between gap-3 text-sm text-white/80">
        <button
          type="button"
          aria-label={playing ? "Pause the preview" : "Play the preview"}
          onClick={toggle}
          className="press inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25 pointer-coarse:size-11"
        >
          {playing ? (
            <Pause className="size-5" aria-hidden />
          ) : (
            <Play className="ml-0.5 size-5" aria-hidden />
          )}
        </button>
        <span className="min-w-0 flex-1">
          Preview from the source video, without crop or captions{" "}
          <span className="tabular">
            {timecode(Math.min(at, length))} / {timecode(length)}
          </span>
        </span>
        <button
          type="button"
          onClick={onClose}
          className="press inline-flex h-9 shrink-0 items-center rounded-full bg-white/15 px-4 text-sm font-medium text-white hover:bg-white/25 pointer-coarse:h-11"
        >
          Back to the clip
        </button>
      </div>
    </div>
  );
}
