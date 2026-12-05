"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { statusSentence } from "~/lib/request-error";
import { jobsChanged } from "~/lib/job-sync";
import {
  clipNumber,
  type ClipDetail,
  type ClipDraft,
  type ClipRange,
  type SnapMode,
} from "~/lib/job-types";
import {
  allowed,
  sameRange,
  sameTime,
  snapEnd,
  snapStart,
  step,
  type Boundaries,
  type Limits,
} from "~/lib/snap";

/** The light editor's hooks into the video page (video-page.tsx passes them on). */
export type ViewerEdit = {
  /** Why no clip of this video can be edited now, or null when they can. */
  blocked: string | null;
  /** The clips being rendered again right now. */
  rendering: string[];
  /** Starts rendering clips' drafts, or one clip back over its original range. */
  render: (
    body: { clips: string[] } | { clip: string; undo: true },
  ) => Promise<boolean>;
};

export type Sentence = { start: number; end: number; text: string };
/** A word around the clip; `was`: the word the transcript had before a caption fix. */
export type Word = {
  i: number;
  start: number;
  end: number;
  text: string;
  was?: string;
};

/** What the sentences route answers (app/api/jobs/[jobId]/clips/[clip]/sentences). */
export type EditData = {
  sentences: Sentence[];
  words: Word[];
  window: ClipRange;
  /** The clip's range as rendered, unpadded. */
  range: ClipRange;
  original: ClipRange | null;
  draft: ClipDraft | null;
  limits: Limits;
  duration: number;
  /** The source video is on this laptop: the player can show it. */
  preview: boolean;
  downloads: boolean;
  blocker: string | null;
};

/** Context shown on the timeline either side of the clip at first. */
const CONTEXT_S = 30;
/** Sentences listed before and after the clip at first, and added per "Show more". */
export const AROUND = 3;
export const MORE = 5;
/** The timeline grows by this much when a handle is dragged near its edge. */
const GROW_S = 20;
/** Saving a moved range waits this long for the next move. */
const SAVE_AFTER_MS = 500;

/** The playhead's time, outside React state: the player sets it many times a second. */
export type Clock = {
  now: () => number;
  set: (t: number) => void;
  subscribe: (listener: () => void) => () => void;
};

function createClock(): Clock {
  let t = 0;
  const listeners = new Set<() => void>();
  return {
    now: () => t,
    set(next) {
      if (next === t) return;
      t = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** A value derived from the playhead; the component re-renders only when it changes. */
export function useClock<T extends string | number | boolean | null>(
  clock: Clock,
  select: (t: number) => T,
): T {
  return useSyncExternalStore(
    clock.subscribe,
    () => select(clock.now()),
    () => select(0),
  );
}

/** Where on the timeline "Hear end" stops, and the cut it plays across. */
type Hearing = { stopAt: number; cut: number } | null;

const clipPath = (jobId: string, clip: string) =>
  `/api/jobs/${jobId}/clips/${clip.replace(/\.mp4$/, "")}`;

async function send(url: string, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json" },
  });
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
  } & Record<string, unknown>;
  if (!response.ok)
    throw new Error(body.error ?? statusSentence(response.status));
  return body;
}

/**
 * One clip's light-editor session, shared by the viewer's stage (player and timeline) and
 * its side panel (sentence list, captions, buttons): the clip's sentences and words, the
 * range being edited (its draft's, else its own), saving that range as a draft, the
 * player, and rendering. Loads only while `on`.
 */
