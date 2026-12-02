"use client";

import { useRef, useState } from "react";
import { clipLength, timecode } from "~/lib/format";
import type { ClipRange } from "~/lib/job-types";
import { allowed, lengthState } from "~/lib/snap";
import { cn } from "~/lib/utils";
import { useClock, type EditSession } from "./use-edit-session";

/** A handle dragged this close to the timeline's edge makes it grow. */
const EDGE_S = 2;
/** At most one growth step per this long while a handle is held near the edge. */
const GROW_EVERY_MS = 500;

/** Keeps the pointer's moves coming to this element while it is held (ends outside it too). */
function capture(e: React.PointerEvent<Element>) {
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    // the pointer is already gone: nothing to follow
  }
}

type Drag = { edge: "start" | "end"; t: number; alt: boolean } | null;

/**
 * The light editor's timeline (YouTube-style): the clip plus some context either side. The
 * clip's range is amber with a handle at each end; the range the run first picked is a
 * thin outline once the clip was edited. A handle follows the pointer and snaps on release
 * to the nearest sentence start (or end), or word with Alt held or Words on, never making
 * the clip shorter than 30 s or longer than 2:05. Tab focuses a handle; arrows move it one
 * sentence (one word with Alt or Words). Clicking or dragging elsewhere on the bar seeks.
 */
