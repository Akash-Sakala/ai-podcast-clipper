"use client";

import {
  Pause,
  Play,
  Redo2,
  Undo2,
  Volume2,
  VolumeX,
  WholeWord,
} from "lucide-react";
import { useEffect, useState } from "react";
import { clipLength, timecode } from "~/lib/format";
import { cn } from "~/lib/utils";
import { EditTimeline } from "./edit-timeline";
import { useClock, type EditSession } from "./use-edit-session";

/**
 * The light editor's stage: the video the clip was cut from (16:9, uncropped, no captions)
 * with a YouTube-style timeline under it and the transport. It opens paused at the clip's
 * start and plays freely, through the clip's ends into what comes before and after.
 * Hear start plays from 2 s before the start; Hear end from 5 s before the end to 3 s past
 * it. Keys (clip-viewer.tsx): Space, arrows, I and O, S and E.
 */
export function EditPlayer({
  session,
  muted,
  onMute,
}: {
  session: EditSession;
  muted: boolean;
  onMute: () => void;
}) {
  const { data, range, video, wordMode, setWordMode } = session;
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  // Every frame while it plays: the playhead, and Hear end's stop.
  const { playing, onFrame } = session;
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const v = video.current;
      if (v) onFrame(v.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, onFrame, video]);

  if (!data || !range) return null;
  const opensAt = range.start;

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="relative aspect-video w-full overflow-hidden bg-black sm:rounded-xl">
        <video
          ref={video}
          src={`/api/media/${session.jobId}/source#t=${opensAt.toFixed(2)}`}
          playsInline
          preload="auto"
          muted={muted}
          aria-label={`The video clip ${session.number} was cut from`}
          onLoadedMetadata={(e) => {
            // Opens paused at the clip's start.
            e.currentTarget.currentTime = opensAt;
            session.clock.set(opensAt);
            setLoaded(true);
          }}
          onTimeUpdate={(e) => session.clock.set(e.currentTarget.currentTime)}
          onSeeked={(e) => session.clock.set(e.currentTarget.currentTime)}
          onPlay={() => session.setPlaying(true)}
          onPause={() => {
            session.setPlaying(false);
            session.setHearing(null);
          }}
          onError={() => setFailed(true)}
          onClick={session.toggle}
          className="size-full cursor-pointer object-contain"
        />
        {failed ? (
          <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-white/80">
            The video can&apos;t be played here.
          </p>
        ) : (
          !session.playing &&
          loaded && (
            <button
              type="button"
              aria-label="Play"
              onClick={session.toggle}
              className="pop-in absolute top-1/2 left-1/2 inline-flex size-14 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white"
            >
              <Play className="ml-1 size-6" aria-hidden />
            </button>
          )
        )}
        <CutBadge session={session} />
      </div>

      <EditTimeline session={session} />

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-sm text-white/85 sm:px-0">
        <button
          type="button"
          aria-label={session.playing ? "Pause" : "Play"}
          onClick={session.toggle}
          className="press inline-flex size-10 shrink-0 items-center justify-center rounded-full hover:bg-white/15 pointer-coarse:size-11"
        >
          {session.playing ? (
            <Pause className="size-5" aria-hidden />
          ) : (
            <Play className="size-5" aria-hidden />
          )}
        </button>
        <Readout session={session} />
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={session.hearStart}
            title="Hear start (S)"
            className="press inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-sm font-medium hover:bg-white/15 pointer-coarse:h-11"
          >
            <Undo2 className="size-4" aria-hidden />
            Hear start
          </button>
          <button
            type="button"
            onClick={session.hearEnd}
            title="Hear end (E)"
            className="press inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-sm font-medium hover:bg-white/15 pointer-coarse:h-11"
          >
            Hear end
            <Redo2 className="size-4" aria-hidden />
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={wordMode}
            onClick={() => setWordMode(!wordMode)}
            title="Snap the ends to single words (or hold Alt while dragging)"
            className={cn(
              "press inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-sm font-medium pointer-coarse:h-11",
              wordMode ? "bg-tally text-tally-ink" : "hover:bg-white/15",
            )}
          >
            <WholeWord className="size-4" aria-hidden />
            Words
          </button>
          <button
            type="button"
            aria-label={muted ? "Turn sound on" : "Mute"}
            onClick={onMute}
            className="press inline-flex size-10 items-center justify-center rounded-full hover:bg-white/15 pointer-coarse:size-11"
          >
            {muted ? (
              <VolumeX className="size-5" aria-hidden />
            ) : (
              <Volume2 className="size-5" aria-hidden />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

/** "12:31 / clip 0:27 of 1:12": the video's time, then the clip's own. */
function Readout({ session }: { session: EditSession }) {
  const range = session.range!;
  // Tenths are enough: the readout changes 10 times a second at most.
  const t = useClock(session.clock, (t) => Math.floor(t * 10) / 10);
  const length = range.end - range.start;
  const into = t - range.start;
  // The readout is in tenths: within 0.15 s of an end counts as on it.
  return (
    <span className="tabular min-w-0 text-xs sm:text-sm">
      {timecode(t)}
      <span className="text-white/55">
        {" / "}
        {into < -0.15
          ? `${clipLength(-into)} before the clip`
          : into > length + 0.15
            ? `${clipLength(into - length)} after the clip`
            : `clip ${timecode(Math.min(Math.max(into, 0), length))} of ${clipLength(length)}`}
      </span>
    </span>
  );
}

/** During Hear end: where the cut is, then that what plays now is past it. */
function CutBadge({ session }: { session: EditSession }) {
  const { hearing } = session;
  const past = useClock(session.clock, (t) =>
    hearing ? t >= hearing.cut : false,
  );
  if (!hearing) return null;
  return (
    <span
      role="status"
      className={cn(
        "absolute top-3 left-3 rounded-full px-2.5 py-1 text-xs font-medium",
        past ? "bg-black/70 text-white" : "bg-tally text-tally-ink",
      )}
    >
      {past ? "After the cut: not in the clip" : "The clip ends here soon"}
    </span>
  );
}
