// Shared between server code and client components (no Node.js imports here).
import { failureSentence } from "./format";

export type JobStatus =
  | "queued"
  | "downloading"
  | "uploading"
  | "processing" // GPU: transcribe (Parakeet), rank (Gemini), render
  | "transcribing" // legacy (removed Whistle engine)
  | "selecting" // legacy
  | "rendering" // legacy
  | "saving"
  | "done"
  | "failed";

export type ProgressStage =
  | "audio" // two-phase runs: the audio goes to Modal first
  | "downloading"
  | "uploading"
  | "transcribing"
  | "ranking"
  | "clips" // two-phase runs: each chosen clip's footage goes to Modal
  | "rendering"
  | "saving";

export type JobProgress = {
  stage: ProgressStage;
  stageStartedAt?: string;
  done?: number;
  total?: number;
  /** Share done (0-1): of the download, or of all clips (they render at the same time). */
  fraction?: number;
  etaSeconds?: number | null;
  /** While uploading: no data has moved for two minutes (the stuck pieces are retried). */
  stalled?: boolean | null;
  /** Two-phase runs: share of the YouTube video downloaded while the cloud transcribes and ranks. */
  download?: number | null;
};

/**
 * How the current or last run got the video to Modal: downloaded on the laptop and
 * uploaded (YouTube), or uploaded from the job folder; "audio-first": the audio went up
 * first and only each chosen clip's footage followed (two phases).
 */
export type VideoTransfer = "laptop-download" | "upload" | "audio-first";

/** Gemini API calls of a run, priced from their token counts (backend gemini_costs.py). */
export type GeminiCost = {
  usd: number;
  calls: number;
  /** Output excludes thinking; both are billed at the output price. */
  tokens: { input: number; cached: number; output: number; thinking: number };
  models?: Record<
    string,
    {
      calls: number;
      usd: number;
      input: number;
      cached: number;
      output: number;
      thinking: number;
    }
  >;
  /** Models the price table does not know (their calls count as $0). */
  unpriced?: string[];
  /** The date the price table was checked against Google's pricing page. */
  prices?: string;
};

/**
 * Estimated cost of the last run: Modal (see backend costs.py) in `usd` and `stages`,
 * Gemini in `gemini` (missing for runs before token counts were recorded). The run's
 * total is usd + gemini.usd (see runTotalUsd).
 */
export type JobCost = {
  /** Modal's part alone, so it can be checked against Modal's bill. */
  usd: number;
  gpuSeconds?: number | null;
  gpu?: string | null;
  containers?: number | null;
  /** USD per Modal stage (the job's own CPU container counts as rank). */
  stages?: Partial<Record<CostStage, number>> | null;
  /** "modal": priced with Modal's live rates; "built-in": costs.py's table. */
  rates?: "modal" | "built-in";
  gemini?: GeminiCost | null;
};

export type CostStage = "transcribe" | "rank" | "render";

/** 1 USD in INR on the day a run finished (backend fx.py). */
export type UsdInr = {
  rate: number;
  date?: string | null;
  source?: string;
  stale?: boolean;
};

/** Most replayed and SponsorBlock numbers of one run (backend runner.clip_sources). */
export type ClipSources = {
  graph: boolean;
  hotspots: number;
  clips: number;
  clipsOnHotspot: number;
  audienceAvg: number | null;
  sponsorBlock: boolean;
  /** Seconds left out per SponsorBlock category. */
  skippedSeconds: Record<string, number>;
  droppedForSponsor: number;
};

/** One run of a job (first run, re-rank or failed attempt), kept for the stats page. */
export type RunRecord = {
  /** "edit": the light editor rendered edited clips again; "post": its Rewrite (ledger only). */
  mode: "full" | "rerank" | "render" | "edit" | "post";
  status: "done" | "no-clips" | "failed";
  startedAt: string;
  finishedAt: string;
  clips: number | null;
  videoSeconds: number | null;
  /** Seconds per step; a step that did not run is missing. */
  timings: Partial<
    Record<
      | "download"
      | "upload"
      | "replay"
      | "audio"
      | "downloadWait"
      | "cut"
      | "clipUpload"
      | "endCards"
      | "save"
      | "gpu_transcribe"
      | "gpu_select"
      | "gpu_render"
      | "gpu_total"
      | "total",
      number
    >
  >;
  cost: JobCost | null;
  /** Where a failed run stopped (a progress stage such as "rendering"). */
  failedStage?: string;
  usdInr?: UsdInr | null;
  clipSources?: ClipSources;
  /** Short hash of the ranking prompts the run used. */
  promptVersion?: string | null;
  maxClips?: number;
};

