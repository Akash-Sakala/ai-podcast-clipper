"use client";

import {
  Clapperboard,
  Loader2,
  Play,
  RotateCcw,
  Scissors,
  Undo2,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { clipLength, timecode } from "~/lib/format";
import type { ClipRange } from "~/lib/job-types";
import { lengthState } from "~/lib/snap";
import { cn } from "~/lib/utils";
import { Segmented } from "../ui/segmented";
import { useClock, type EditSession, type Word } from "./use-edit-session";

export type { ViewerEdit } from "./use-edit-session";

/** A clip with more sentences than this shows its first and last few, the rest folded. */
const FOLD_OVER = 8;
const FOLD_KEEP = 3;
/** The list follows the playhead unless you scrolled it yourself this recently. */
const OWN_SCROLL_MS = 3000;
const MAX_WORD_CHARS = 40;

const overlaps = (s: { start: number; end: number }, r: ClipRange) =>
  s.end > r.start + 0.01 && s.start < r.end - 0.01;

/**
 * The Edit tab of the clip viewer, beside the player (edit-player.tsx): the clip's length
 * and whether it has changes not rendered yet, its sentences (amber bar; the one playing
 * marked and kept in view) or its caption words, and Render this clip, Reset and Undo.
 * Clicking a sentence outside the clip extends it to there; one inside moves the nearer
 * end to it. Clicking a caption word fixes it in the transcript.
 */
export function EditPanel({ session }: { session: EditSession }) {
  const { data, range, error } = session;
  const [view, setView] = useState<"sentences" | "captions">("sentences");
  const [notice, setNotice] = useState<string | null>(null);

  if (error)
    return (
      <p className="text-muted-foreground text-sm leading-relaxed">
        Couldn&apos;t load the clip&apos;s sentences: {error}
      </p>
    );
  if (!data || !range)
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Loading the sentences
      </p>
    );

  const length = range.end - range.start;
  const wasLength = data.range.end - data.range.start;
  const tone = lengthState(length, data.limits);
  const { blocker, locked, rendering, renderingOther, busy, changed } = session;
  const canRender =
    session.hasDraft && !locked && (tone === "ok" || tone === "limit");

  return (
    <section aria-label={`Edit clip ${session.number}`} className="space-y-3">
      <div className="space-y-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-sm">
            <span
              className={cn(
                "tabular font-semibold",
                tone !== "ok" && "text-destructive",
              )}
            >
              {clipLength(length)}
            </span>
            {changed && (
              <span className="text-muted-foreground tabular">
                {" "}
                (was {clipLength(wasLength)})
              </span>
            )}
          </p>
          <span className="text-muted-foreground tabular text-xs">
            {timecode(range.start)} to {timecode(range.end)}
          </span>
        </div>
        {session.hasDraft && !rendering && (
          <p className="text-tally inline-flex items-center gap-1.5 text-xs font-medium">
            <Scissors className="size-3.5" aria-hidden />
            Draft · not rendered yet
          </p>
        )}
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
          Other clips are rendering. Edit this one when they&apos;re done.
        </p>
      ) : blocker ? (
        <p className="bg-muted rounded-lg px-3 py-2 text-sm leading-snug">
          {blocker}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {data.preview
            ? "Drag the amber handles, or click a sentence to start or end the clip there."
            : "Click a sentence to start or end the clip there."}
        </p>
      )}

      <Segmented
        label="Edit"
        value={view}
        options={[
          ["sentences", "Sentences"],
          ["captions", "Captions"],
        ]}
        onChange={setView}
      />

      {view === "sentences" ? (
        <SentenceList session={session} onNotice={setNotice} />
      ) : (
        <CaptionWords session={session} />
      )}

      {(notice ?? (tone === "short" || tone === "long")) && (
        <p role="alert" className="text-destructive text-xs leading-relaxed">
          {notice ??
            (tone === "short"
              ? `Too short: a clip runs at least ${clipLength(data.limits.min)}.`
              : `Too long: a clip runs at most ${clipLength(data.limits.max)}.`)}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {session.hasDraft && (
          <button
            type="button"
            disabled={!canRender}
            onClick={() => void session.render()}
            className="bg-foreground text-background hover:bg-foreground/85 press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
          >
            {busy === "render" ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Clapperboard className="size-4" aria-hidden />
            )}
            Render this clip
          </button>
        )}
        {changed && (
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              setNotice(null);
              void session.reset();
            }}
            className="text-muted-foreground hover:text-foreground hover:bg-accent press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
          >
            <RotateCcw className="size-4" aria-hidden />
            Reset
          </button>
        )}
        {data.original && !session.hasDraft && (
          <button
            type="button"
            disabled={locked}
            onClick={() => void session.undo()}
            className="text-muted-foreground hover:text-foreground hover:bg-accent press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50 pointer-coarse:h-11"
          >
            {busy === "undo" ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Undo2 className="size-4" aria-hidden />
            )}
            Undo edit
          </button>
        )}
      </div>
      {data.original && !session.hasDraft && !locked && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Undo edit renders the clip again from {timecode(data.original.start)}{" "}
          to {timecode(data.original.end)}, as it was first cut.
        </p>
      )}
      {session.hasDraft && !locked && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Changes are kept until you render them, even if you close the app.
          Render several edited clips at once from the clips page.
        </p>
      )}
    </section>
  );
}

