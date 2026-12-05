"use client";

import { Check, Copy, Loader2, RotateCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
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

const field =
  "bg-muted/60 focus-visible:ring-ring w-full rounded-lg border px-3 py-2 text-sm leading-snug outline-none focus-visible:ring-2 read-only:opacity-80";

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

/**
 * The clip's post text (title, caption, hashtags, credit) and how to post it by hand: for
 * Shorts, Copy title and Copy description (YouTube has a box for each); for Reels, Copy
 * caption (Instagram has one). Each platform's Posted toggle sits beside its buttons.
 * Read-only for a re-rank's new set (until it is kept) and while the video runs.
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
  const [copied, setCopied] = useState<string | null>(null);
  const id = useId();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1500);
    } catch {
      toast.error("Couldn't copy to the clipboard");
    }
  };

  const body = postBody(draft);
  const copyFor: Record<
    Platform,
    { key: string; label: string; text: string }[]
  > = {
    shorts: [
      { key: "shorts-title", label: "title", text: draft.title.trim() },
      { key: "shorts-body", label: "description", text: body },
    ],
    reels: [{ key: "reels-body", label: "caption", text: body }],
  };

  const rows: {
    key: keyof PostDraft;
    label: string;
    multiline?: boolean;
    limit?: number;
    placeholder?: string;
  }[] = [
    {
      key: "title",
      label: "Title",
      limit: POST_LIMITS.title,
      placeholder: "Shorts title",
    },
    {
      key: "caption",
      label: "Caption",
      multiline: true,
      placeholder: "What the viewer gets, then a question",
    },
    { key: "hashtags", label: "Hashtags", placeholder: "#podcast #startups" },
    {
      key: "credit",
      label: "Credit",
      placeholder: "Clip from <show>, full episode: <link>",
    },
  ];

  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-3">
      <h3 id={`${id}-heading`} className="text-sm font-semibold">
        Post
      </h3>
      {rewrite && <RewriteRow {...rewrite} api={api} />}
      {!editable && readOnlyNote ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {readOnlyNote}
        </p>
      ) : !hasPost ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Gemini wrote no text for this clip. Type your own; it saves as you go.
        </p>
      ) : null}

      {rows.map((row) => {
        const inputId = `${id}-${row.key}`;
        const value = draft[row.key];
        const over = row.limit != null && value.length > row.limit;
        return (
          <div key={row.key} className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor={inputId}
                className="text-muted-foreground text-xs font-medium"
              >
                {row.label}
              </label>
              {row.limit != null && (
                <span
                  className={cn(
                    "tabular text-xs",
                    over ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {value.length}/{row.limit}
                </span>
              )}
            </div>
            {row.multiline ? (
              <textarea
                id={inputId}
                value={value}
                rows={4}
                readOnly={!editable}
                maxLength={POST_LIMITS.caption}
                placeholder={row.placeholder}
                onChange={(e) => edit(row.key, e.target.value)}
                onBlur={() => leave(row.key)}
                className={cn(field, "resize-y")}
              />
            ) : (
              <input
                id={inputId}
                type="text"
                value={value}
                readOnly={!editable}
                maxLength={row.limit ?? POST_LIMITS.credit}
                placeholder={row.placeholder}
                onChange={(e) => edit(row.key, e.target.value)}
                onBlur={() => leave(row.key)}
                className={cn(field, "h-9 pointer-coarse:h-11")}
              />
            )}
          </div>
        );
      })}

      <div className="divide-y rounded-lg border">
        {PLATFORMS.map((platform) => {
          const at = posted[platform.id];
          return (
            <div
              key={platform.id}
              role="group"
              aria-label={platform.label}
              className="space-y-2 px-3 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{platform.label}</span>
                <button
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
                  Posted
                  <span className="sr-only"> on {platform.label}</span>
                  {at && (
                    <span className="text-muted-foreground tabular font-normal">
                      {shortDate(at)}
                    </span>
                  )}
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {copyFor[platform.id].map((item) => {
                  const done = copied === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      disabled={!item.text}
                      onClick={() => void copy(item.key, item.text)}
                      className="bg-muted hover:bg-accent press inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium disabled:opacity-40 pointer-coarse:h-11"
                    >
                      {done ? (
                        <Check className="pop-in size-3.5" aria-hidden />
                      ) : (
                        <Copy className="size-3.5" aria-hidden />
                      )}
                      {done ? "Copied" : `Copy ${item.label}`}
                      <span className="sr-only"> for {platform.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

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
    </section>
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