/**
 * One line of the stats ledger (data/stats/runs.jsonl, written by runner.py): a run
 * plus the job it belongs to. Lines stay when the job folder is deleted.
 */
export type LedgerRun = RunRecord & {
  jobId: string;
  title: string | null;
  source: "youtube" | "upload" | null;
  youtubeUrl?: string | null;
  /** Parakeet's speed for this run (x real time), when it transcribed. */
  realTimeFactor?: number | null;
};

export type ClipDetail = {
  name: string;
  rank: number;
  score: number | null;
  title: string | null;
  hook: string | null;
  reason: string | null;
  start: number | null;
  end: number | null;
  scores?: Record<string, number> | null;
  /**
   * "fallback" = picked from the transcript because Gemini returned too few moments;
   * "replay" = cut around a replay hotspot that Gemini could not score.
   */
  source?: "gemini" | "fallback" | "replay";
  /** Gemini's rubric score (0-100) before the audience score was blended in. */
  gemini?: number | null;
  /** How much YouTube viewers replay this part: 50 = the video's median, 100 = its peak. */
  audience?: number | null;
  /** The replay hotspot (or SponsorBlock highlight) the clip contains. */
  peak?: ClipPeak | null;
  /** After a comparison: the set the kept clip came from. */
  from?: ClipSet;
  /** Text to post the clip with: written by Gemini after ranking, edited on the clips page. */
  post?: ClipPost | null;
  /** Set once the light editor moved the clip: the range the run picked (Undo goes back to it). */
  original?: ClipRange | null;
};

export type ClipRange = { start: number; end: number };

/** How a draft's ends were chosen: on sentence boundaries, or on single words. */
export type SnapMode = "sentence" | "word";

/**
 * A light-editor change saved but not rendered yet (job.json clipDrafts[clip]): a new range
 * (unpadded: where the first chosen sentence or word starts and the last one ends), and/or
 * `captions` (a caption word in the clip was fixed since it rendered).
 */
export type ClipDraft = {
  start?: number;
  end?: number;
  snap?: SnapMode;
  captions?: boolean;
  at?: string;
};

/** A caption word fixed in transcript.json (newest last); `restore` marks a fix undone. */
export type TranscriptEdit = {
  index: number;
  from: string;
  to: string;
  restore?: boolean;
  at: string;
};

/**
 * The light editor's last render run (backend editor.py): queued by the app, running, then
 * done (every clip is in place), partial (some are) or failed (none; the old clips stay).
 * `clips`: the clips it renders (a refused one is only in `errors`). v1 runs wrote one
 * `clip` and `error` instead.
 */
export type ClipEdit = {
  clips?: string[];
  /** v1: the one clip of the edit. */
  clip?: string;
  undo?: boolean;
  status: "queued" | "running" | "done" | "partial" | "failed";
  results?: Record<string, "running" | "done" | "failed">;
  errors?: Record<string, string>;
  /** Where a failed run stopped (a progress stage). */
  stage?: string;
  /** v1: why it failed. */
  error?: string;
  at?: string;
};

/** Where a clip can be marked as posted. */
export type Platform = "shorts" | "reels";

export type ClipPost = {
  /** The Shorts title (at most 100 characters). */
  title?: string;
  /** The Reel caption, also the Short's description. */
  caption?: string;
  /** With the # sign. */
  hashtags?: string[];
  /** The credit line; absent until edited (the page then shows the video's default). */
  credit?: string;
  /** When the clip was marked as posted on each platform (ISO time); null = not posted. */
  posted?: Partial<Record<Platform, string | null>>;
  /** Changed on the clips page since Gemini wrote it. */
  edited?: boolean;
};

/** "new": the clips a re-rank left in clips_new/; "previous": the live set in clips/. */
export type ClipSet = "new" | "previous";

/**
 * After a re-rank of a job that had clips (runner.py): the new set waits in clips_new/
 * while `clips` and `clipDetails` stay the previous set, until the owner keeps a choice.
 */
export type ClipComparison = {
  createdAt: string;
  new: { clips: string[]; details: ClipDetail[] };
  /** When the previous set was made. */
  previous: { at: string | null };
};

export type ClipPeak = {
  id: string;
  rank: number;
  kind: "replay" | "highlight";
  center: number;
  value?: number | null;
};

/** One replay hotspot found in the Most replayed graph (backend replay.py). */
export type ReplayPeak = {
  start: number;
  end: number;
  center: number;
  value: number;
  lift: number;
  rank: number;
};

export type SponsorSegment = {
  start: number;
  end: number;
  category: string;
};