export function EditTimeline({ session }: { session: EditSession }) {
  const { range, win, data, limits, locked } = session;
  const bar = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag>(null);
  const [hover, setHover] = useState<number | null>(null);
  const scrubbing = useRef(false);
  const grewAt = useRef(0);

  if (!range || !win || !data) return null;
  const span = Math.max(1, win.end - win.start);
  const pct = (t: number) =>
    `${(Math.min(Math.max((t - win.start) / span, 0), 1) * 100).toFixed(3)}%`;
  const timeAt = (clientX: number) => {
    const box = bar.current?.getBoundingClientRect();
    if (!box?.width) return win.start;
    const x = Math.min(Math.max(clientX - box.left, 0), box.width);
    return win.start + (x / box.width) * span;
  };

  // While a handle is dragged, the range shown follows the pointer (within the length rule).
  const shown: ClipRange = drag
    ? (() => {
        const [lo, hi] = allowed(range, limits, drag.edge);
        const t = Math.min(Math.max(drag.t, lo), hi);
        return drag.edge === "start"
          ? { ...range, start: t }
          : { ...range, end: t };
      })()
    : range;
  const length = shown.end - shown.start;
  const lengthTone = lengthState(length, limits);
  const original =
    data.original ??
    (Math.abs(data.range.start - range.start) > 0.05 ||
    Math.abs(data.range.end - range.end) > 0.05
      ? data.range
      : null);

  const onHandleDown = (edge: "start" | "end") => (e: React.PointerEvent) => {
    if (locked) return;
    e.stopPropagation();
    e.preventDefault();
    capture(e);
    setDrag({
      edge,
      t: edge === "start" ? range.start : range.end,
      alt: e.altKey,
    });
  };
  const onHandleMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const t = timeAt(e.clientX);
    setDrag({ ...drag, t, alt: e.altKey });
    // Near an edge of the timeline: it grows that way.
    const now = Date.now();
    if (now - grewAt.current > GROW_EVERY_MS) {
      if (t - win.start < EDGE_S && win.start > 0) {
        grewAt.current = now;
        session.grow("start");
      } else if (win.end - t < EDGE_S) {
        grewAt.current = now;
        session.grow("end");
      }
    }
  };
  const onHandleUp = (e: React.PointerEvent) => {
    if (!drag) return;
    session.moveEdge(drag.edge, drag.t, drag.alt || e.altKey);
    setDrag(null);
  };
  const onHandleKey = (edge: "start" | "end") => (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); // also keeps Alt+arrow from going Back or Forward
    e.stopPropagation();
    if (locked) return;
    session.nudgeEdge(edge, e.key === "ArrowLeft" ? -1 : 1, e.altKey);
  };

  const handle = (edge: "start" | "end") => {
    const at = edge === "start" ? shown.start : shown.end;
    return (
      <div
        role="slider"
        tabIndex={locked ? -1 : 0}
        aria-label={edge === "start" ? "Clip start" : "Clip end"}
        aria-valuemin={Math.floor(win.start)}
        aria-valuemax={Math.ceil(win.end)}
        aria-valuenow={Math.round(at)}
        aria-valuetext={timecode(at)}
        aria-disabled={locked}
        onPointerDown={onHandleDown(edge)}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={onHandleKey(edge)}
        style={{ left: pct(at) }}
        className={cn(
          "group/handle absolute top-0 bottom-0 z-20 flex w-6 -translate-x-1/2 touch-none items-center justify-center outline-none pointer-coarse:w-11",
          locked ? "cursor-default" : "cursor-ew-resize",
        )}
      >
        <span
          className={cn(
            "bg-tally h-8 w-2 rounded-sm shadow-[0_0_0_2px_rgba(0,0,0,0.6)] transition-transform group-focus-visible/handle:ring-2 group-focus-visible/handle:ring-white",
            drag?.edge === edge && "scale-x-125",
            locked && "opacity-60",
          )}
        />
        {drag?.edge === edge && (
          <span
            className={cn(
              "tabular pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded-md px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap shadow",
              lengthTone === "ok"
                ? "bg-white text-black"
                : "bg-destructive text-white",
            )}
          >
            {clipLength(length)}
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="w-full px-3 select-none sm:px-0">
      <div
        ref={bar}
        className="relative h-10 cursor-pointer touch-none pointer-coarse:h-12"
        onPointerDown={(e) => {
          scrubbing.current = true;
          capture(e);
          session.seek(timeAt(e.clientX));
        }}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") setHover(timeAt(e.clientX));
          if (scrubbing.current) session.seek(timeAt(e.clientX));
        }}
        onPointerUp={() => {
          scrubbing.current = false;
        }}
        onPointerLeave={() => setHover(null)}
      >
        {/* The context, dim. */}
        <div className="bg-muted absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full" />
        {/* The range the run picked, as an outline, once the clip is edited. */}
        {original && (
          <div
            aria-hidden
            style={{
              left: pct(original.start),
              width: `calc(${pct(original.end)} - ${pct(original.start)})`,
            }}
            className="absolute top-1/2 h-4 -translate-y-1/2 rounded-sm border border-white/55"
          />
        )}
        {/* The clip. */}
        <div
          aria-hidden
          style={{
            left: pct(shown.start),
            width: `calc(${pct(shown.end)} - ${pct(shown.start)})`,
          }}
          className="bg-tally absolute top-1/2 h-2 -translate-y-1/2"
        />
        {session.hearing && (
          <div
            aria-hidden
            style={{ left: pct(session.hearing.cut) }}
            className="absolute -top-1 -bottom-1 w-px -translate-x-1/2 bg-white"
          />
        )}
        <Playhead session={session} pct={pct} />
        {handle("start")}
        {handle("end")}
        {hover != null && !drag && (
          <span
            style={{ left: pct(hover) }}
            className="tabular pointer-events-none absolute -top-7 -translate-x-1/2 rounded-md bg-white px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-black shadow"
          >
            {timecode(hover)}
          </span>
        )}
      </div>
      <div className="tabular flex justify-between text-xs text-white/55">
        <span>{timecode(win.start)}</span>
        <span
          className={cn(
            lengthTone === "ok" ? "text-white/70" : "text-destructive",
            "font-medium",
          )}
        >
          Clip {clipLength(length)}
        </span>
        <span>{timecode(win.end)}</span>
      </div>
    </div>
  );
}

/** The playhead: moves every frame without re-rendering the timeline. */
function Playhead({
  session,
  pct,
}: {
  session: EditSession;
  pct: (t: number) => string;
}) {
  const left = useClock(session.clock, (t) => pct(t));
  return (
    <div
      aria-hidden
      style={{ left }}
      className="pointer-events-none absolute top-1 bottom-1 z-10 w-0.5 -translate-x-1/2 rounded-full bg-white"
    >
      <span className="absolute -top-1 left-1/2 size-3 -translate-x-1/2 rounded-full bg-white" />
    </div>
  );
}
