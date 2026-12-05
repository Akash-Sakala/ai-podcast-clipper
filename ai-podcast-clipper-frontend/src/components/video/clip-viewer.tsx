"use client";

import {
  ChevronDown,
  ChevronUp,
  Download,
  Info,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  AnimatePresence,
  m,
  useAnimate,
  usePresence,
  useReducedMotion,
} from "motion/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { clipLength, timecode } from "~/lib/format";
import type { ClipDetail } from "~/lib/job-types";
import { duration, ease } from "~/lib/motion";
import { cn } from "~/lib/utils";
import {
  clipTitle,
  EditedTag,
  FallbackTag,
  isFallback,
  PeakBadge,
  ScoreDetails,
} from "../clip-details";
import { Segmented } from "../ui/segmented";
import { EditPanel, type ViewerEdit } from "./edit-panel";
import { EditPlayer } from "./edit-player";
import { useEditSession } from "./use-edit-session";
import { PostPanel, usePostDraft } from "./post-panel";
import { useLatest } from "~/lib/use-latest";
import { useMounted } from "~/lib/use-mounted";

/** "main": the clips on the page (or the previous set in a comparison); "new": a re-rank's new set. */
export type ViewerList = "main" | "new";

export type ViewerClip = { name: string; detail?: ClipDetail; version: string };

export type { ViewerEdit };

/** The viewer's side panel: the clip's details and post text, or the light editor. */
type Tab = "details" | "edit";

/** Post text in the viewer: the video's default credit line and whether the text can be changed. */
export type ViewerPost = {
  credit: string;
  /** The lists whose clips can be edited and marked as posted (not a running video's). */
  editable: ViewerList[];
};

type Open = {
  list: ViewerList;
  clip: string;
  /** Where the card's poster was on screen, for the opening animation. */
  origin: DOMRect | null;
  /** Opened from a link (no click): the clip starts muted, as browsers require. */
  fromLink: boolean;
};

const ViewerContext = createContext<
  ((list: ViewerList, clip: string, origin: DOMRect | null) => void) | null
>(null);

/** Opens a clip in the viewer (null outside a ClipViewerProvider). */
export function useOpenClip() {
  return useContext(ViewerContext);
}

/** The page address with (or without) a clip open. */
function urlFor(open: { list: ViewerList; clip: string } | null) {
  const url = new URL(window.location.href);
  url.searchParams.delete("clip");
  url.searchParams.delete("set");
  if (open) {
    url.searchParams.set("clip", open.clip.replace(/\.mp4$/, ""));
    if (open.list === "new") url.searchParams.set("set", "new");
  }
  return url.pathname + url.search + url.hash;
}

/** The clip named in the address, if any. */
function fromAddress(): { list: ViewerList; clip: string } | null {
  const params = new URLSearchParams(window.location.search);
  const clip = params.get("clip");
  if (!clip || !/^clip_\d+$/.test(clip)) return null;
  return {
    list: params.get("set") === "new" ? "new" : "main",
    clip: `${clip}.mp4`,
  };
}

/**
 * The full-screen clip viewer for one video page. Cards call useOpenClip(); the viewer
 * shows that clip and lets you move through the rest of its set. The address carries
 * ?clip=clip_2 (and &set=new for a re-rank's new set), so a clip can be linked to and the
 * browser's Back button closes the viewer (next and previous replace the entry instead
 * of adding one). Uses the browser's history directly, which Next.js follows without
 * loading the page again.
 */