/** job.json "replay": YouTube's Most replayed graph and SponsorBlock, read by the runner. */
export type JobReplay = {
  fetchedAt?: string;
  available: boolean;
  /** [start, end, intensity 0-1] for each of the (usually 100) segments. */
  heatmap: [number, number, number][];
  peaks: ReplayPeak[];
  chapters?: { start: number; end: number; title: string }[];
  duration?: number | null;
  sponsor?: { segments: SponsorSegment[]; highlight: number | null } | null;
  errors?: string[];
};

export type JobRanking = {
  model?: string;
  modelUsed?: string;
  /** The model(s) that proposed the moments, when not the judge's (GEMINI_PROPOSE_MODEL). */
  proposedBy?: string;
  returned?: number;
  valid?: number;
  fallback?: number;
  errors?: string[];
  timedOut?: boolean;
  seconds?: number;
  replay?: {
    available?: boolean;
    hotspots?: number;
    skips?: number;
    droppedForSponsor?: number;
    cutInCode?: number;
    chosenOnHotspot?: number;
    weight?: number;
  };
};

export type Job = {
  id: string;
  source: "upload" | "youtube";
  title: string;
  youtubeUrl: string | null;
  status: JobStatus;
  message: string | null;
  error: string | null;
  clips: string[];
  createdAt: string;
  updatedAt: string;
  pid?: number;
  progress?: JobProgress | null;
  failedStage?: string;
  /** Clips that failed to render in the last run (runner.py: one line each). */
  clipErrors?: string[];
  /** Set when the owner cancelled the run (runner.py --cancel); cleared by the next run. */
  cancelledAt?: string | null;
  engine?: {
    transcriber?: string;
    gpu?: string | null;
    parakeet?: { audioSeconds?: number; realTimeFactor?: number } | null;
  };
  timings?: Record<string, number | boolean>;
  cost?: JobCost | null;
  clipDetails?: ClipDetail[];
  /** Clips already saved by a running full run (runner.py), best first; null once the run ends. */
  liveClips?: ClipDetail[] | null;
  /** "new" while a re-rank saves its clips into clips_new/ (they are served with ?set=new). */
  liveClipsSet?: "new" | null;
  /** Every clip a running run will make (rank, title, times), from the moment the ranking is
   *  known (runner.py), so each gets a titled slot until it is saved; null once the run ends. */
  plannedClips?: ClipDetail[] | null;
  /** A re-rank's new clips waiting to be compared with the previous ones; null once chosen. */
  comparison?: ClipComparison | null;
  /** When the last comparison was applied. */
  comparedAt?: string;
  ranking?: JobRanking;
  reranks?: number;
  /**
   * What the current or last run did: a full run, a re-rank of the saved transcript,
   * Render again (the last run's moments rendered once more, no Gemini), or the light
   * editor rendering edited clips again.
   */
  mode?: "full" | "rerank" | "render" | "edit";
  /** The light editor's last render run (see ClipEdit); null once cancelled. */
  clipEdit?: ClipEdit | null;
  /** Light-editor changes not rendered yet, per clip name; absent or null when none. */
  clipDrafts?: Record<string, ClipDraft> | null;
  /** Caption words fixed in transcript.json, newest last. */
  transcriptEdits?: TranscriptEdit[];
  /** How the last Rewrite of a clip's post text went (backend editor.py). */
  postRewrite?: {
    clip: string;
    status: "done" | "failed";
    error?: string;
    at?: string;
  } | null;
  /** When the current or last run was started (createdAt for the first run). */
  queuedAt?: string;
  rerankedAt?: string;
  /** Derived by the server: transcript on disk and the video can be had, job not running. */
  canRerank?: boolean;
  /** Derived by the server: no clips, but the last run's moments and transcript are saved. */
  canRenderAgain?: boolean;
  /** Derived by the server: an upload whose video is gone (not kept); re-rank asks for the file again. */
  rerankNeedsFile?: boolean;
  videoTransfer?: VideoTransfer | null;
  /** Written by the runner after a successful run: the video is kept on the laptop for re-ranks. */
  keptVideo?: boolean;
  /** Derived by the server: a cover image is available at /api/media/<id>/thumbnail. */
  hasThumbnail?: boolean;
  /** Derived by the server: changes when the clip files are replaced (for caching). */
  clipsVersion?: string;
  /** Derived by the server: per clip file, its modified time (base 36), for caching.
   *  Keyed by clip name for the live set and "new/<clip name>" for a re-rank's new set. */
  clipVersions?: Record<string, string>;
  /** Content fingerprint of an uploaded video (see lib/fingerprint.ts). */
  fingerprint?: string;
  /** Every run of this job, oldest first (runner.py; older jobs: --backfill-stats). */
  runs?: RunRecord[];
  /** Video facts saved by the runner (YouTube jobs). */
  meta?: { channel?: string | null; duration?: number | null } | null;
  /** Most replayed graph and SponsorBlock segments (YouTube jobs; left out of job lists). */
  replay?: JobReplay | null;
  /** Set by the runner when yt-dlp couldn't fully read YouTube's player for this video's
   *  download (formats missing, or none); cleared by a later download that could. */
  youtubeTrouble?: YoutubeTrouble | null;
};