export function useEditSession({
  jobId,
  clip,
  detail,
  edit,
  on,
}: {
  jobId: string;
  clip: string;
  detail?: ClipDetail;
  edit: ViewerEdit | null;
  on: boolean;
}) {
  const [data, setData] = useState<EditData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [range, setRangeState] = useState<ClipRange | null>(null);
  const [win, setWin] = useState<ClipRange | null>(null);
  const [captions, setCaptions] = useState(false);
  const [wordMode, setWordMode] = useState(false);
  const [before, setBefore] = useState(AROUND);
  const [after, setAfter] = useState(AROUND);
  const [playing, setPlaying] = useState(false);
  const [hearing, setHearing] = useState<Hearing>(null);
  const [busy, setBusy] = useState<"render" | "undo" | "reset" | null>(null);
  const [clock] = useState(createClock);
  const video = useRef<HTMLVideoElement>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingSave = useRef<(() => Promise<void>) | null>(null);

  const rendering = edit?.rendering.includes(clip) ?? false;
  const renderingOther = !!edit?.rendering.length && !rendering;
  const renderKey = edit?.rendering.join(",") ?? "";

  // The clip's data, read again when its range changes (a render that just finished) or a
  // render starts or ends.
  const startS = detail?.start;
  const endS = detail?.end;
  const [loadKey, setLoadKey] = useState(0);
  useEffect(() => {
    if (!on) return;
    const controller = new AbortController();
    fetch(`${clipPath(jobId, clip)}/sentences`, { signal: controller.signal })
      .then(async (response) => {
        const body = (await response.json()) as EditData & { error?: string };
        if (!response.ok)
          throw new Error(body.error ?? statusSentence(response.status));
        const draft = body.draft;
        const start =
          draft?.start != null && draft.end != null
            ? { start: draft.start, end: draft.end }
            : body.range;
        setData(body);
        setError(null);
        setRangeState(start);
        setCaptions(!!draft?.captions);
        setWordMode(draft?.snap === "word");
        setWin(
          clampWindow(
            {
              start: Math.min(start.start, body.range.start) - CONTEXT_S,
              end: Math.max(start.end, body.range.end) + CONTEXT_S,
            },
            body,
          ),
        );
        setBefore(AROUND);
        setAfter(AROUND);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setData(null);
        setError((e as Error).message);
      });
    return () => controller.abort();
  }, [jobId, clip, startS, endS, renderKey, on, loadKey]);

  const boundaries = useMemo(() => {
    const sentences: Boundaries = {
      starts: (data?.sentences ?? []).map((s) => s.start),
      ends: (data?.sentences ?? []).map((s) => s.end),
    };
    const words: Boundaries = {
      starts: (data?.words ?? []).map((w) => w.start),
      ends: (data?.words ?? []).map((w) => w.end),
    };
    return { sentences, words };
  }, [data]);

  /** A saved range snaps to sentences when both its ends are sentence boundaries. */
  const snapOf = useCallback(
    (r: ClipRange): SnapMode =>
      boundaries.sentences.starts.some((s) => sameTime(s, r.start)) &&
      boundaries.sentences.ends.some((e) => sameTime(e, r.end))
        ? "sentence"
        : "word",
    [boundaries],
  );

  // Saving: the range as a draft (or, back at the rendered range, the draft's range gone).
  const flushSave = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    const save = pendingSave.current;
    pendingSave.current = null;
    if (save) await save();
  }, []);
  // A pending save still goes out when the clip changes or the viewer closes.
  useEffect(
    () => () => {
      void flushSave();
    },
    [clip, flushSave],
  );

  const blocker = data?.blocker ?? edit?.blocked ?? null;
  const locked = !!blocker || rendering || renderingOther || busy !== null;

  const setRange = useCallback(
    (next: ClipRange) => {
      if (!data || locked) return;
      setRangeState(next);
      window.clearTimeout(saveTimer.current);
      const rendered = data.range;
      const base = clipPath(jobId, clip);
      pendingSave.current = async () => {
        try {
          if (sameRange(next, rendered))
            await send(`${base}/draft`, { method: "DELETE" });
          else
            await send(`${base}/draft`, {
              method: "PUT",
              body: JSON.stringify({ ...next, snap: snapOf(next) }),
            });
          void jobsChanged(jobId);
        } catch (e) {
          toast.error("Couldn't save the change", {
            description: (e as Error).message,
          });
        }
      };
      saveTimer.current = window.setTimeout(
        () => void flushSave(),
        SAVE_AFTER_MS,
      );
    },
    [data, locked, jobId, clip, snapOf, flushSave],
  );

  // --- The player ----------------------------------------------------------------

  const duration = data?.duration ?? 0;
  const seek = useCallback(
    (t: number) => {
      const v = video.current;
      const at = Math.max(0, Math.min(t, duration || t));
      setHearing(null);
      if (v) v.currentTime = at;
      clock.set(at);
    },
    [clock, duration],
  );
  const play = useCallback(() => {
    void video.current?.play().catch(() => undefined);
  }, []);
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) play();
    else {
      v.pause();
      setHearing(null);
    }
  }, [play]);
  const hearStart = useCallback(() => {
    if (!range) return;
    seek(range.start - 2);
    play();
  }, [range, seek, play]);
  const hearEnd = useCallback(() => {
    if (!range) return;
    seek(range.end - 5);
    setHearing({ stopAt: range.end + 3, cut: range.end });
    play();
  }, [range, seek, play]);
  /** Called by the player on every frame while it plays: Hear end stops 3 s past the cut. */
  const onFrame = useCallback(
    (t: number) => {
      clock.set(t);
      if (hearing && t >= hearing.stopAt) {
        video.current?.pause();
        setHearing(null);
      }
    },
    [clock, hearing],
  );

  // --- Moving the ends -------------------------------------------------------------

  const limits = useMemo(
    () => data?.limits ?? { min: 30, max: 120, grace: 5 },
    [data],
  );

  /** One end moved to `t`, snapped (sentence, or word with Alt or Words on). */
  const moveEdge = useCallback(
    (edge: "start" | "end", t: number, alt = false) => {
      if (!range) return;
      const mode: SnapMode = wordMode || alt ? "word" : "sentence";
      const next =
        edge === "start"
          ? {
              ...range,
              start: snapStart(
                t,
                range,
                limits,
                mode,
                boundaries.sentences,
                boundaries.words,
              ),
            }
          : {
              ...range,
              end: snapEnd(
                t,
                range,
                limits,
                mode,
                boundaries.sentences,
                boundaries.words,
              ),
            };
      if (!sameRange(next, range)) setRange(next);
    },
    [range, limits, boundaries, setRange, wordMode],
  );

  /** One end moved one sentence (or word) left or right (the handles' arrow keys). */
  const nudgeEdge = useCallback(
    (edge: "start" | "end", dir: 1 | -1, alt = false) => {
      if (!range) return;
      const mode: SnapMode = wordMode || alt ? "word" : "sentence";
      const list =
        mode === "word"
          ? edge === "start"
            ? boundaries.words.starts
            : boundaries.words.ends
          : edge === "start"
            ? boundaries.sentences.starts
            : boundaries.sentences.ends;
      const at = edge === "start" ? range.start : range.end;
      const target = step(list, at, dir);
      const [lo, hi] = allowed(range, limits, edge);
      if (target < lo || target > hi || sameTime(target, at)) return;
      setRange(
        edge === "start"
          ? { ...range, start: target }
          : { ...range, end: target },
      );
    },
    [range, limits, boundaries, setRange, wordMode],
  );

  /** I and O: the start (or end) at the playhead. */
  const setAtPlayhead = useCallback(
    (edge: "start" | "end") => moveEdge(edge, clock.now()),
    [moveEdge, clock],
  );

  /** The timeline grows towards one side (a handle dragged near its edge). */
  const grow = useCallback(
    (side: "start" | "end", by = GROW_S) => {
      if (!data) return;
      setWin((w) =>
        w
          ? clampWindow(
              side === "start"
                ? { ...w, start: w.start - by }
                : { ...w, end: w.end + by },
              data,
            )
          : w,
      );
    },
    [data],
  );

  /** "Show earlier" / "Show later" in the list: more sentences, and the timeline follows. */
  const showMore = useCallback(
    (side: "start" | "end") => {
      if (!data || !range) return;
      const first = data.sentences.findIndex((s) => s.end > range.start);
      let last = -1;
      data.sentences.forEach((s, i) => {
        if (s.start < range.end) last = i;
      });
      if (side === "start") {
        const n = before + MORE;
        setBefore(n);
        const s = data.sentences[Math.max(0, first - n)];
        if (s)
          setWin((w) =>
            w
              ? clampWindow({ ...w, start: Math.min(w.start, s.start) }, data)
              : w,
          );
      } else {
        const n = after + MORE;
        setAfter(n);
        const s = data.sentences[Math.min(data.sentences.length - 1, last + n)];
        if (s)
          setWin((w) =>
            w ? clampWindow({ ...w, end: Math.max(w.end, s.end) }, data) : w,
          );
      }
    },
    [data, range, before, after],
  );

  // --- Rendering, Reset, Undo, caption words --------------------------------------

  const number = clipNumber(clip);
  const changed = !!data && !!range && !sameRange(range, data.range);
  const hasDraft = changed || captions;

  const render = useCallback(async () => {
    if (!edit) return;
    setBusy("render");
    await flushSave();
    const ok = await edit.render({ clips: [clip] });
    setBusy(null);
    if (ok)
      toast.success(`Rendering clip ${number} again`, {
        description:
          "About 2 minutes. The current clip stays until the new one is ready.",
      });
  }, [edit, clip, number, flushSave]);

  const undo = useCallback(async () => {
    if (!edit) return;
    setBusy("undo");
    const ok = await edit.render({ clip, undo: true });
    setBusy(null);
    if (ok)
      toast.success(`Clip ${number} goes back to its original range`, {
        description:
          "About 2 minutes. The current clip stays until the new one is ready.",
      });
  }, [edit, clip, number]);

  /** Reset: the range back to the rendered one; a caption mark stays. */
  const reset = useCallback(async () => {
    if (!data) return;
    window.clearTimeout(saveTimer.current);
    pendingSave.current = null;
    setRangeState(data.range);
    setBusy("reset");
    try {
      await send(`${clipPath(jobId, clip)}/draft`, { method: "DELETE" });
      void jobsChanged(jobId);
    } catch (e) {
      toast.error("Couldn't reset the clip", {
        description: (e as Error).message,
      });
    } finally {
      setBusy(null);
    }
  }, [data, jobId, clip]);

  /** A caption word fixed (or restored) in the transcript itself. */
  const fixWord = useCallback(
    async (index: number, change: { text: string } | { restore: true }) => {
      try {
        const body = (await send(`/api/jobs/${jobId}/transcript`, {
          method: "PATCH",
          body: JSON.stringify({ index, ...change }),
        })) as {
          word: { i: number; text: string; was?: string };
          clips: string[];
        };
        setData((d) =>
          d
            ? {
                ...d,
                words: d.words.map((w) =>
                  w.i === body.word.i
                    ? { ...w, text: body.word.text, was: body.word.was }
                    : w,
                ),
              }
            : d,
        );
        if (body.clips.includes(clip)) setCaptions(true);
        void jobsChanged(jobId);
        return true;
      } catch (e) {
        toast.error("Couldn't fix the word", {
          description: (e as Error).message,
        });
        return false;
      }
    },
    [jobId, clip],
  );

  return {
    jobId,
    clip,
    number,
    data,
    error,
    range,
    win,
    captions,
    wordMode,
    setWordMode,
    before,
    after,
    playing,
    setPlaying,
    hearing,
    setHearing,
    clock,
    video,
    boundaries,
    limits,
    changed,
    hasDraft,
    blocker,
    locked,
    rendering,
    renderingOther,
    busy,
    reload: () => setLoadKey((k) => k + 1),
    setRange,
    moveEdge,
    nudgeEdge,
    setAtPlayhead,
    grow,
    showMore,
    seek,
    play,
    toggle,
    hearStart,
    hearEnd,
    onFrame,
    render,
    undo,
    reset,
    fixWord,
  };
}

export type EditSession = ReturnType<typeof useEditSession>;

/** The timeline's span kept within the video and the words the editor has. */
function clampWindow(w: ClipRange, data: EditData): ClipRange {
  const lo = Math.max(0, data.window.start - 5);
  const hi = Math.min(data.duration || Infinity, data.window.end + 5);
  return { start: Math.max(lo, w.start), end: Math.min(hi, w.end) };
}
