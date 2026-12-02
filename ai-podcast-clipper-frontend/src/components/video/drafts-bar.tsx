"use client";

import { Clapperboard, Loader2, Scissors } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { jobsChanged } from "~/lib/job-sync";
import { InlineConfirm } from "../ui/inline-confirm";

/**
 * Above the clips: how many clips have light-editor changes not rendered yet, with one
 * button that renders them all in one run (in parallel on Modal) and Discard all, which
 * asks first. Shown while the video is idle and no re-rank waits for a choice.
 */
export function DraftsBar({
  jobId,
  clips,
  onRender,
}: {
  jobId: string;
  clips: string[];
  onRender: () => Promise<boolean>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState<"render" | "discard" | null>(null);
  const n = clips.length;
  const what = n === 1 ? "1 clip" : `${n} clips`;

  const render = async () => {
    setBusy("render");
    const ok = await onRender();
    setBusy(null);
    if (ok)
      toast.success(`Rendering ${what} again`, {
        description:
          "About 2 minutes, all at once. The current clips stay until the new ones are ready.",
      });
  };
  const discard = async () => {
    setBusy("discard");
    try {
      const response = await fetch(`/api/jobs/${jobId}/edits`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? `HTTP ${response.status}`);
      }
      await jobsChanged(jobId);
      setAsking(false);
    } catch (error) {
      toast.error("Couldn't discard the changes", {
        description: (error as Error).message,
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="bg-tally-soft flex flex-col gap-3 rounded-lg px-3.5 py-3 text-sm sm:flex-row sm:items-center">
      {asking ? (
        <InlineConfirm
          question={`Discard the changes to ${what}? Caption fixes stay in the transcript.`}
          confirmLabel="Discard"
          keepLabel="Keep them"
          busy={busy === "discard"}
          onConfirm={() => void discard()}
          onKeep={() => setAsking(false)}
        />
      ) : (
        <>
          <p className="flex flex-1 items-center gap-2 leading-relaxed">
            <Scissors
              className="text-tally-ink dark:text-tally hidden size-4 shrink-0 sm:block"
              aria-hidden
            />
            {what} edited, not rendered yet
          </p>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void render()}
              className="bg-foreground text-background hover:bg-foreground/85 press inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-60 pointer-coarse:h-11"
            >
              {busy === "render" ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Clapperboard className="size-4" aria-hidden />
              )}
              Render {what}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setAsking(true)}
              className="text-foreground/80 hover:text-foreground hover:bg-background/60 press inline-flex h-9 items-center rounded-lg px-3 text-sm font-medium disabled:opacity-60 pointer-coarse:h-11"
            >
              Discard all
            </button>
          </div>
        </>
      )}
    </div>
  );
}