export type YoutubeTrouble = {
  /** yt-dlp's warning, one line. */
  warning: string;
  /** The download failed on it (no formats left). */
  failed: boolean;
  /** The downloaded video's height in pixels, when it came down. */
  height: number | null;
  format: string | null;
  ytdlp: string | null;
  at: string;
};

export const ACTIVE_STATUSES: JobStatus[] = [
  "queued",
  "downloading",
  "uploading",
  "processing",
  "transcribing",
  "selecting",
  "rendering",
  "saving",
];

export const isActive = (job: { status: JobStatus }) =>
  ACTIVE_STATUSES.includes(job.status);

/** The fields the progress helpers in format.ts read (a Job or a JobSummary). */
export type StageJob = Pick<
  Job,
  "status" | "progress" | "videoTransfer" | "source" | "mode"
> &
  /** A Job's light-editor run (how many clips it renders); a JobSummary has none. */
  Partial<Pick<Job, "clipEdit">>;

/**
 * What the video list reads of a job: much smaller than a Job (no clip details, runs,
 * ranking or replay graph), so the list poll and the home page's HTML stay small.
 */
export type JobSummary = StageJob & {
  id: string;
  title: string;
  createdAt: string;
  clipCount: number;
  hasThumbnail: boolean;
  /** Length of the video, when known (YouTube metadata or the transcript). */
  durationSeconds: number | null;
  /** A re-rank's new clips wait for the owner to choose which clips to keep. */
  choosing?: boolean;
  /** How many new clips that re-rank made (with choosing). */
  newClipCount?: number;
  /** The last run was a re-rank that made no new set (rerankOutcome). */
  rerankOutcome?: RerankOutcome;
  /** Score of the best clip (0-100), and whether Gemini scored it (not a fallback pick). */
  bestScore?: number | null;
  bestFromGemini?: boolean;
  /** How many of the live clips are marked posted on Shorts or Reels (or both). */
  postedCount?: number;
  /** The last run was the light editor's: which clips it rendered and how many made it. */
  edit?: EditOutcome | null;
  /** Where a failed run stopped, and why, in words (failureSentence). */
  failedStage?: string | null;
  failure?: string | null;
  /** The failed run was cancelled by the owner, not broken. */
  cancelled?: boolean;
};

export type RerankOutcome = "no-clips" | "failed" | null;

/**
 * The light editor's run: the numbers of the clips it renders (1 = first), how many are in
 * place and how many failed, every clip it was asked for that is unchanged (failed or
 * refused), and whether it was an Undo.
 */
export type EditOutcome = {
  clips: number[];
  ok: number;
  failed: number;
  unchanged: number[];
  undo: boolean;
};

/** The clip's place on the page: clip_2.mp4 is clip 3. */
export function clipNumber(name: string) {
  const match = /^clip_(\d+)\.mp4$/.exec(name);
  return match ? Number(match[1]) + 1 : 0;
}

/** The clips a light-editor run renders (v1 runs named one `clip`). */
export function editClips(edit: ClipEdit | null | undefined): string[] {
  if (!edit) return [];
  if (Array.isArray(edit.clips)) return edit.clips;
  return edit.clip ? [edit.clip] : [];
}

/**
 * The light editor's run, when it was the last run (finished or not): which clips and how
 * they came out (backend notify.edit_outcome reads it the same way). Null for any other run.
 */
export function editOutcome(
  job: Pick<Job, "mode" | "clipEdit">,
): EditOutcome | null {
  const edit = job.clipEdit;
  if (job.mode !== "edit" || !edit) return null;
  const names = editClips(edit);
  const result = (name: string) =>
    edit.results?.[name] ??
    (edit.status === "done"
      ? "done"
      : edit.status === "failed"
        ? "failed"
        : "running");
  const ok = names.filter((name) => result(name) === "done");
  const failed = names.filter((name) => result(name) === "failed");
  const refused = Object.keys(edit.errors ?? {}).filter(
    (name) => !names.includes(name),
  );
  return {
    clips: names.map(clipNumber),
    ok: ok.length,
    failed: failed.length,
    unchanged: [...failed, ...refused].map(clipNumber).sort((a, b) => a - b),
    undo: !!edit.undo,
  };
}

