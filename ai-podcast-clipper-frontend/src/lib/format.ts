import type { Job, ProgressStage, StageJob, YoutubeTrouble } from "./job-types";

export function relativeTime(iso: string, now = Date.now()) {
  const seconds = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

export function clipLength(seconds: number) {
  const s = Math.round(seconds);
  return s < 60
    ? `${s} s`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function timecode(seconds: number) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}

export function duration(seconds: number) {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Step and run times: "45 s", "6 min 41 s", "20 min". */
export function stepTime(seconds: number) {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  if (s >= 600) return `${Math.round(s / 60)} min`;
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

export function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A token count, short: "950", "34k", "1.2M". */
export function tokenCount(n: number) {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`;
  }
  const m = n / 1_000_000;
  return `${m < 10 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}M`;
}

/** An amount kept in both currencies: INR at the rate of the day it was spent. */
export type Money = { usd: number; inr: number | null };

/** "$0.11" or "₹10.34"; "<$0.01" / "<₹0.01" for tiny amounts. Falls back to dollars
 * when no rupee rate is known. */
export function formatMoney(value: Money, currency: "usd" | "inr") {
  if (currency === "inr" && value.inr !== null) {
    const inr = value.inr;
    if (inr > 0 && inr < 0.01) return "<₹0.01";
    return `₹${inr.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (value.usd > 0 && value.usd < 0.005) return "<$0.01";
  return `$${value.usd.toFixed(2)}`;
}

/** Share of the rendering step that is done (0-1), or null when unknown. */
export function renderShare(job: StageJob): number | null {
  const p = job.progress;
  if (currentStage(job) !== "rendering" || !p?.total) return null;
  if (typeof p.fraction === "number")
    return Math.min(1, Math.max(0, p.fraction));
  return (p.done ?? 0) / p.total;
}

const TRANSFER_STAGES: (ProgressStage | "queued")[] = [
  "audio",
  "downloading",
  "uploading",
  "clips",
];

/** Share of the download or the upload done (0-1), while it runs. */
export function transferShare(job: StageJob) {
  const p = job.progress;
  if (
    !TRANSFER_STAGES.includes(currentStage(job)) ||
    typeof p?.fraction !== "number"
  )
    return null;
  return Math.min(1, Math.max(0, p.fraction));
}

type Step = { stage: ProgressStage; label: string };

/** The name of each step, the same on the progress rail, the video list and the stats. */
export const STEP_LABELS: Record<ProgressStage, string> = {
  audio: "Send audio",
  transcribing: "Transcribe",
  ranking: "Find moments",
  downloading: "Download",
  clips: "Send clips",
  uploading: "Upload",
  rendering: "Render",
  saving: "Save",
};

const step = (stage: ProgressStage): Step => ({
  stage,
  label: STEP_LABELS[stage],
});

/**
 * Steps shown in the progress strip, in order. A YouTube video is downloaded on the
 * laptop, then uploaded; an uploaded MP4 is only uploaded. A two-phase run ("audio-first")
 * sends the audio, transcribes and ranks while a YouTube video downloads, then sends
 * only the chosen clips' footage.
 */
export function stepsFor(job: StageJob): Step[] {
  if (job.videoTransfer === "audio-first") {
    const steps = (
      [
        "audio",
        "transcribing",
        "ranking",
        "downloading",
        "clips",
        "rendering",
        "saving",
      ] as const
    ).map(step);
    // Render again and the light editor's edits render saved moments: no audio, no ranking.
    const rendersOnly = job.mode === "render" || job.mode === "edit";
    return steps.filter((step) => {
      if (step.stage === "audio" || step.stage === "transcribing")
        return job.mode !== "rerank" && !rendersOnly;
      if (step.stage === "ranking") return !rendersOnly;
      if (step.stage === "downloading") return job.source === "youtube";
      return true;
    });
  }
  const steps = (
    [
      "downloading",
      "uploading",
      "transcribing",
      "ranking",
      "rendering",
      "saving",
    ] as const
  ).map(step);
  const transfer =
    job.videoTransfer ??
    (job.source === "youtube" ? "laptop-download" : "upload");
  return steps.filter((step) => {
    if (step.stage === "downloading") return transfer !== "upload";
    if (step.stage === "transcribing") return job.mode !== "rerank";
    return true;
  });
}

/** ", downloading the video meanwhile, 40%" while a two-phase run overlaps the two. */
function meanwhileText(job: StageJob) {
  const share = job.progress?.download;
  return typeof share === "number"
    ? `, downloading the video meanwhile, ${Math.round(share * 100)}%`
    : "";
}

function percent(p: StageJob["progress"]) {
  return typeof p?.fraction === "number"
    ? `, ${Math.round(p.fraction * 100)}%`
    : "";
}

/** Current stage of an active job, also for runners that predate `progress`. */
export function currentStage(job: StageJob): ProgressStage | "queued" {
  if (job.progress?.stage) return job.progress.stage;
  switch (job.status) {
    case "downloading":
      return "downloading";
    case "uploading":
      return "uploading";
    case "transcribing":
      return "transcribing";
    case "selecting":
      return "ranking";
    case "rendering":
      return "rendering";
    case "processing":
      return "transcribing";
    case "saving":
      return "saving";
    default:
      return "queued";
  }
}

/**
 * What the run is doing, in a sentence. `withDownload: false` leaves out the video
 * download that runs alongside the cloud stage (the progress strip shows it on its own row).
 * `seconds`, the video's length when known, says how much there is to work through while
 * transcribing and ranking ("Transcribing 38 min of audio"): those stages report no share.
 */
export function stageSentence(
  job: StageJob,
  {
    withDownload = true,
    seconds = null,
  }: { withDownload?: boolean; seconds?: number | null } = {},
) {
  const length = seconds != null && seconds > 0 ? duration(seconds) : null;
  const stage = currentStage(job);
  const p = job.progress;
  const meanwhile = withDownload ? meanwhileText : () => "";
  switch (stage) {
    case "queued":
      return "Starting";
    case "audio":
      return typeof p?.fraction === "number"
        ? `Sending the audio to Modal${percent(p)}${meanwhile(job)}`
        : "Getting the audio";
    case "clips":
      return typeof p?.fraction === "number"
        ? `Sending the clips to Modal${percent(p)}`
        : "Cutting the clips";
    case "downloading":
      return typeof p?.fraction === "number"
        ? `Downloading from YouTube, ${Math.round(p.fraction * 100)}%`
        : "Downloading from YouTube";
    case "uploading": {
      const done =
        typeof p?.fraction === "number"
          ? `Uploading to Modal, ${Math.round(p.fraction * 100)}%`
          : "Uploading to Modal";
      return p?.stalled
        ? `${done}: no data moving, retrying the stuck parts`
        : done;
    }
    case "transcribing":
      return length
        ? `Transcribing ${length} of audio${meanwhile(job)}`
        : `Transcribing${meanwhile(job)}`;
    case "ranking":
      return length
        ? `Gemini is reading ${length} of transcript${meanwhile(job)}`
        : `Finding the best moments${meanwhile(job)}`;
    case "rendering":
      if (job.mode === "edit" && editCount(job) <= 1)
        return "Rendering the clip";
      if (job.mode === "edit" && !p?.total)
        return `Rendering ${editCount(job)} clips`;
      if (!p?.total) return "Rendering clips";
      // Clips render at the same time; older runners rendered one after another.
      if (typeof p.fraction === "number") {
        const done = p.done ?? 0;
        if (done === 0)
          return p.total === 1
            ? "Rendering 1 clip"
            : `Rendering ${p.total} clips`;
        return `Rendering clips, ${done} of ${p.total} ready`;
      }
      return `Rendering clip ${Math.min((p.done ?? 0) + 1, p.total)} of ${p.total}`;
    case "saving":
      return savingText(job);
  }
}

/** How many clips the light editor's run renders (its progress may not say yet). */
function editCount(job: StageJob) {
  return job.progress?.total ?? job.clipEdit?.clips?.length ?? 1;
}

/** The light editor saves one clip or several. */
function savingText(job: StageJob) {
  if (job.mode !== "edit") return "Saving clips";
  return editCount(job) > 1 ? "Saving the clips" : "Saving the clip";
}

/** A few words for the browser tab: "Transcribing", "Sending audio, 45%", "Rendering, 2 of 5 ready". */
export function shortStage(job: StageJob) {
  const p = job.progress;
  const share =
    typeof p?.fraction === "number" ? `, ${Math.round(p.fraction * 100)}%` : "";
  switch (currentStage(job)) {
    case "queued":
      return "Starting";
    case "audio":
      return `Sending audio${share}`;
    case "downloading":
      return `Downloading${share}`;
    case "uploading":
      return `Uploading${share}`;
    case "transcribing":
      return "Transcribing";
    case "ranking":
      return "Finding moments";
    case "clips":
      return `Sending clips${share}`;
    case "rendering":
      return p?.total && p.done
        ? `Rendering, ${p.done} of ${p.total} ready`
        : "Rendering";
    case "saving":
      return savingText(job);
  }
}

/**
 * Index of the step a failed run stopped at, or -1 when it can't be placed (the runner
 * writes "processing" or "starting" when it failed outside a known stage).
 */
export function failedStepIndex(job: Job) {
  return stepsFor(job).findIndex((s) => s.stage === job.failedStage);
}

/** Plain-language reason for a failed job. */
export function failureSentence(job: Job) {
  if (job.cancelledAt)
    return "You cancelled this video. Try again to pick up where it stopped.";
  const error = (job.error ?? "").toLowerCase();
  if (error.includes("sign in") || error.includes("not a bot"))
    return "YouTube asked twice, a minute apart, to confirm this computer isn't a bot. It usually clears within minutes: try again then. If it keeps happening, set up YouTube cookies (YTDLP_COOKIES_FILE in the backend .env).";
  if (error.includes("python not found"))
    return "The backend Python environment wasn't found. Create the backend .venv or set RUNNER_PYTHON in .env.";
  if (error.includes("modal deploy"))
    return "The Modal app is older than this version. Run modal deploy main.py in the backend folder, then try again.";
  if (error.includes("stopped unexpectedly"))
    return "The job stopped unexpectedly. Try again.";
  const where: Record<string, string> = {
    audio: "Couldn't send the audio to Modal.",
    downloading: "Couldn't download this video.",
    uploading: "Couldn't upload the video to Modal.",
    clips: "Couldn't send the clips to Modal.",
    transcribing: "Transcription failed on the GPU.",
    ranking: "Finding moments failed.",
    rendering: "Rendering the clips failed.",
    saving: "Couldn't save the finished clips.",
  };
  return (
    where[job.failedStage ?? ""] ?? "Something went wrong while processing."
  );
}

/** A YouTube job keeps its link as the title until the download names it. */
export function displayTitle(job: { title: string }) {
  return job.title.replace(/^https?:\/\/(www\.)?/, "");
}

export function fallbackCount(job: Job) {
  // Transcript picks, and clips cut around a replay hotspot that Gemini could not score.
  return (job.clipDetails ?? []).filter(
    (d) => d.source === "fallback" || d.source === "replay",
  ).length;
}

/**
 * The video page's note when yt-dlp couldn't fully read YouTube's player for this
 * video's download (the runner's job.json "youtubeTrouble").
 */
export function youtubeTroubleText(trouble: YoutubeTrouble) {
  const version = trouble.ytdlp ? `yt-dlp ${trouble.ytdlp}` : "yt-dlp";
  const start = `YouTube changed its player and ${version} can't fully read it yet`;
  if (trouble.failed)
    return `${start}, so the download failed. Try again in about 10 minutes: the app checks for a newer yt-dlp first.`;
  const next = "The next YouTube video checks for a newer yt-dlp first.";
  if (trouble.height && trouble.height >= 1080)
    return `${start}. This video still came down at ${trouble.height}p, so its clips are not affected. ${next}`;
  if (trouble.height)
    return `${start}, so this video came down at only ${trouble.height}p and its clips may be less sharp. ${next}`;
  return `${start}. ${next}`;
}
