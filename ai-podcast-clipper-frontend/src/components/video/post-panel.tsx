"use client";

import { Check, Copy, Loader2, Pencil, RotateCw, Sparkles } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { responseError, statusSentence } from "~/lib/request-error";
import type { ClipDetail, ClipPost, Platform } from "~/lib/job-types";
import { jobsChanged } from "~/lib/job-sync";
import {
  cleanHashtags,
  draftOf,
  PLATFORMS,
  POST_LIMITS,
  postBody,
  type PostChange,
  reelsFold,
  type PostDraft,
} from "~/lib/post-text";
import { cn } from "~/lib/utils";
import { useLatest } from "~/lib/use-latest";

/** Typing stops for this long before the text is saved. */
const SAVE_DELAY_MS = 800;
/** How long "Saved" stays after a save. */
const SAVED_SHOWN_MS = 2000;

type SaveState = "idle" | "saving" | "saved" | "error";
type Pending = { clip: string; change: PostChange };

/**
 * A clip's post text and posted marks while the viewer shows it. One draft serves both
 * places the viewer draws its details (beside the clip, and the phone's sheet). Text is
 * saved a moment after typing stops, a posted mark at once; moving to another clip or
 * closing the viewer saves what is still waiting.
 */
export function usePostDraft({
  jobId,
  clip,
  detail,
  fallbackTitle,
  credit,
  editable,
}: {
  jobId: string;
  clip: string;
  detail?: ClipDetail;
  fallbackTitle: string;
  credit: string;
  editable: boolean;
}) {
  const [forClip, setForClip] = useState(clip);
  const [draft, setDraft] = useState(() =>
    draftOf(detail, fallbackTitle, credit),
  );
  const [posted, setPosted] = useState(detail?.post?.posted ?? {});
  const [state, setState] = useState<SaveState>("idle");
  /** The platform just marked posted by a click: its tally lamp lights once. */
  const [stamp, setStamp] = useState<Platform | null>(null);
  // Another clip: start from its saved text (React's way to reset state from a prop).
  if (forClip !== clip) {
    setForClip(clip);
    setDraft(draftOf(detail, fallbackTitle, credit));
    setPosted(detail?.post?.posted ?? {});
    setState("idle");
    setStamp(null);
  }

  const pending = useRef<Pending | null>(null);
  const failed = useRef<Pending | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const savedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);
  const clipRef = useLatest(clip);

  const send = useCallback(
    async ({ clip: name, change }: Pending) => {
      const mine = name === clipRef.current;
      if (mine) setState("saving");
      try {
        const response = await fetch(
          `/api/jobs/${jobId}/clips/${name.replace(/\.mp4$/, "")}/post`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(change),
          },
        );
        if (!response.ok) throw await responseError(response);
        failed.current = null;
        if (name === clipRef.current) {
          setState("saved");
          window.clearTimeout(savedTimer.current);
          savedTimer.current = window.setTimeout(
            () => setState((s) => (s === "saved" ? "idle" : s)),
            SAVED_SHOWN_MS,
          );
        }
        void jobsChanged(jobId);
      } catch (error) {
        failed.current = { clip: name, change };
        if (name === clipRef.current) setState("error");
        else
          toast.error(
            `Couldn't save the post text: ${(error as Error).message}`,
          );
      }
    },
    [jobId, clipRef],
  );

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const waiting = pending.current;
    pending.current = null;
    if (waiting) void send(waiting);
  }, [send]);

  // Leaving a clip (or closing the viewer) saves what is still waiting for it.
  useEffect(() => flush, [clip, flush]);

  const edit = (field: keyof PostDraft, value: string) => {
    if (!editable) return;
    setDraft((d) => ({ ...d, [field]: value }));
    const before = pending.current?.clip === clip ? pending.current.change : {};
    pending.current = { clip, change: { ...before, [field]: value } };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_DELAY_MS);
  };

  const togglePosted = (platform: Platform) => {
    if (!editable) return;
    flush();
    const on = !posted[platform];
    setStamp(on ? platform : null);
    setPosted((p) => ({
      ...p,
      [platform]: on ? (p[platform] ?? new Date().toISOString()) : null,
    }));
    void send({ clip, change: { posted: { [platform]: on } } });
  };

  /** Leaving a field saves it at once; the hashtags then show as they were saved. */
  const leave = (field: keyof PostDraft) => {
    if (field === "hashtags" && editable)
      setDraft((d) => ({
        ...d,
        hashtags: cleanHashtags(d.hashtags).join(" "),
      }));
    flush();
  };

  const retry = () => {
    if (failed.current) void send(failed.current);
  };

  /** New text saved by the server (Rewrite): it replaces the draft and anything unsaved. */
  const replace = (post: ClipPost) => {
    window.clearTimeout(timer.current);
    pending.current = null;
    failed.current = null;
    setDraft(draftOf({ ...detail, post } as ClipDetail, fallbackTitle, credit));
    setPosted(post.posted ?? {});
    setState("idle");
  };

  return {
    draft,
    posted,
    stamp,
    state,
    edit,
    leave,
    togglePosted,
    retry,
    replace,
  };
}

