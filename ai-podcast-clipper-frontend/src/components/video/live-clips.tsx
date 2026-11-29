"use client";

import { m } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ClipDetail, ProgressStage } from "~/lib/job-types";
import { duration, ease } from "~/lib/motion";
import { cn } from "~/lib/utils";
import { ClipCard } from "../clip-card";
import { PendingClip } from "./pending-clip";

const GRID = "grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 lg:grid-cols-5";

/**
 * Shimmering clip places while a run (a first run or a re-rank) is still finding its
 * moments: the same frames LiveClips fills in once the ranking is known. Five on a
 * desktop, fewer on narrow screens.
 */
export function ClipPlaces() {
  return (
    <div className={GRID}>
      {Array.from({ length: 5 }, (_, i) => (
        <div
          key={i}
          aria-hidden
          className={cn(
            "bg-muted shimmer aspect-[9/16] rounded-lg",
            i > 1 && "hidden sm:block",
            i > 2 && "sm:hidden lg:block",
          )}
        />
      ))}
    </div>
  );
}

type Item = { name: string; rank: number; plan: ClipDetail | null };

/**
 * The clips of a running run (a first run, or a re-rank's new set): one place per clip
 * from the moment the ranking is known (plannedClips), each showing its rank, title and
 * what is happening to it, and turning into the playable clip when it is saved. Clips saved while the page is open
 * fade in and their frame lights up once; screen readers hear "Clip 2 ready: <title>".
 * Older runners don't publish plannedClips: then the places have no titles.
 */
export function LiveClips({
  jobId,
  saved,
  planned,
  total,
  stage,
  versionOf,
  replayWeight,
  set,
}: {
  jobId: string;
  saved: ClipDetail[];
  planned: ClipDetail[] | null;
  /** How many clips are being rendered (progress.total), for runs without plannedClips. */
  total: number;
  stage: ProgressStage | "queued";
  versionOf: (clip: string) => string;
  replayWeight?: number;
  /** "new": a re-rank's new set (saved into clips_new/). */
  set?: "new";
}) {
  const savedByName = useMemo(
    () => new Map(saved.map((d) => [d.name, d])),
    [saved],
  );
  // Clips already saved when the page opened don't light up; later ones do.
  const [initial] = useState(() => new Set(saved.map((d) => d.name)));

  const items: Item[] = useMemo(() => {
    if (planned?.length) {
      const names = new Set(planned.map((p) => p.name));
      return [
        ...planned.map((p) => ({ name: p.name, rank: p.rank, plan: p })),
        ...saved
          .filter((d) => !names.has(d.name))
          .map((d) => ({ name: d.name, rank: d.rank, plan: d })),
      ].sort((a, b) => a.rank - b.rank);
    }
    const waiting = Math.max(0, total - saved.length);
    return [
      ...saved.map((d) => ({ name: d.name, rank: d.rank, plan: d })),
      ...Array.from({ length: waiting }, (_, i) => ({
        name: `pending-${i}`,
        rank: saved.length + i + 1,
        plan: null,
      })),
    ];
  }, [planned, saved, total]);

  const [announcement, setAnnouncement] = useState("");
  const announced = useRef(new Set(initial));
  useEffect(() => {
    for (const d of saved) {
      if (announced.current.has(d.name)) continue;
      announced.current.add(d.name);
      setAnnouncement(`Clip ${d.rank} ready${d.title ? `: ${d.title}` : ""}.`);
    }
  }, [saved]);

  const state =
    stage === "rendering"
      ? "Rendering"
      : stage === "saving"
        ? "Saving"
        : "Up next";

  return (
    <>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <div className={GRID}>
        {items.map((item) => {
          const detail = savedByName.get(item.name);
          const fresh = !!detail && !initial.has(item.name);
          return (
            <m.div
              key={`${set ?? "main"}-${item.name}`}
              layout="position"
              transition={{ duration: duration.emphasis, ease: ease.move }}
            >
              {detail ? (
                <m.div
                  initial={fresh ? { opacity: 0, scale: 0.97 } : false}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ duration: duration.enter, ease: ease.enter }}
                >
                  <ClipCard
                    jobId={jobId}
                    clip={item.name}
                    version={versionOf(item.name)}
                    detail={detail}
                    replayWeight={replayWeight}
                    arrived={fresh}
                    set={set}
                  />
                </m.div>
              ) : (
                <PendingClip
                  detail={item.plan}
                  rank={item.rank}
                  state={state}
                />
              )}
            </m.div>
          );
        })}
      </div>
    </>
  );
}