/** The sentences around the clip; the one under the playhead is marked and kept in view. */
function SentenceList({
  session,
  onNotice,
}: {
  session: EditSession;
  onNotice: (text: string | null) => void;
}) {
  const data = session.data!;
  const range = session.range!;
  const { sentences, limits } = data;
  const [unfolded, setUnfolded] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const ownScroll = useRef(0);
  const reduce = useReducedMotion();
  const { locked } = session;

  // The sentence under the playhead (re-renders only when it changes).
  const current = useClock(session.clock, (t) => {
    let found = -1;
    for (let i = 0; i < sentences.length; i++) {
      if (sentences[i]!.start <= t + 0.01) found = i;
      else break;
    }
    return found >= 0 && t <= sentences[found]!.end + 1.5 ? found : -1;
  });

  // While it plays, the list keeps that sentence in view, unless you just scrolled it.
  useEffect(() => {
    if (!session.playing || current < 0) return;
    if (Date.now() - ownScroll.current < OWN_SCROLL_MS) return;
    list.current
      ?.querySelector(`[data-sentence="${current}"]`)
      ?.scrollIntoView({
        block: "nearest",
        behavior: reduce ? "auto" : "smooth",
      });
  }, [current, session.playing, reduce]);

  const inside = sentences.map((s) => overlaps(s, range));
  const first = inside.indexOf(true);
  const last = inside.lastIndexOf(true);
  const from = Math.max(0, (first < 0 ? 0 : first) - session.before);
  const to = Math.min(
    sentences.length - 1,
    (last < 0 ? 0 : last) + session.after,
  );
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

  const choose = (i: number) => {
    const s = sentences[i]!;
    session.seek(s.start);
    if (locked) return;
    let next: ClipRange;
    if (s.end <= range.start + 0.01) next = { ...range, start: s.start };
    else if (s.start >= range.end - 0.01) next = { ...range, end: s.end };
    else if (s.start - range.start <= range.end - s.end)
      next = { ...range, start: s.start };
    else next = { ...range, end: s.end };
    const tone = lengthState(next.end - next.start, limits);
    if (tone === "short" || tone === "long") {
      onNotice(
        `That would make the clip ${clipLength(next.end - next.start)}: a clip runs ${clipLength(limits.min)} to ${clipLength(limits.max)}.`,
      );
      return;
    }
    onNotice(null);
    session.setRange(next);
  };
  const hint = (i: number) => {
    const s = sentences[i]!;
    if (s.end <= range.start + 0.01) return "Start here";
    if (s.start >= range.end - 0.01) return "End here";
    if (i === first || i === last) return null;
    return s.start - range.start <= range.end - s.end
      ? "Start here"
      : "End here";
  };
  const more =
    "text-muted-foreground hover:text-foreground press inline-flex min-h-8 items-center rounded-md px-2 text-xs font-medium pointer-coarse:min-h-11";
  const userScrolled = () => {
    ownScroll.current = Date.now();
  };

  return (
    <div onWheel={userScrolled} onTouchMove={userScrolled}>
      {from > 0 && (
        <button
          type="button"
          className={more}
          onClick={() => session.showMore("start")}
        >
          Show earlier
        </button>
      )}
      <ol ref={list} className="space-y-0.5">
        {rows.map((row) => {
          if (row === "fold") {
            const hidden = fold!.to - fold!.from + 1;
            return (
              <li key="fold" className="flex">
                <span aria-hidden className="bg-tally mx-2 w-1 rounded-full" />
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
          const isIn = inside[i]!;
          const label = hint(i);
          const playing = i === current;
          return (
            <li key={i} data-sentence={i}>
              <button
                type="button"
                onClick={() => choose(i)}
                aria-current={playing ? "true" : undefined}
                className={cn(
                  "group/row press relative flex w-full items-stretch gap-2.5 rounded-md px-2 py-1.5 text-left text-sm leading-snug pointer-coarse:min-h-11",
                  "hover:bg-accent",
                  playing && "bg-accent/60",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "w-1 shrink-0 rounded-full",
                    isIn ? "bg-tally" : "bg-border",
                  )}
                />
                <span
                  className={cn(
                    "line-clamp-4 flex-1",
                    isIn ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  <span className="sr-only">
                    {isIn ? "In the clip: " : "Not in the clip: "}
                  </span>
                  {playing && (
                    <Play
                      className="text-tally mr-1 inline size-3 -translate-y-px fill-current"
                      aria-label="Playing"
                    />
                  )}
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
          onClick={() => session.showMore("end")}
        >
          Show later
        </button>
      )}
    </div>
  );
}

/**
 * The clip's words as its captions will show them. Click one to fix it: Enter saves, Escape
 * cancels. A fixed word is underlined with dots; hovering it shows the word it replaced and
 * Restore.
 */
function CaptionWords({ session }: { session: EditSession }) {
  const data = session.data!;
  const range = session.range!;
  const [editing, setEditing] = useState<number | null>(null);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const words = data.words.filter(
    (w) => w.start >= range.start - 0.01 && w.end <= range.end + 0.01,
  );
  const { locked } = session;

  const save = async (word: Word) => {
    const text = value.replace(/\s+/g, " ").trim();
    if (!text || text === word.text) return setEditing(null);
    setSaving(true);
    const ok = await session.fixWord(word.i, { text });
    setSaving(false);
    if (ok) setEditing(null);
  };

  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs leading-relaxed">
        Fixes go into the transcript, so other clips and re-ranks use them too.
        Render to see them in the clip.
      </p>
      <p className="text-sm leading-7">
        {words.map((word) =>
          editing === word.i ? (
            <input
              key={word.i}
              ref={(el) => {
                if (el && document.activeElement !== el) el.focus();
              }}
              value={value}
              maxLength={MAX_WORD_CHARS}
              disabled={saving}
              aria-label={`Fix the word "${word.text}"`}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save(word);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation(); // the viewer stays open
                  setEditing(null);
                }
              }}
              onBlur={() => {
                if (!saving) setEditing(null);
              }}
              style={{ width: `${Math.max(value.length, 3) + 2}ch` }}
              className="bg-background border-tally mx-0.5 inline-block h-7 rounded-md border px-1.5 align-baseline text-sm outline-none"
            />
          ) : (
            <span key={word.i} className="group/word relative inline-block">
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  setValue(word.text);
                  setEditing(word.i);
                }}
                className={cn(
                  "hover:bg-accent rounded px-0.5 disabled:cursor-default",
                  word.was &&
                    "decoration-tally underline decoration-dotted decoration-2 underline-offset-4",
                )}
              >
                {word.text}
              </button>{" "}
              {word.was !== undefined && (
                <span className="bg-popover text-popover-foreground absolute bottom-full left-0 z-10 mb-1 hidden w-max items-center gap-2 rounded-md border px-2 py-1 text-xs shadow-md group-focus-within/word:flex group-hover/word:flex">
                  Was &ldquo;{word.was}&rdquo;
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() =>
                      void session.fixWord(word.i, { restore: true })
                    }
                    className="text-tally font-medium hover:underline"
                  >
                    Restore
                  </button>
                </span>
              )}
            </span>
          ),
        )}
      </p>
    </div>
  );
}