export type PostDraftApi = ReturnType<typeof usePostDraft>;

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

type Block = "title" | "body";

/**
 * The clip's post as it will read on each platform, and how to post it by hand: the Shorts
 * title, then the text under it (the Shorts description and, the same words, the Reels
 * caption, marked where Reels folds it to "more"). Copy sits beside each block; a click on
 * the text edits it there. Posted marks per platform below. Read-only for a re-rank's new
 * set (until it is kept) and while the video runs.
 */
export function PostPanel({
  api,
  editable,
  hasPost,
  readOnlyNote,
  rewrite,
}: {
  api: PostDraftApi;
  editable: boolean;
  /** Gemini wrote text for this clip (older clips have none). */
  hasPost: boolean;
  readOnlyNote?: string;
  /** The clip was moved in the light editor: Gemini can write its text again. */
  rewrite?: { jobId: string; clip: string; userEdited: boolean } | null;
}) {
  const { draft, posted, stamp, state, edit, leave, togglePosted, retry } = api;
  const [copied, setCopied] = useState<Block | null>(null);
  const [editing, setEditing] = useState<Block | null>(null);
  const id = useId();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  if (editing && !editable) setEditing(null);

  const copy = async (block: Block, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(block);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1500);
    } catch {
      toast.error("Couldn't copy to the clipboard");
    }
  };

  const title = draft.title.trim();
  const body = postBody(draft);
  const fold = reelsFold(body);
  /** Leaving a block's editor: everything still typed is saved. */
  const done = () => {
    leave("hashtags");
    setEditing(null);
  };

  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${id}-heading`} className="text-sm font-semibold">
          Post
        </h3>
        <SaveState state={state} retry={retry} />
      </div>
      {rewrite && <RewriteRow {...rewrite} api={api} />}
      {!editable && readOnlyNote ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {readOnlyNote}
        </p>
      ) : !hasPost ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Gemini wrote no text for this clip. Click below to write your own; it
          saves as you go.
        </p>
      ) : null}

      <PreviewBlock
        label="Shorts title"
        what="title"
        copyLabel="Copy title"
        text={title}
        copied={copied === "title"}
        onCopy={() => void copy("title", title)}
        editable={editable}
        editing={editing === "title"}
        onEdit={() => setEditing("title")}
        onDone={done}
        editor={
          <TitleEditor
            id={`${id}-title`}
            value={draft.title}
            onChange={(value) => edit("title", value)}
          />
        }
      >
        <p className="font-medium [overflow-wrap:anywhere]">
          {title || <Empty>Add a title</Empty>}
        </p>
      </PreviewBlock>

      <PreviewBlock
        label="Shorts description · Reels caption"
        what="description and caption"
        copyLabel="Copy text"
        copyNote="description and caption"
        text={body}
        copied={copied === "body"}
        onCopy={() => void copy("body", body)}
        editable={editable}
        editing={editing === "body"}
        onEdit={() => setEditing("body")}
        onDone={done}
        editor={<BodyEditor id={id} api={api} />}
        foot={
          fold != null && (
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
              <FoldMark />
              Reels shows the text up to here, then “more”.
            </p>
          )
        }
      >
        {body ? (
          <p className="[overflow-wrap:anywhere] whitespace-pre-line">
            {fold == null ? (
              body
            ) : (
              <>
                {body.slice(0, fold)}
                <FoldMark />
                <span className="text-muted-foreground">
                  {body.slice(fold)}
                </span>
              </>
            )}
          </p>
        ) : (
          <Empty>Add a caption, credit and hashtags</Empty>
        )}
      </PreviewBlock>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="text-muted-foreground mr-1 text-xs font-medium">
          Posted on
        </span>
        {PLATFORMS.map((platform) => {
          const at = posted[platform.id];
          return (
            <button
              key={platform.id}
              type="button"
              aria-pressed={Boolean(at)}
              disabled={!editable}
              onClick={() => togglePosted(platform.id)}
              className={cn(
                "press inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium disabled:opacity-50 pointer-coarse:h-11",
                at
                  ? "border-tally bg-tally-soft text-foreground"
                  : "hover:bg-accent text-muted-foreground",
              )}
            >
              {/* The tally lamp: lit amber once the clip is posted there. */}
              <span
                aria-hidden
                className={cn(
                  "inline-flex size-4 items-center justify-center rounded-full",
                  at
                    ? "bg-tally text-tally-ink"
                    : "border-muted-foreground/60 border-[1.5px]",
                  at && stamp === platform.id && "tally-stamp",
                )}
              >
                {at && <Check className="size-3" strokeWidth={3} />}
              </span>
              <span className="sr-only">Posted on </span>
              {platform.label}
              {at && (
                <span className="text-muted-foreground tabular font-normal">
                  {shortDate(at)}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground italic">{children}</span>;
}

/** Where Instagram folds a Reels caption to "more". */
function FoldMark() {
  return (
    <span
      aria-hidden
      className="bg-tally mx-0.5 inline-block h-[1.1em] w-[2px] translate-y-[0.15em] rounded-full"
    />
  );
}

/**
 * One block of post text as it will read once pasted, with its Copy button. A click on the
 * text (or Enter on it) opens its editor in the same place; Done, Escape or moving focus
 * out of the block closes it.
 */
function PreviewBlock({
  label,
  what,
  copyLabel,
  copyNote,
  text,
  copied,
  onCopy,
  editable,
  editing,
  onEdit,
  onDone,
  editor,
  foot,
  children,
}: {
  label: string;
  /** What the block holds, for screen readers ("Edit the title"). */
  what: string;
  copyLabel: string;
  /** Read after the button's label by screen readers ("Copy text" → "…: description and caption"). */
  copyNote?: string;
  text: string;
  copied: boolean;
  onCopy: () => void;
  editable: boolean;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
  editor: ReactNode;
  foot?: ReactNode;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  /** Closed with Done or Escape: focus goes back to the text it edited. */
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    preview.current?.focus({ preventScroll: true });
  }, [editing]);
  const close = () => {
    refocus.current = true;
    onDone();
  };

  return (
    <div
      ref={box}
      role="group"
      aria-label={label}
      className={cn(
        "rounded-lg border transition-colors duration-[var(--motion-exit)]",
        editing ? "border-ring/60 bg-muted/40" : "bg-muted/25",
      )}
      onBlur={(event) => {
        if (editing && !box.current?.contains(event.relatedTarget)) onDone();
      }}
      onKeyDown={(event) => {
        if (editing && event.key === "Escape") {
          event.preventDefault(); // the viewer stays open
          close();
        }
      }}
    >
      <div className="flex items-center justify-between gap-2 py-1.5 pr-1.5 pl-3">
        <p className="min-w-0 text-xs font-medium">{label}</p>
        {editing ? (
          <button
            type="button"
            onClick={close}
            className="bg-foreground text-background press inline-flex h-8 shrink-0 items-center rounded-lg px-3 text-xs font-medium pointer-coarse:h-11"
          >
            Done
          </button>
        ) : (
          <button
            type="button"
            disabled={!text}
            onClick={onCopy}
            className={cn(
              "press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors duration-[var(--motion-exit)] disabled:opacity-40 pointer-coarse:h-11",
              copied
                ? "bg-tally-soft text-foreground"
                : "bg-background hover:bg-accent border",
            )}
          >
            {copied ? (
              <Check className="pop-in size-3.5" aria-hidden />
            ) : (
              <Copy className="size-3.5" aria-hidden />
            )}
            {copied ? "Copied" : copyLabel}
            {copyNote && !copied && (
              <span className="sr-only">: {copyNote}</span>
            )}
          </button>
        )}
      </div>
      {editing ? (
        <div className="space-y-3 px-3 pb-3">{editor}</div>
      ) : (
        <div
          ref={preview}
          role={editable ? "button" : undefined}
          tabIndex={editable ? 0 : undefined}
          title={editable ? "Click to edit" : undefined}
          onClick={editable ? onEdit : undefined}
          onKeyDown={
            editable
              ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onEdit();
                  }
                }
              : undefined
          }
          className={cn(
            "group relative space-y-2 rounded-b-lg px-3 pb-3 text-sm leading-relaxed outline-none",
            editable &&
              "hover:bg-accent/50 focus-visible:ring-ring cursor-text transition-colors duration-[var(--motion-exit)] focus-visible:ring-2",
          )}
        >
          {editable && <span className="sr-only">Edit the {what}: </span>}
          {children}
          {foot}
          {editable && (
            <Pencil
              aria-hidden
              className="text-muted-foreground absolute right-2.5 bottom-2.5 size-3.5 opacity-0 transition-opacity duration-[var(--motion-exit)] group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          )}
        </div>
      )}
    </div>
  );
}

const field =
  "bg-background focus-visible:ring-ring w-full rounded-lg border px-3 py-2 text-sm leading-snug outline-none focus-visible:ring-2";

function TitleEditor({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-muted-foreground text-xs">
          Shorts title
        </label>
        <span className="text-muted-foreground tabular text-xs">
          {value.length}/{POST_LIMITS.title}
        </span>
      </div>
      <input
        id={id}
        type="text"
        autoFocus
        value={value}
        maxLength={POST_LIMITS.title}
        placeholder="What the clip is about, in a few words"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        className={cn(field, "h-9 font-medium pointer-coarse:h-11")}
      />
    </div>
  );
}

/** The parts of the text under the title: caption, credit line, hashtags. */
function BodyEditor({ id, api }: { id: string; api: PostDraftApi }) {
  const { draft, edit } = api;
  const rows: {
    key: "caption" | "credit" | "hashtags";
    label: string;
    placeholder: string;
  }[] = [
    {
      key: "caption",
      label: "Caption",
      placeholder: "The hook first, then a question",
    },
    {
      key: "credit",
      label: "Credit",
      placeholder: "Clip from <show>, full episode: <link>",
    },
    { key: "hashtags", label: "Hashtags", placeholder: "#podcast #startups" },
  ];
  return rows.map((row) => {
    const inputId = `${id}-${row.key}`;
    return (
      <div key={row.key} className="space-y-1">
        <label htmlFor={inputId} className="text-muted-foreground text-xs">
          {row.label}
        </label>
        {row.key === "caption" ? (
          <textarea
            id={inputId}
            autoFocus
            value={draft.caption}
            rows={4}
            maxLength={POST_LIMITS.caption}
            placeholder={row.placeholder}
            onChange={(e) => edit("caption", e.target.value)}
            className={cn(field, "field-sizing-content min-h-24 resize-y")}
          />
        ) : (
          <input
            id={inputId}
            type="text"
            value={draft[row.key]}
            maxLength={POST_LIMITS.credit}
            placeholder={row.placeholder}
            onChange={(e) => edit(row.key, e.target.value)}
            onBlur={() => row.key === "hashtags" && api.leave("hashtags")}
            className={cn(field, "h-9 pointer-coarse:h-11")}
          />
        )}
      </div>
    );
  });
}

function SaveState({
  state,
  retry,
}: {
  state: PostDraftApi["state"];
  retry: () => void;
}) {
  return (
    <p
      aria-live="polite"
      className={cn(
        "flex min-h-5 items-center gap-1.5 text-xs",
        state === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {state === "saving" && "Saving…"}
      {state === "saved" && (
        <>
          <Check className="text-foreground size-3.5" aria-hidden />
          Saved
        </>
      )}
      {state === "error" && (
        <>
          Couldn&apos;t save.
          <button
            type="button"
            onClick={retry}
            className="text-foreground inline-flex items-center gap-1 font-medium underline underline-offset-2"
          >
            <RotateCw className="size-3" aria-hidden />
            Try again
          </button>
        </>
      )}
    </p>
  );
}

/**
 * Rewrite: the text was written for the range the clip first had; Gemini writes it again
 * for the current one (one call, about 10-20 s). Text you changed by hand is asked about
 * first. The credit line and the posted marks stay.
 */
function RewriteRow({
  jobId,
  clip,
  userEdited,
  api,
}: {
  jobId: string;
  clip: string;
  userEdited: boolean;
  api: PostDraftApi;
}) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const run = async () => {
    setAsking(false);
    setBusy(true);
    try {
      const response = await fetch(
        `/api/jobs/${jobId}/clips/${clip.replace(/\.mp4$/, "")}/rewrite`,
        { method: "POST" },
      );
      const body = (await response.json().catch(() => ({}))) as {
        post?: ClipPost | null;
        error?: string;
      };
      if (!response.ok || !body.post)
        throw new Error(
          body.error ??
            (response.ok
              ? "No text came back. Try again."
              : statusSentence(response.status)),
        );
      api.replace(body.post);
      toast.success("New text written", {
        description: "Your credit line and posted marks stay.",
      });
      void jobsChanged(jobId);
    } catch (error) {
      toast.error("Couldn't rewrite the text", {
        description: (error as Error).message,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bg-muted/60 space-y-2 rounded-lg px-3 py-2.5">
      <p className="text-muted-foreground text-xs leading-relaxed">
        This text was written before the clip was edited.
      </p>
      {asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs">Replace the text you changed?</span>
          <button
            type="button"
            onClick={() => void run()}
            className="bg-foreground text-background press inline-flex h-8 items-center rounded-lg px-3 text-xs font-medium pointer-coarse:h-11"
          >
            Replace it
          </button>
          <button
            type="button"
            onClick={() => setAsking(false)}
            className="hover:bg-accent press inline-flex h-8 items-center rounded-lg border px-3 text-xs font-medium pointer-coarse:h-11"
          >
            Keep mine
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => (userEdited ? setAsking(true) : void run())}
          className="bg-background hover:bg-accent press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium disabled:opacity-60 pointer-coarse:h-11"
        >
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <Sparkles className="size-3.5" aria-hidden />
          )}
          {busy ? "Gemini is writing" : "Rewrite with Gemini"}
        </button>
      )}
    </div>
  );
}