/** A light-editor run's notification heading (backend notify.edit_heading says the same). */
export function editHeading(edit: EditOutcome) {
  const { clips, ok, unchanged } = edit;
  if (ok > 0 && ok === clips.length)
    return ok === 1
      ? `Clip ${clips[0]} is ready again`
      : `${ok} clips are ready again`;
  if (ok > 0) return `${ok} of ${clips.length} clips are ready again`;
  const asked = clips.length ? clips : unchanged;
  return asked.length === 1
    ? `Couldn't render clip ${asked[0]} again`
    : "Couldn't render the edited clips";
}

/**
 * What a finished light-editor run made, in the banner's and toast's words: "Clip 3
 * rendered again", "3 clips rendered again", "2 of 3 clips rendered again; clip 4 is
 * unchanged" (backend editor._finished_message says the same).
 */
export function editedText(edit: EditOutcome) {
  const { clips, ok, unchanged, undo } = edit;
  if (ok === clips.length) {
    if (clips.length > 1) return `${ok} clips rendered again`;
    return undo
      ? `Clip ${clips[0]} is back to its original range`
      : `Clip ${clips[0]} rendered again`;
  }
  const still = unchanged.filter((n) => clips.includes(n));
  return `${ok} of ${clips.length} clips rendered again; ${clipList(still)} ${still.length === 1 ? "is" : "are"} unchanged`;
}

/** "clip 4", "clips 4 and 5", "clips 2, 4 and 5". */
export function clipList(numbers: number[]) {
  if (numbers.length === 1) return `clip ${numbers[0]}`;
  return `clips ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}

/** The clips with an unrendered light-editor change, in page order. */
export function draftClips(job: Pick<Job, "clipDrafts" | "clips">): string[] {
  const drafts = job.clipDrafts ?? {};
  return job.clips.filter((clip) => drafts[clip]);
}

/**
 * A re-rank that made no new set: it found nothing ("no-clips") or "failed". The job keeps
 * its previous clips (and then reads "done"), so its clip count says nothing about the
 * run. Null for any other run (backend notify.rerank_outcome says the same).
 */
export function rerankOutcome(job: Job): RerankOutcome {
  if (job.comparison) return null;
  const last = job.runs?.at(-1);
  if (last?.mode !== "rerank") return null;
  return last.status === "no-clips" || last.status === "failed"
    ? last.status
    : null;
}

export function toJobSummary(job: Job, hasThumbnail: boolean): JobSummary {
  return {
    id: job.id,
    source: job.source,
    title: job.title,
    status: job.status,
    createdAt: job.createdAt,
    mode: job.mode,
    progress: job.progress ?? null,
    videoTransfer: job.videoTransfer ?? null,
    clipCount: job.clips.length,
    hasThumbnail,
    durationSeconds:
      job.meta?.duration ?? job.engine?.parakeet?.audioSeconds ?? null,
    choosing: !!job.comparison,
    newClipCount: job.comparison?.new.clips.length ?? 0,
    rerankOutcome: rerankOutcome(job),
    edit: editOutcome(job),
    ...bestClip(job),
    postedCount: postedCount(job),
    failedStage: job.status === "failed" ? (job.failedStage ?? null) : null,
    // A cancelled run needs no reason under "Cancelled at <step>".
    failure:
      job.status === "failed" && !job.cancelledAt ? failureSentence(job) : null,
    cancelled: job.status === "failed" && !!job.cancelledAt,
  };
}

/** Live clips marked posted on at least one platform, for the row's "2 of 5 posted". */
function postedCount(job: Job) {
  const live = new Set(job.clips);
  return (job.clipDetails ?? []).filter(
    (d) =>
      live.has(d.name) && Object.values(d.post?.posted ?? {}).some(Boolean),
  ).length;
}

/** The top-scored clip of the live set, for the row's score chip. */
function bestClip(job: Job) {
  let best: ClipDetail | null = null;
  for (const detail of job.clipDetails ?? []) {
    if (detail.score == null) continue;
    if (!best || detail.score > (best.score ?? -1)) best = detail;
  }
  if (!best || !job.clips.length) return { bestScore: null };
  return {
    bestScore: Math.round(best.score ?? 0),
    bestFromGemini: (best.source ?? "gemini") === "gemini",
  };
}