export function ClipViewerProvider({
  jobId,
  lists,
  replayWeight,
  post,
  edit,
  editTab = false,
  children,
}: {
  jobId: string;
  lists: Record<ViewerList, ViewerClip[]>;
  replayWeight?: number;
  post?: ViewerPost;
  /** The light editor, for the clips on the page ("main"); absent: no editing at all. */
  edit?: ViewerEdit;
  /** Settings > Clip editor: the Edit tab beside Details (off: Rewrite still shows). */
  editTab?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  // The side panel's tab stays as it was from clip to clip while the viewer is open.
  const [tab, setTab] = useState<Tab>("details");
  // The viewer lives in a portal on <body>, made after the page has hydrated.
  const mounted = useMounted();
  /** The viewer added a history entry, so closing goes Back instead of replacing. */
  const pushed = useRef(false);
  /** What had focus before the viewer opened, to give it back. */
  const opener = useRef<HTMLElement | null>(null);

  // A link with ?clip= opens the viewer; Back and Forward open or close it.
  useEffect(() => {
    const read = () => {
      const target = fromAddress();
      if (!target) pushed.current = false;
      setOpen((current) =>
        target
          ? current?.clip === target.clip && current.list === target.list
            ? current
            : { ...target, origin: null, fromLink: !current }
          : null,
      );
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  const openClip = useCallback(
    (list: ViewerList, clip: string, origin: DOMRect | null) => {
      opener.current = document.activeElement as HTMLElement | null;
      window.history.pushState(null, "", urlFor({ list, clip }));
      pushed.current = true;
      setOpen({ list, clip, origin, fromLink: false });
    },
    [],
  );

  const go = (clip: string) => {
    if (!open) return;
    window.history.replaceState(null, "", urlFor({ list: open.list, clip }));
    setOpen({ ...open, clip, origin: null, fromLink: false });
  };

  const close = () => {
    const last = open;
    setOpen(null);
    if (pushed.current) {
      pushed.current = false;
      window.history.back();
    } else {
      window.history.replaceState(null, "", urlFor(null));
    }
    // Focus goes to the card of the clip watched last (in view), else to the opener.
    const card = last
      ? document.querySelector<HTMLElement>(
          `#${last.list === "new" ? "new-" : ""}${last.clip.replace(/\.mp4$/, "")} button[aria-label^="Play clip"]`,
        )
      : null;
    const back = card ?? opener.current;
    window.setTimeout(() => {
      card?.scrollIntoView({ block: "nearest" });
      back?.focus({ preventScroll: true });
    });
  };

  const clips = open ? lists[open.list] : [];
  const index = open ? clips.findIndex((c) => c.name === open.clip) : -1;

  return (
    <ViewerContext.Provider value={openClip}>
      {children}
      {mounted &&
        createPortal(
          <AnimatePresence>
            {open && index >= 0 && (
              <ClipViewer
                key="viewer"
                jobId={jobId}
                list={open.list}
                clips={clips}
                index={index}
                origin={open.origin}
                startMuted={open.fromLink}
                replayWeight={replayWeight ?? 0.4}
                credit={post?.credit ?? ""}
                editable={post?.editable.includes(open.list) ?? false}
                edit={open.list === "main" ? (edit ?? null) : null}
                editTab={editTab}
                tab={tab}
                onTab={setTab}
                onGo={(i) => {
                  const next = clips[i];
                  if (next) go(next.name);
                }}
                onClose={() => {
                  setTab("details");
                  close();
                }}
              />
            )}
          </AnimatePresence>,
          document.body,
        )}
    </ViewerContext.Provider>
  );
}

const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Typing in a text field: the viewer's single-key shortcuts stay out of the way. */
function isTyping(target: EventTarget | null) {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return target.type !== "range";
  return target instanceof HTMLElement && target.isContentEditable;
}

/** The card of a clip on the page, the place the viewer opens from and closes into. */
function cardOf(list: ViewerList, clip: string) {
  return document.querySelector<HTMLElement>(
    `#${list === "new" ? "new-" : ""}${clip.replace(/\.mp4$/, "")} button[aria-label^="Play clip"]`,
  );
}

/**
 * One clip at full height, with its score, post text and actions beside it (below it
 * on a phone, in a sheet you open). Up and Down (or J and K, or a vertical swipe on a
 * phone) move through the set; Space plays and pauses, M mutes, F (or a double-click)
 * shows the clip alone full screen (Details tab only), Escape leaves full screen, then
 * closes (none of them while typing in a text field, except Escape). It opens by
 * growing out of its card and closes by shrinking back into the card of the clip shown
 * last. Focus stays inside until it closes, then goes back to that card.
 */
function ClipViewer({
  jobId,
  list,
  clips,
  index,
  origin,
  startMuted,
  replayWeight,
  credit,
  editable,
  edit,
  editTab,
  tab: chosenTab,
  onTab,
  onGo,
  onClose,
}: {
  jobId: string;
  list: ViewerList;
  clips: ViewerClip[];
  index: number;
  origin: DOMRect | null;
  startMuted: boolean;
  replayWeight: number;
  credit: string;
  editable: boolean;
  /** The light editor for this clip's set, or null (a re-rank's new set has none). */
  edit: ViewerEdit | null;
  /** Whether the Edit tab shows (Settings > Clip editor). */
  editTab: boolean;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onGo: (index: number) => void;
  onClose: () => void;
}) {
  const clip = clips[index]!;
  const next = clips[index + 1];
  const detail = clip.detail;
  const rank = detail?.rank ?? index + 1;
  const title = clipTitle(detail, rank);
  const score = detail?.score != null ? Math.round(detail.score) : null;
  const seconds =
    detail?.start != null && detail?.end != null
      ? Math.max(0, detail.end - detail.start)
      : null;
  const length = seconds != null ? clipLength(seconds) : null;
  const media = (name: string, version: string, extra = "") =>
    `/api/media/${jobId}/${name}?${list === "new" ? "set=new&" : ""}${extra}v=${encodeURIComponent(version)}`;
  const posterOf = (c: ViewerClip) =>
    media(c.name, c.version).replace(/\.mp4\?/, ".jpg?");
  const src = media(clip.name, clip.version);
  const poster = posterOf(clip);
  const download = `/api/media/${jobId}/${clip.name}?${list === "new" ? "set=new&" : ""}download`;

  const dialog = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [stage, animateStage] = useAnimate<HTMLDivElement>();
  const reduce = useReducedMotion();
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(startMuted);
  // The position and length belong to one clip: right after a change the next clip shows
  // 0:00 and its own length (from its start and end until the file's length is known).
  const [timing, setTiming] = useState({ clip: clip.name, time: 0, total: 0 });
  const own = timing.clip === clip.name;
  const time = own ? timing.time : 0;
  const total = (own && timing.total) || (seconds ?? 0);
  // Under the video, the poster of the clip shown last stays until the next one's poster
  // is ready, so moving between clips never shows a black frame.
  const [heldPoster, setHeldPoster] = useState(poster);
  useEffect(() => {
    let live = true;
    const image = new Image();
    image.src = poster;
    const show = () => {
      if (live) setHeldPoster(poster);
    };
    image.decode().then(show, show);
    return () => {
      live = false;
    };
  }, [poster]);
  // The posters on either side load ahead, so Up and Down find theirs ready.
  const previous = clips[index - 1];
  const previousPoster = previous ? posterOf(previous) : null;
  const nextPoster = next ? posterOf(next) : null;
  useEffect(() => {
    for (const url of [previousPoster, nextPoster]) {
      if (!url) continue;
      const image = new Image();
      image.src = url;
      void image.decode().catch(() => undefined);
    }
  }, [previousPoster, nextPoster]);
  const [sheet, setSheet] = useState(false);
  const canEdit = !!edit && editTab;
  const tab = canEdit ? chosenTab : "details";
  // The light editor (Edit tab): its session is shared by the stage, where the video the
  // clip was cut from plays with a timeline, and the side panel.
  const session = useEditSession({
    jobId,
    clip: clip.name,
    detail,
    edit,
    on: tab === "edit" && !!edit,
  });
  const editing = tab === "edit" && !!edit;
  const player = editing && !!session.data?.preview;
  const post = usePostDraft({
    jobId,
    clip: clip.name,
    detail,
    fallbackTitle: title,
    credit,
    editable,
  });
  const hasNext = index < clips.length - 1;
  const hasPrevious = index > 0;

  // The poster grows from the card into place (a fade with reduced motion).
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el || !origin || reduce) return;
    const end = el.getBoundingClientRect();
    if (!end.width) return;
    void animateStage(
      el,
      {
        x: [origin.left - end.left, 0],
        y: [origin.top - end.top, 0],
        scale: [origin.width / end.width, 1],
      },
      { duration: duration.emphasis, ease: ease.enter },
    );
    // Only on open: later clips swap in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Focus moves to the viewer itself (screen readers hear its name; no focus ring lands
  // on a button), the page behind stops scrolling. Its scrollbar goes, so the page is
  // padded by the scrollbar's width: the cards stay exactly where they are, and the clip
  // closes into the right place.
  useEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    const body = document.body;
    const { overflow, paddingRight } = body.style;
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = "hidden";
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;
    return () => {
      body.style.overflow = overflow;
      body.style.paddingRight = paddingRight;
    };
  }, []);

  // Each clip starts playing; with sound when the viewer was opened by a click (a
  // browser allows that), muted when it came from a link or the browser refuses.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.muted = muted;
    v.play().catch(() => {
      v.muted = true;
      setMuted(true);
      void v.play().catch(() => setPlaying(false));
    });
    // The mute choice carries over from clip to clip; only a new clip restarts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip.name]);

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }, []);

  // Full screen (button, F, double-click): the viewer takes the whole screen and shows the
  // clip alone, as tall as the screen; Up and Down still change clips, Esc comes back.
  // Not on browsers that can't put a page element full screen (an iPhone's Safari), and
  // not in the Edit tab: full screen hides the side panel, where its controls are.
  const [full, setFull] = useState(false);
  const canFull = document.fullscreenEnabled && !editing;
  useEffect(() => {
    const node = dialog.current;
    const sync = () => setFull(!!node && document.fullscreenElement === node);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      if (node && document.fullscreenElement === node)
        void document.exitFullscreen().catch(() => undefined);
    };
  }, []);
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (document.fullscreenEnabled) {
      void dialog.current?.requestFullscreen().catch(() => undefined);
    }
  }, []);
  /** Close: out of full screen first, so the page isn't left full screen behind it. */
  const leave = useCallback(() => {
    if (document.fullscreenElement)
      void document.exitFullscreen().catch(() => undefined);
    onClose();
  }, [onClose]);
  // One mute for the clip and the editor's player.
  const toggleMute = useCallback(() => {
    setMuted((was) => {
      if (video.current) video.current.muted = !was;
      return !was;
    });
  }, []);

  // Closing (Close, Escape, Back): the clip shrinks back into its card on the page while
  // the rest fades, the reverse of opening. The page scrolls the card into view first,
  // unseen behind the viewer. Full screen, the editor's player, a card not on the page
  // or reduced motion: the viewer just fades.
  const [present, safeToRemove] = usePresence();
  const leaving = useLatest({ list, clip: clip.name, full, player, reduce });
  useEffect(() => {
    if (present) return;
    const root = dialog.current;
    const el = stage.current;
    const k = leaving.current;
    const done = () => safeToRemove?.();
    if (video.current) video.current.muted = true;
    if (!root) return done();
    const card = cardOf(k.list, k.clip);
    if (
      !el ||
      !card ||
      k.player ||
      k.reduce ||
      k.full ||
      document.fullscreenElement
    ) {
      animateStage(
        root,
        { opacity: 0 },
        { duration: duration.exit, ease: ease.exit },
      ).then(done, done);
      return;
    }
    card.scrollIntoView({ block: "nearest" });
    const to = card.getBoundingClientRect();
    const from = el.getBoundingClientRect();
    if (!from.width || !to.width) {
      done();
      return;
    }
    const chrome = root.querySelectorAll<HTMLElement>("[data-chrome]");
    void Promise.all([
      animateStage(
        el,
        {
          x: to.left - from.left,
          y: to.top - from.top,
          scale: to.width / from.width,
        },
        { duration: duration.enter, ease: ease.move },
      ),
      animateStage(
        root,
        { backgroundColor: "rgba(0, 0, 0, 0)" },
        { duration: duration.exit, delay: duration.press, ease: ease.exit },
      ),
      ...Array.from(chrome, (part) =>
        animateStage(
          part,
          { opacity: 0 },
          { duration: duration.press, ease: ease.exit },
        ),
      ),
    ]).then(done, done);
  }, [present, safeToRemove, leaving, stage, animateStage]);

  // Keyboard: move, play, mute, close; Tab stays inside the viewer.
  // In the Edit tab with the player: Space plays it, the arrows seek (Shift: 1 s), I and O
  // set the start and end at the playhead, S and E play across the start and end.
  const latest = useLatest({
    onGo,
    onClose: leave,
    toggle,
    toggleMute,
    toggleFull,
    canFull,
    index,
    hasNext,
    hasPrevious,
    session: player ? session : null,
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const k = latest.current;
      const target = event.target as HTMLElement;
      const inRange = target instanceof HTMLInputElement;
      if (event.defaultPrevented) return; // a control used the key (a handle, a tab)
      if (event.key !== "Escape" && event.key !== "Tab" && isTyping(target))
        return;
      const s = k.session;
      if (s && !event.ctrlKey && !event.metaKey) {
        const key = event.key.toLowerCase();
        let used = true;
        if (event.key === " " && !(target instanceof HTMLButtonElement))
          s.toggle();
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight")
          s.seek(
            s.clock.now() +
              (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 1 : 5),
          );
        else if (key === "i") s.setAtPlayhead("start");
        else if (key === "o") s.setAtPlayhead("end");
        else if (key === "s") s.hearStart();
        else if (key === "e") s.hearEnd();
        else used = false;
        if (used) {
          event.preventDefault();
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        // Full screen: Esc only comes back from it (browsers usually do that themselves).
        if (document.fullscreenElement)
          void document.exitFullscreen().catch(() => undefined);
        else k.onClose();
      } else if (
        event.key.toLowerCase() === "f" &&
        k.canFull &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        k.toggleFull();
      } else if (
        (event.key === "ArrowDown" || event.key === "j") &&
        k.hasNext &&
        !inRange
      ) {
        event.preventDefault();
        k.onGo(k.index + 1);
      } else if (
        (event.key === "ArrowUp" || event.key === "k") &&
        k.hasPrevious &&
        !inRange
      ) {
        event.preventDefault();
        k.onGo(k.index - 1);
      } else if (event.key === " " && !(target instanceof HTMLButtonElement)) {
        event.preventDefault();
        k.toggle();
      } else if (event.key === "m") {
        k.toggleMute();
      } else if (event.key === "Tab" && dialog.current) {
        const items = Array.from(
          dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE),
        ).filter((el) => el.offsetParent !== null);
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) return;
        if (document.activeElement === dialog.current) {
          // Focus is on the viewer itself (as it opens): Tab goes in, not out.
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [latest]);

  // A phone: swipe up for the next clip, down for the previous one; a tap plays or pauses.
  const touch = useRef<{ y: number; x: number } | null>(null);

  const round =
    "press inline-flex size-11 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 disabled:pointer-events-none disabled:opacity-30";

  const details = (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <div className="flex items-baseline gap-2">
          <span
            className={cn(
              "font-display tabular rounded-md px-2 py-0.5 text-lg leading-tight font-bold",
              isFallback(detail)
                ? "bg-muted text-foreground"
                : "bg-tally text-tally-ink",
            )}
          >
            #{rank}
            {score != null && (
              <span className="ml-1.5 text-xs font-semibold opacity-80">
                {score}
              </span>
            )}
          </span>
          {length && (
            <span className="text-muted-foreground tabular text-sm">
              {length}
            </span>
          )}
        </div>
        <h2 className="font-display text-lg leading-snug font-semibold">
          {title}
        </h2>
        <div>
          <FallbackTag detail={detail} />
          <PeakBadge detail={detail} />
          <EditedTag detail={detail} />
        </div>
      </div>
      {canEdit && (
        <Segmented
          label="Clip panel"
          value={tab}
          options={[
            ["details", "Details"],
            ["edit", "Edit"],
          ]}
          onChange={onTab}
        />
      )}
      {tab === "edit" && edit ? (
        <EditPanel session={session} />
      ) : (
        <>
          <div className="flex gap-2">
            <a
              href={download}
              download={`${String(rank).padStart(2, "0")} ${title}.mp4`}
              className="bg-muted hover:bg-accent press inline-flex h-10 items-center gap-2 rounded-lg px-3 text-sm font-medium pointer-coarse:h-11"
            >
              <Download className="size-4" aria-hidden />
              Download
            </a>
          </div>
          <div className="border-t pt-4">
            <PostPanel
              api={post}
              editable={editable}
              hasPost={Boolean(detail?.post)}
              rewrite={
                edit &&
                editable &&
                detail?.original &&
                !edit.blocked &&
                !edit.rendering.length
                  ? {
                      jobId,
                      clip: clip.name,
                      userEdited: !!detail.post?.edited,
                    }
                  : null
              }
              readOnlyNote={
                list === "new"
                  ? "Keep this set to edit the text and mark clips as posted."
                  : "You can edit the text once the video is done."
              }
            />
          </div>
          {detail && (
            // Why Gemini picked it, folded: read now and then, the post text every time.
            // It stays open or closed from clip to clip.
            <details className="group border-t pt-2">
              <summary className="hover:text-foreground text-muted-foreground group-open:text-foreground flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-semibold transition-colors duration-[var(--motion-exit)] pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
                Why this clip
                <ChevronDown
                  className="size-4 group-open:rotate-180"
                  aria-hidden
                />
              </summary>
              <div className="pt-2 pb-1">
                <ScoreDetails detail={detail} weight={replayWeight} />
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );

  return (
    <m.div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={`Clip ${rank} of ${clips.length}: ${title}`}
      tabIndex={-1}
      initial={{ opacity: 0 }}
      animate={{
        opacity: 1,
        transition: { duration: duration.enter, ease: ease.enter },
      }}
      // Always dark, whatever the theme: a screening room for the clip. Closing is the
      // exit effect above (no exit here).
      className="dark text-foreground fixed inset-0 z-50 bg-black outline-none"
    >
      {/* Top bar: where you are, previous and next, close. Where the clip reaches the top
          (a wide window, full screen), the bar sits over the empty sides, so it has no shade. */}
      <div
        data-chrome
        className={cn(
          "absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 to-transparent p-3 sm:p-4",
          full ? "sm:bg-none" : !editing && "xl:bg-none",
        )}
      >
        <span className="tabular px-1 text-sm text-white/80">
          {index + 1} of {clips.length}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Previous clip"
            disabled={!hasPrevious}
            onClick={() => onGo(index - 1)}
            className={round}
          >
            <ChevronUp className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Next clip"
            disabled={!hasNext}
            onClick={() => onGo(index + 1)}
            className={round}
          >
            <ChevronDown className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={leave}
            className={round}
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>
      </div>

      {/* The clip as tall as the window allows: on wide windows (xl) it reaches from top to
          bottom with the top bar's buttons beside it; narrower ones keep room for the bar. */}
      <div
        className={cn(
          "flex h-full w-full items-center justify-center",
          full ? "p-0" : cn("sm:gap-8 sm:px-6 sm:py-20", !editing && "xl:py-4"),
        )}
      >
        {player ? (
          <div className="flex h-full max-w-4xl min-w-0 flex-1 flex-col justify-start overflow-y-auto pt-16 pb-24 sm:justify-center sm:overflow-visible sm:p-0">
            <EditPlayer
              key={clip.name}
              session={session}
              muted={muted}
              onMute={toggleMute}
            />
          </div>
        ) : editing && !session.data && !session.error ? (
          <div className="flex h-full max-w-4xl min-w-0 flex-1 items-center px-3 pt-16 pb-24 sm:p-0">
            <p className="flex aspect-video w-full items-center justify-center gap-2 rounded-xl bg-white/5 text-sm text-white/60">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Loading the video
            </p>
          </div>
        ) : (
          /* The clip, as tall as the screen allows. */
          <div
            ref={stage}
            style={{ transformOrigin: "0 0" }}
            className={cn(
              "relative aspect-[9/16] h-full max-w-full overflow-hidden bg-black",
              !full && "sm:rounded-xl",
            )}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- local API image */}
            <img
              src={heldPoster}
              alt=""
              aria-hidden
              className="absolute inset-0 size-full object-contain"
            />
            <video
              key={clip.name}
              ref={video}
              src={src}
              poster={poster}
              playsInline
              preload="auto"
              aria-label={title}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onLoadedMetadata={(e) => {
                const length = e.currentTarget.duration;
                setTiming((t) => ({
                  clip: clip.name,
                  time: t.clip === clip.name ? t.time : 0,
                  total: Number.isFinite(length) ? length : 0,
                }));
              }}
              onTimeUpdate={(e) => {
                const now = e.currentTarget.currentTime;
                setTiming((t) => ({
                  clip: clip.name,
                  time: now,
                  total: t.clip === clip.name ? t.total : 0,
                }));
              }}
              onDoubleClick={canFull ? toggleFull : undefined}
              onPointerDown={(e) => {
                touch.current = { y: e.clientY, x: e.clientX };
              }}
              onPointerUp={(e) => {
                const start = touch.current;
                touch.current = null;
                if (!start) return;
                const dy = e.clientY - start.y;
                if (e.pointerType !== "mouse" && Math.abs(dy) > 60) {
                  if (dy < 0 && hasNext) onGo(index + 1);
                  else if (dy > 0 && hasPrevious) onGo(index - 1);
                  return;
                }
                if (Math.abs(dy) < 12) toggle();
              }}
              className="relative size-full touch-none object-contain"
            />
            {editing && session.data && session.data.downloads && (
              <p className="absolute inset-x-3 top-16 z-10 rounded-lg bg-black/75 px-3 py-2 text-sm leading-snug text-white sm:top-3">
                The original video is no longer on this laptop: the player needs
                it. You can still edit by sentence; rendering downloads it
                again.
              </p>
            )}
            {!playing && (
              <button
                data-chrome
                type="button"
                aria-label="Play"
                onClick={toggle}
                className="pop-in absolute top-1/2 left-1/2 inline-flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white"
              >
                <Play className="ml-1 size-7" aria-hidden />
              </button>
            )}
            {/* Player controls along the bottom of the clip. */}
            <div
              data-chrome
              className={cn(
                "absolute inset-x-0 bottom-0 z-10 flex items-center gap-2 bg-gradient-to-t from-black/80 to-transparent px-2 pt-8 pb-2 text-white",
                !full && "max-sm:pb-24",
              )}
            >
              <button
                type="button"
                aria-label={playing ? "Pause" : "Play"}
                onClick={toggle}
                className="press inline-flex size-10 items-center justify-center rounded-full hover:bg-white/15 pointer-coarse:size-11"
              >
                {playing ? (
                  <Pause className="size-5" aria-hidden />
                ) : (
                  <Play className="size-5" aria-hidden />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={total || 0}
                step={0.1}
                value={Math.min(time, total || 0)}
                aria-label="Position in the clip"
                aria-valuetext={`${timecode(time)} of ${timecode(total)}`}
                onChange={(e) => {
                  const v = video.current;
                  if (v) v.currentTime = Number(e.target.value);
                }}
                className="accent-tally h-1 min-w-0 flex-1 cursor-pointer"
              />
              <span className="tabular shrink-0 text-xs text-white/80">
                {timecode(time)} / {timecode(total)}
              </span>
              <button
                type="button"
                aria-label={muted ? "Turn sound on" : "Mute"}
                onClick={toggleMute}
                className="press inline-flex size-10 items-center justify-center rounded-full hover:bg-white/15 pointer-coarse:size-11"
              >
                {muted ? (
                  <VolumeX className="size-5" aria-hidden />
                ) : (
                  <Volume2 className="size-5" aria-hidden />
                )}
              </button>
              {canFull && (
                <button
                  type="button"
                  aria-label={full ? "Exit full screen" : "Full screen"}
                  title={full ? "Exit full screen (F)" : "Full screen (F)"}
                  onClick={toggleFull}
                  className="press inline-flex size-10 items-center justify-center rounded-full hover:bg-white/15 pointer-coarse:size-11"
                >
                  {full ? (
                    <Minimize className="size-5" aria-hidden />
                  ) : (
                    <Maximize className="size-5" aria-hidden />
                  )}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Wide screens: the details beside the clip. */}
        <aside
          data-chrome
          className={cn(
            "bg-card hidden max-h-full w-80 shrink-0 overflow-y-auto rounded-xl border p-5",
            !full && "sm:block",
          )}
        >
          {details}
        </aside>
      </div>

      {/* Phones: the title and a Details sheet over the bottom of the clip. */}
      <div
        data-chrome
        className={cn(
          "absolute inset-x-0 bottom-0 z-20 sm:hidden",
          full && "hidden",
        )}
      >
        <AnimatePresence initial={false} mode="wait">
          {sheet ? (
            <m.div
              key="sheet"
              initial={{ y: 40, opacity: 0 }}
              animate={{
                y: 0,
                opacity: 1,
                transition: { duration: duration.enter, ease: ease.enter },
              }}
              exit={{
                y: 40,
                opacity: 0,
                transition: { duration: duration.exit, ease: ease.exit },
              }}
              className="bg-card max-h-[70vh] overflow-y-auto rounded-t-2xl border-t p-4 pb-6"
            >
              <button
                type="button"
                onClick={() => setSheet(false)}
                className="text-muted-foreground mb-3 inline-flex min-h-11 items-center gap-1.5 text-sm font-medium"
              >
                <ChevronDown className="size-4" aria-hidden />
                Hide details
              </button>
              {details}
            </m.div>
          ) : (
            <m.div
              key="bar"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="flex items-center justify-between gap-3 p-3 pb-5"
            >
              <p className="line-clamp-2 text-sm font-medium text-white">
                <span className="text-tally mr-1.5 font-bold">#{rank}</span>
                {title}
              </p>
              <button
                type="button"
                onClick={() => setSheet(true)}
                className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-white/15 px-4 text-sm font-medium text-white"
              >
                <Info className="size-4" aria-hidden />
                Details
              </button>
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {/* The next clip's first seconds load while this one plays. */}
      {next && (
        <video
          aria-hidden
          tabIndex={-1}
          muted
          preload="metadata"
          src={media(next.name, next.version)}
          className="hidden"
        />
      )}
    </m.div>
  );
}
