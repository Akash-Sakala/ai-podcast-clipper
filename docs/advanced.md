# Advanced usage

Everything beyond setup and everyday use. Backend commands run from `ai-podcast-clipper-backend` with the venv active (`.venv\Scripts\Activate.ps1`).

- [Where files are](#where-files-are)
- [Settings](#settings)
- [When to redeploy](#when-to-redeploy)
- [Command line](#command-line)
- [How a job runs](#how-a-job-runs)
- [Fallbacks to the whole video](#fallbacks-to-the-whole-video)
- [Where the video goes](#where-the-video-goes)
- [Most replayed and SponsorBlock](#most-replayed-and-sponsorblock)
- [Re-rank](#re-rank)
- [Light editor](#light-editor)
- [End-credit card](#end-credit-card)
- [Post text](#post-text)
- [Preview ranking locally](#preview-ranking-locally)
- [Stats page](#stats-page)
- [Interface: motion and touch](#interface-motion-and-touch)
- [Choose a GPU](#choose-a-gpu)
- [Test deployment](#test-deployment)
- [Logs](#logs)
- [Launcher and app window](#launcher-and-app-window)
- [Only this computer](#only-this-computer)
- [Cancel or delete a video](#cancel-or-delete-a-video)
- [Tests and CI](#tests-and-ci)
- [YouTube cookies](#youtube-cookies)
- [Troubleshooting](#troubleshooting)

## Where files are

Each video is a job folder in `%LOCALAPPDATA%\ai-podcast-clipper\data\jobs\<job id>\` (outside OneDrive; `DATA_DIR` in the frontend `.env` overrides it). The launcher's log is `%LOCALAPPDATA%\ai-podcast-clipper\app.log`. The last yt-dlp check is beside it in `ytdlp-update.json` (see [yt-dlp updates](#yt-dlp-updates)).

| File | Contents |
|---|---|
| `job.json` | Status, progress, clip details, the Gemini `ranking` report, `runs` (the history of every run), `replay`, the light editor's `clipDrafts`, `transcriptEdits`, `clipEdit` and `postRewrite`, and run state such as `pendingSave` and `modalCallId` (see [job.json fields](#jobjson-fields)) |
| `input.mp4` | An uploaded video, only until its run finishes (kept after a failed run, for **Try again**); a successful run moves it to the kept videos. YouTube videos download to a temp folder instead (see [Where the video goes](#where-the-video-goes)) |
| `thumbnail.jpg` | Cover in the video list: YouTube's own thumbnail, or a frame from an uploaded video |
| `transcript.json` | Word-level Parakeet transcript, saved as soon as phase 1 has transcribed (reused by Re-rank and **Try again**); the light editor's caption fixes change words in it |
| `moments.json` | Every candidate moment with its scores and reason (an edited clip's moment also has `original`, the range the run picked) |
| `clips/clip_0.mp4` … | Finished clips, `clip_0` = best |
| `clips/clip_0.jpg` … | Poster still for each clip, shown before the clip loads |
| `clips_new/`, `moments.json.new` | After a re-rank, until you choose: the new clips and their moments (see [Re-rank](#re-rank)) |
| `clips_final/`, `clips_previous/` | Only while chosen clips are kept: the final set being staged, and the old clips while they are swapped file by file |
| `clips_edit/` | Only while the light editor saves its new clips, before each replaces its old one |
| `edit-spec.json` | Only from the light editor's **Render** until the runner reads it: the clips to render |
| `runner.log` | Everything the runner printed; check this first when a job fails |

The stats page has its own file, `data/stats/runs.jsonl`: one line per run, kept when a video's job folder is deleted (see [Stats page](#stats-page)). Beside it, `data/stats/edits.jsonl` logs every rendered light-editor edit (see [Light editor](#light-editor)). `data/reveal.json` records which clip set of each video has been shown, so the clips-ready reveal plays once (see [Interface](#interface-motion-and-touch)).

On Modal, each job has a folder in the `ai-podcast-clipper-jobs` volume, removed when the run ends:

| Path | Contents |
|---|---|
| `/<job id>/audio.m4a` (or `audio.flac`) | The video's audio, uploaded first: phase 1's input |
| `/<job id>/input.mp4` | The whole video, only on a [fallback](#fallbacks-to-the-whole-video) |
| `/<job id>/transcript.json`, `moments.json` | Phase 1's output (a re-rank uploads `transcript.json`) |
| `/<job id>/footage/clip_N.mp4` | The stream-copied footage of clip N: phase 2's input |
| `/<job id>/clips/clip_N.mp4` | Finished clips, written by each renderer itself |

To delete a video use the bin icon on its page (see [Cancel or delete a video](#cancel-or-delete-a-video)); its cost and times stay on the stats page.

## Settings

Backend settings live in `ai-podcast-clipper-backend/.env` (copied from `.env.example`, git-ignored). Values set in the shell override the file. Each row below says when it takes effect:

- **runner**: read by `runner.py` when a run starts, no redeploy.
- **deploy**: read by `modal deploy main.py`, so deploy again after changing it (see [When to redeploy](#when-to-redeploy)).

The app's **Settings page** (gear icon) saves `data/settings.json`. **Clips:** clips per video (3-8), Viewer replays, skip sponsor reads (`sponsorBlock`), credit the episode at the end (`endCard`). **App:** currency, Clip editor (`clipEditor`, off by default: the clip viewer's Edit tab, see [Light editor](#light-editor)), done notifications (with Test). **Storage:** kept videos. **Viewer replays** sets two keys at once: Off = `mostReplayed: false` (the weight is left as it was); Light, Balanced and Strong = `mostReplayed: true` with `replayWeight` 0.2, 0.4 and 0.6. A weight saved between steps (from the `.env` or an older version) shows as the nearest step and is used as saved until a step is chosen. The runner reads the file before every run, and its values win over `MOST_REPLAYED`, `SPONSORBLOCK`, `REPLAY_WEIGHT` and `END_CARD` below (the weight is capped at 0.6 there). The YouTube downloader appears under App only when it needs attention (see [yt-dlp updates](#yt-dlp-updates)); with costs in rupees, the Stats page names the day's rate and its source at the bottom.

| Setting | Default | When | Meaning |
|---|---|---|---|
| `YOUTUBE_IPV4` | `on` | runner | Download YouTube videos over IPv4, which avoids repeated timeouts to one YouTube server on a broken IPv6 route. `off` lets the system choose |
| `MOST_REPLAYED` | `on` | runner | Use YouTube's Most replayed graph: replay hotspots become clip candidates and each clip gets an audience score. See [Most replayed and SponsorBlock](#most-replayed-and-sponsorblock) |
| `SPONSORBLOCK` | `on` | runner | Keep SponsorBlock-marked sponsor reads, self-promotion, subscribe reminders, intros, outros and previews out of clips |
| `END_CARD` | `on` | runner | The credit card over the last 4.5 seconds of every clip from a YouTube video (see [End-credit card](#end-credit-card)). The Settings page's switch wins over it |
| `REPLAY_WEIGHT` | `0.4` | runner | Share of the final score from the audience, 0-1. `0.4` = 60% Gemini, 40% viewers; `0` = Gemini only |
| `CLIP_DOWNLOADS_AT_ONCE` | `8` | runner | Clips saved from Modal at the same time (1-16). The old fixed value was 2; on a 50 Mbps line, 8 at once measured 44 Mbps against about 20 |
| `VIDEO_KEEP_DAYS` | `7` | runner | Days a video is kept on the laptop after its last use, for re-ranks. `0` = delete it after every successful run (the old behaviour) |
| `VIDEO_CACHE_MAX_GB` | `10` | runner | Total size of the kept videos; the least recently used go first. `0` = no cap |
| `VIDEO_CACHE_DIR` | empty | runner | Where kept videos live; empty = `%LOCALAPPDATA%\ai-podcast-clipper\videos`. Keep it outside OneDrive |
| `CLIPPER_GPU` | `A10` | deploy | GPU for transcription and for each clip's render container. A list such as `L40S,A10` is a fallback order. Needs an NVENC encoder: L4, A10 or L40S, not A100/H100/H200/B200. See [Choose a GPU](#choose-a-gpu) |
| `RENDER_MAX_CONTAINERS` | `8` | deploy | Most clip render containers running at once (Modal Starter allows 10 GPUs) |
| `RENDER_CPU` | `4` | deploy | CPU cores reserved per render container (decoding and framing run on the CPU) |
| `DETECT_BATCH` | `16` | deploy | Frames per face-detection (S3FD) batch on the GPU |
| `FLASH_FRAMES_MAX` | `3` | deploy | A run of up to this many frames of another shot between two cuts in the video itself shows the frame before it instead. Remote-podcast edits often flash a frame of the side-by-side layout or a zoomed-out view, which reads as a jump. `0` = off |
| `CLIP_LOUDNORM` | `on` | deploy | Bring each clip's audio to -14 LUFS (measured, then one even gain, peaks under -1.5 dBTP), so every clip plays at the level the platforms use. If that step fails to encode, the clip is encoded again without it (at the video's own level) rather than lost. `off` keeps the video's own level |
| `SPEAKER_MIN_HOLD_SECONDS` | `0.5` | deploy | Shortest time the crop stays on one speaker, or on the whole frame, before it may switch. Removes split-second jumps; cuts in the video itself still switch at once. `0` = off |
| `CAMERA_MODE` | `steady` | deploy | How the 9:16 window moves. `steady`: still framings that glide only when the speaker leaves a safe zone (see [Steady camera](#steady-camera)). `follow`: the old window centred on the face every frame |
| `SWITCH_MIN_SECONDS` | `1.5` | deploy | A speaker change that moves the window (the two people don't fit one framing) needs the new speaker for at least this long; a shorter interjection stays on the current speaker. `0` = off |
| `QUIET_FRAMING` | `speaker` | deploy | What a frame shows when nobody scores as speaking. `speaker`: the person who spoke last in the shot, or the only face; `only-face`: the only face, else the whole frame; `off`: always the whole frame (the old rule) |
| `MIN_CLIPS` | `3` | deploy | A job never ends with fewer clips: missing ones are picked from the transcript and marked "fallback" |
| `CLIP_MIN_SECONDS` / `CLIP_MAX_SECONDS` | `30` / `120` | deploy | Clip length limits. Within them the conversation decides the length; a proposal over the maximum is dropped, never cut short |
| `SCORE_PROFILE` | `value` | deploy | Rubric weights. `value`: payoff 25%, value 25%, standalone 15%, hook 15%, emotion 10%, shareability 10%. `classic`: the earlier hook-first weights (hook 25%, standalone 20%, payoff 20%, emotion 15%, value 10%, shareability 10%) |
| `CLIP_GRACE_SECONDS` | `5` | deploy | Extra seconds a clip may run past the maximum, only to finish its last sentence |
| `GEMINI_MODELS` | `gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite` | deploy | Models tried in order for the judge and the post text. `GEMINI_MODEL` in the Modal secret, if set, goes first |
| `GEMINI_PROPOSE_MODEL` | `gemini-3.5-flash-lite` | deploy | The model that reads the transcript in 15-minute pieces and proposes moments; if it fails, `GEMINI_MODELS` takes over. `gemini-3.8-flash` = Flash for everything |
| `GEMINI_BUSY_RETRIES` / `GEMINI_BUSY_WAIT_SECONDS` | `1` / `3` | deploy | Quick retries for a busy model (500/502/503) before moving to the next. A stalled request (no reply within the timeout, or 408/504) and a used-up quota (429) go to the next model at once |
| `GEMINI_THINKING_LEVEL` | `low` | deploy | `minimal`, `low`, `medium` or `high`; empty = model default |
| `GEMINI_TEMPERATURE` | empty | deploy | Empty = model default (recommended for Gemini 3) |
| `CLIPPER_APP` / `CLIPPER_SECRET` | `ai-podcast-clipper` / `ai-podcast-clipper-secret` | deploy and runner | Names of the Modal app and secret, for a [test deployment](#test-deployment) |
| `YTDLP_COOKIES_FILE` / `YTDLP_COOKIES_FROM_BROWSER` | none | runner | YouTube login for yt-dlp: see [YouTube cookies](#youtube-cookies) |
| `YTDLP_AUTO_UPDATE` | `on` | runner | Keep yt-dlp current: see [yt-dlp updates](#yt-dlp-updates) |
| `POST_TEXT_TIME_LIMIT_SECONDS` | `60` | deploy | Time budget of the post text call after ranking (its own, on top of the ranking's). When it runs out or Gemini fails, the clips have no post text; you can still type it on the clips page |
| `GEMINI_TIMEOUT_SECONDS` / `RANKING_TIME_LIMIT_SECONDS` | `75` / `240` | deploy | How long a request may go without a reply, and the total ranking budget before the transcript fallback. Answers stream within 38-55 s, so 75 s only cuts stalls and leaves the next model most of the budget |

Frontend settings (`ai-podcast-clipper-frontend/.env`, all optional, read in `src/env.ts`): `DATA_DIR` and `RUNNER_PYTHON`. The cookie settings belong in the backend `.env`; an older frontend `.env` that still sets them keeps working and wins.

To change the Modal secret (a new Gemini key, or `GEMINI_MODEL`), re-create it with `--force`. That replaces the whole secret, so repeat every key it should keep (`HF_TOKEN` too), then run `modal deploy main.py` so new containers read it. `Read-Host` keeps the values out of PowerShell's history:

```powershell
$gemini = Read-Host "Gemini API key"; $hf = Read-Host "HF token"
modal secret create ai-podcast-clipper-secret "GEMINI_API_KEY=$gemini" "HF_TOKEN=$hf" --force
(Get-Content .env) -replace '^GEMINI_API_KEY=.*', "GEMINI_API_KEY=$gemini" | Set-Content .env   # the copy tools/rank_moments.py reads
Remove-Variable gemini, hf
python tools/rank_moments.py --list-models   # "Current chain" should show OK for every model
modal deploy main.py
```

Use a key from a project with billing on (AI Studio's paid tier). The free tier allows only a few requests a day for the Flash models, and a used-up quota (429) sends every call down the chain to the transcript fallback. The Gemini cost estimates assume paid-tier prices.

## When to redeploy

`modal deploy main.py` bakes the code into the Modal image and reads the deploy-time settings. Run it with the venv's `modal` (`.\.venv\Scripts\modal deploy main.py` when the venv is not activated): the deploying client is also the client inside the containers, so `main.py` stops with that command when it is older than the `modal>=1.7.0,<1.8` pin in `requirements-local.txt` (a system Python's modal 1.1.4 deployed the app on 2026-12-05; Modal stops starting apps from 1.1.4 on 2027-01-01 and retires it on 2027-01-31). `transfer.py`'s faster upload uses private Modal code checked against that same range (`MODAL_TESTED`), and `tests/test_modal_version.py` keeps the pin, the guard and `MODAL_TESTED` equal: move all three together, after running the tests on the new version. Run it again after changing:

- `main.py`, `requirements.txt` or `tools/download_parakeet.py` (the light editor's **Rewrite** needs the `write_post` function, added on 2026-12-01: deploy once after that update);
- any module `main.py` bundles (its `add_local_python_source` list): `moments.py`, `replay.py`, `settings.py`, `audio_utils.py`, `parakeet_transcriber.py`, `render.py`, `costs.py`, `clipper_names.py`, `segments.py`;
- the folders `asd/` and `prompts/` (editing a ranking prompt included);
- a **deploy** setting in `.env` (see [Settings](#settings)).

No redeploy is needed for the laptop-side modules (`runner.py`, `pipeline.py`, `phases.py`, `cloud.py`, `cutter.py`, `transfer.py`, `youtube.py`, `downloader.py`, `jobstore.py`, `media.py`, `billing.py`, `maintenance.py`, `run_history.py`, `fx.py`, `gemini_costs.py`, `videostore.py`, `clipsets.py`, `editor.py`), for the developer tools in `tools/` (except `tools/download_parakeet.py`, which runs inside the image build), for the frontend, or for the **runner** settings. `modal deploy` and `modal run` stop with a message when the S3FD weights are missing (`python tools/download_weights.py` fetches them); `CLIPPER_SKIP_WEIGHT_CHECK=1` skips that check.

## Command line

Jobs started here show up in the web app too.

```powershell
python runner.py --video "C:\path\to\podcast.mp4"
python runner.py --youtube "https://www.youtube.com/watch?v=..." --max-clips 3
python runner.py --job-dir "..\data\jobs\<job id>" --rerank
python runner.py --job-dir "..\data\jobs\<job id>" --keep-clips '[{"set":"new","clip":"clip_0.mp4"}]'   # what the comparison's Keep button runs
python runner.py --job-dir "..\data\jobs\<job id>" --edit-clips @edit-spec.json   # light editor: every edited clip in one run (what Render runs)
python runner.py --job-dir "..\data\jobs\<job id>" --edit-clips '[{"clip":"clip_2.mp4","start":612.4,"end":688.9,"snap":"word"},{"clip":"clip_4.mp4","captions":true}]'
python runner.py --job-dir "..\data\jobs\<job id>" --edit-clip clip_2.mp4 --start 612.4 --end 688.9   # light editor: render clip 3 over a new range
python runner.py --job-dir "..\data\jobs\<job id>" --edit-clip clip_2.mp4 --undo-edit   # clip 3 back to the range the run picked
python runner.py --job-dir "..\data\jobs\<job id>" --rewrite-post clip_2.mp4   # new post text for clip 3 (Gemini, needs the deploy above)
python runner.py --thumbnails          # covers and clip posters for videos made before they existed
python runner.py --backfill-replay     # Most replayed graph + SponsorBlock for older YouTube videos (once; --force re-reads)
python runner.py --modal-bill          # read this month's Modal bill into data/stats (the stats page also does this)
python runner.py --check-rates         # Modal's live prices as the cost estimate reads them ("source": "modal" or "built-in")
python runner.py --prune-videos --dry-run   # list kept videos and those older versions left in finished job folders
python runner.py --prune-videos        # delete them (failed jobs keep theirs for Try again)
python runner.py --notify-test         # show a Windows notification, as when a video is done
python runner.py --job-dir "..\data\jobs\<job id>" --notify   # that video's notification again
```

Add `--keep-video` to a run to keep `input.mp4` in the job folder afterwards instead of the kept videos, for example to benchmark it.

## Where the video goes

- **YouTube link:** the runner first downloads only the audio, then the video with yt-dlp (H.264 up to 1080p, preferring at most 30 fps at the same resolution, since the render resamples to 25 fps) into `%TEMP%\ai-podcast-clipper\<job id>`, outside OneDrive so sync can't lock the file. The video downloads from what the audio download learned about it (yt-dlp's info), so YouTube is asked about the video once per run (on 2026-12-05 a second request, one second after the audio's, was refused with "confirm you're not a bot"); a retry asks again for fresh links. When YouTube refuses with "confirm you're not a bot", the runner waits a minute and asks once more (`runner.log`: "asking once more in 60s"); a second refusal fails the run. A dropped connection is retried with a growing pause and resumes the partial file; if the run still fails, the partial or finished download stays, so **Try again** neither downloads nor transcribes again. When the run succeeds the video moves to the kept videos and the temp folder is deleted (`--keep-video` moves the video into the job folder instead); temp folders left for over two days are cleared at the next run.
- **yt-dlp updates** (`ytdlp_update.py`)<a id="yt-dlp-updates"></a>: YouTube changes its player every few weeks, and an older yt-dlp then can't fully read it ("n challenge solving failed", "Some formats may be missing"): it falls back to fewer formats (often the m3u8 streams, still 1080p) or finds none. So before a YouTube run the runner runs `pip install -U "yt-dlp[default]"` in the backend venv when a check is due: once a day, hourly after a download met that warning, about every 10 minutes after a download failed on it. It runs before yt-dlp is loaded, never while another video is running (the next run checks instead), and a failed or slow check (150 s at most) never stops the run (`runner.log`: "yt-dlp updated: A -> B" or "yt-dlp B is the newest"). The last check is in `%LOCALAPPDATA%\ai-podcast-clipper\ytdlp-update.json`; Settings shows a "YouTube downloader" row only while YouTube's player is causing trouble or the last check couldn't finish. A download that met the warning puts a note on the video page with the resolution it got; the next clean download removes it. `YTDLP_AUTO_UPDATE=off` turns the updates off.
- **Kept videos** (`videostore.py`): `%LOCALAPPDATA%\ai-podcast-clipper\videos\<job id>\input.mp4`, outside OneDrive, for both YouTube videos and uploads. A re-rank or **Try again** uses it (`runner.log`: "Using the kept video"), so a YouTube video is not downloaded again and an upload is not asked for again. At the start of every run, videos unused for `VIDEO_KEEP_DAYS` (7), videos over `VIDEO_CACHE_MAX_GB` (10, least recently used first) and videos whose job folder was deleted are removed; a running job's video never is. The Settings page shows the space used and has **Remove kept videos**; `data/stats/video-store.json` tells the app where the folder is. Nothing is kept on Modal.
- **MP4 upload:** the browser sends it to the job folder; the runner copies its audio out and later cuts the footage from it.
- **Uploads to Modal** go in 8 MiB pieces, 4 at a time (Modal's default of 128 at once makes every piece crawl on a home connection). A piece that takes over 10 minutes, or fails, is retried, and a retry only sends the pieces Modal doesn't have yet. The progress strip shows the percentage and the time left, and "no data moving" after two minutes without progress; `runner.log` gets a line every 10% with the average speed and the total time. Every upload sends its files in one Modal batch (`transfer.upload_batch`), committed once: one batch per file cost about 5 s a file.
- **Waiting for the GPU:** if the connection to Modal drops while a function runs there, the runner keeps asking for the result for up to 15 minutes (`runner.log`: "Lost the connection to Modal"), instead of failing the run.
- **After a successful run** the video, audio and footage are deleted locally and the job's volume folder is removed. After a failed run the volume copy is removed too (except rendered clips, see below), and a video already in the job folder stays for **Try again**.
- **Clips that rendered but could not be saved** stay on Modal: `job.json` `pendingSave` records them, and **Try again** (or Re-rank) downloads them instead of rendering again. The next run's sweep removes such folders after a day.
- **Cleanup of killed runs:** at the start of every run the runner sweeps the volume and removes folders of jobs that are finished, failed or gone (cancelling any Modal call still running for them, including the clip renders `render_clips` started, which do not stop with it); folders of active jobs are never touched. When a run fails or is interrupted, its running Modal calls and clip renders are cancelled. A clip render still waiting for a GPU when it is cancelled runs anyway once one is free (Modal does not drop it), but its footage is gone by then, so it fails within a second (checked 2026-11-22).

## Most replayed and SponsorBlock

Before every run of a YouTube video (first run and re-rank), the runner spends a few seconds on the laptop:

- **Most replayed graph:** a metadata-only yt-dlp call (no download, with your YouTube cookies if set) returns YouTube's graph as 100 equal segments with a replay intensity from 0 to 1. Only videos with enough views have one, usually tens of thousands. It is read on the laptop because YouTube often strips it from pages it sends to cloud IPs. If YouTube refuses that call ("confirm you're not a bot") but the download goes through, the graph is taken from the download instead (`runner.log`: "read from the download").
- **SponsorBlock:** the hashed API (only the first 4 characters of the video id's SHA-256 leave the laptop) returns the parts viewers marked: sponsor reads, self-promotion, subscribe reminders, intros, outros, previews and a highlight point.

Both go into `job.json` (`replay`). Hotspots (`replay.find_peaks`) are the graph's peaks after three corrections: the first 45 s and last 30 s never count (everyone starts at the beginning), a bump only in the segment where a chapter starts is navigation rather than interest, and sponsor reads are flattened. A peak must stand at least 0.12 above the video's median, and peaks closer than 90 s merge.

Gemini then gets the hotspots (without their intensities) and returns one cleanly cut clip around each, scored on the transcript alone. Hotspots it skips are cut in code (about 30 s of set-up before the peak) and scored in the re-scoring call. Each clip's audience score is the best segment it covers well, on a scale where 50 is the video's median and 100 its most replayed part (parts viewers skip score below 50). Final score = (1 - `REPLAY_WEIGHT`) x Gemini + `REPLAY_WEIGHT` x audience. On a 60-minute video each segment is about 36 s, so the graph says where to clip and the transcript still decides the exact cut.

If the graph or SponsorBlock cannot be read, the run goes on without it (the reason is in `runner.log` and the job's Details). Uploaded MP4s have neither.

SponsorBlock data is licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (non-commercial, attribution); if your channel becomes a commercial use, ask its author ([sponsor.ajay.app](https://sponsor.ajay.app)) for permission or set `SPONSORBLOCK=off`.

## Re-rank

**Re-rank** (in the app, or `--rerank` above) reuses the saved transcript: no transcription, only Gemini and rendering run again. The kept video is reused; only when it is gone (after 7 days, the size cap or **Remove kept videos**) is a YouTube video downloaded again (while Gemini ranks), and an uploaded MP4 asked for again (or drop it on the home page and choose Re-rank; it must match the original's fingerprint). The new clips appear as they are saved, into `clips_new/`, and the current clips stay live.

While it runs, the page looks like a first run's: the same step rail (without Send audio and Transcribe, which it skips), shimmering places while Gemini ranks, then one place per new clip with its rank, score, title and length that turns into the clip when it is saved, with the previous clips below. When it ends, the rail turns into "5 new clips ready in 3 min 7 s" with a toast, as a first run's does.

When the re-rank is done, the clips page shows **Choose the clips to keep**: the new clips above the previous ones, each with a Keep checkbox. All new clips start ticked and no previous one; a badge marks the same moment in both sets (time ranges overlapping by at least half of the shorter clip). **Keep the new set** and **Keep the previous set** set the ticks. The button sits in a bar that stays at the bottom of the window while you scroll and says what it does: **Keep 5, delete 5** (**Keep all 6** when nothing goes); it keeps the ticked clips, ranked together by score, and deletes the rest. When an unticked previous clip is marked posted, the bar names it first: "Previous #2 is posted and will be deleted here. The post stays up; the file and post text on this laptop go." The choice is applied by `clipsets.apply_comparison` (run as `runner.py --keep-clips`). If that fails the previous clips and the choice stay as they were. Starting another re-rank or run discards a choice you never made. A video with no previous clips takes the new ones directly. Use it after a Gemini outage left fallback clips, or after editing `prompts/viral_moments.md` (deploy first: the prompts are part of the image).

**Render again** (on a finished video whose clips all failed to render) runs `runner.py --job-dir <job> --render-again`: the moments in `moments.json` are rendered once more from the kept video (downloaded again if it is gone), with the saved transcript for the captions. No transcription and no Gemini call, so it costs only the render. Its runs show as "Render again" on the stats page.

## Light editor

Turn on **Settings > Clip editor** (off by default; off, the viewer shows Details alone, while drafts already saved keep their bar and tags on the clips page and **Rewrite with Gemini** still appears on edited clips). Then open a clip in the viewer and choose **Edit** (next to **Details**). The stage then plays the video the clip was cut from (16:9, uncropped, no captions; the kept video or the job folder's `input.mp4`, served with Range support by `/api/media/<id>/source`), paused at the clip's start, with a timeline under it and the clip's sentences beside it.

- **Timeline:** the clip plus 30 s either side (it grows when a handle is dragged within 2 s of its edge, and with the list's **Show earlier** and **Show later**). The clip is amber with a handle at each end; once edited, the range the run picked (or the rendered range, while a draft differs) is a thin outline. Click or drag on the bar to seek; hover shows the time.
- **Handles** follow the pointer and snap on release: the start to the nearest sentence start, the end to the nearest sentence end. With **Alt** held, or the **Words** switch on (for touch), they snap to single words. The clip stays 30 s to 2:05 (the ranking's `CLIP_MIN_SECONDS` to `CLIP_MAX_SECONDS`, plus `CLIP_GRACE_SECONDS`); the length shows above a dragged handle and turns red at the limit. Tab focuses a handle; arrow keys move it one sentence (one word with Alt or Words).
- **Playback is free:** it runs through the clip's ends into the context. The readout says where you are in the video and in the clip ("clip 0:27 of 1:12", "3 s after the clip"). **Hear start** plays from 2 s before the start; **Hear end** from 5 s before the end to 3 s past it, with a marker at the cut.
- **Keys** (Edit tab, not while typing): Space play/pause, Left/Right 5 s (Shift: 1 s), **I** and **O** set the start and end at the playhead (snapped), **S** and **E** Hear start and Hear end; Up/Down still move between clips, Escape closes.
- **Sentence list:** the clip's sentences with an amber bar, three before and after (a long clip folds its middle). The one under the playhead is marked and kept in view while it plays (unless you scrolled the list in the last 3 s). Clicking a sentence seeks there and moves the clip: outside the clip it extends to it, inside the nearer end moves to it.
- **Sentences** are the transcript grouped the way the ranking cuts it: `lib/sentences.ts` mirrors `moments.build_lines` (a line ends on a sentence end, a pause over 0.8 s, 30 words or 15 s) and joins lines from one sentence start to the next. The runner matches a sentence-snapped range to its own lines again and pads it like every cut (`moments._pad`); a word-snapped range is padded by 0.12 s before and 0.25 s after, each at most half the gap to the next word (`editor.word_range`).
- **Captions:** the switch above the list shows the clip's words. Click one, type the fix (1-40 characters, spaces allowed), Enter saves, Escape cancels. The fix goes into `transcript.json` itself (only the word, never its timing; `PATCH /api/jobs/<id>/transcript`), so other clips and later re-ranks use it too, and job.json `transcriptEdits` keeps each change. A fixed word has a dotted underline; hovering it shows the word it replaced and **Restore**. Every clip whose range covers the word is marked to render again.
- **Drafts:** a change is saved half a second after you make it, as job.json `clipDrafts`, and survives closing the app. The panel says "Draft · not rendered yet"; **Reset** puts the range back (a caption mark stays: the fixed word still needs a render). The card shows "Edited · not rendered", and the clips page shows a bar: "2 clips edited, not rendered yet", **Render 2 clips** and **Discard all** (asks first; caption fixes stay in the transcript). Drafts can't be made while the video runs or a re-rank's new set waits; drafts of clips that are gone after a new run, Render again or a kept comparison are dropped (a kept clip's draft follows it to its new name).
- **Render:** **Render this clip**, or **Render N clips** for every draft, runs `runner.py --edit-clips @edit-spec.json` (`editor.py`; the app writes the file into the job folder, the runner deletes it after reading). Each spec is planned first; one that breaks the rules is reported and skipped. The rest go to Modal in one `render_clips` call, one A10 per clip in parallel, from footage cut out of the kept video (downloaded again when a YouTube video is no longer kept); nothing is transcribed and Gemini is not asked. Each new clip replaces its old one once saved (into `clips_edit/` first), and its draft goes. The step rail shows Download (when needed), Send clips, Render, Save, and each rendering clip's card says "Rendering again"; the other clips stay usable. Cancel keeps the old clips and the drafts.
- **Results:** "Clip 3 rendered again" or "3 clips rendered again". When some fail: "2 of 3 clips rendered again; clip 4 is unchanged" (an error toast and a notice); a failed clip keeps its old file and its draft, so it can be rendered again. Windows notifications say "Clip 3 is ready again", "3 clips are ready again", "2 of 3 clips are ready again" or "Couldn't render clip 3 again".
- The clip keeps its rank, score, title and post text. `moments.json` and job.json `clipDetails` get the new `start` and `end`, plus `original`: the range the run picked. The card and the viewer show **Edited**.
- **Undo edit** (an edited clip with no draft) renders the clip again over `original` and removes the mark. An edit back to exactly the original range does the same.
- **Rewrite with Gemini** appears under **Post** on an edited clip: one Gemini call on Modal (`write_post`, the same prompt as after ranking) writes the title, caption and hashtags again for the clip's current range; it takes about 10-20 s. The credit line and the posted marks stay; text you changed by hand is asked about first. It needs the deploy noted under [When to redeploy](#when-to-redeploy).
- **Without the video on the laptop** the stage shows the clip with a note; you can still edit by sentence, and rendering downloads a YouTube video again first. An uploaded MP4 must be added again with Re-rank before its clips can be edited.
- **Stats:** each render run is a run of its own ("Clip edit", Modal's cost of its clips); a Rewrite is a ledger line ("Post text", the Gemini call and a few CPU seconds) but not one of the video's `runs`. Neither changes the video's Most replayed numbers.
- **Edit log:** every rendered edit adds a line to `data/stats/edits.jsonl` (`jobId`, `clip`, `from` and `to` ranges, `edge` moved, `sentencesAdded`, `snap`, `captions`, `undo`, `at`), for tuning the automatic cuts later. Nothing reads it yet.
- No redeploy is needed for the editor itself: `render_clips` reads each clip's words from the `transcript.json` the runner uploads, so caption fixes reach the render as they are.

## End-credit card

Every clip from a YouTube video ends with a credit card over its last 4.5 seconds (`render.END_CARD_SECONDS`), while the speaker keeps talking: the episode's own YouTube thumbnail, the channel, the episode title and a bar showing where in the episode the clip starts ("this clip starts at 34:12 of 1:42:05"). No seconds are added and nothing fades to black, so the clip still loops like a Short should.

- **Drawn on the laptop** (`endcard.py`, Pillow, the app's Geist font in `ai-podcast-clipper-backend/fonts`, SIL Open Font License): one transparent 1080x1920 PNG per clip, the card inside the side margins and above the 450 px a long Reels/Shorts title can cover. The thumbnail is YouTube's largest cover (`maxresdefault`, else `sddefault` or `hqdefault` with its bars cropped, else the job's `thumbnail.jpg`); title, channel and length come from job.json `meta`. Design changes need no redeploy.
- **Sent with the footage**: `phases.footage_on_modal` draws the cards before cutting (timings `endCards`, the drawing only) and uploads `/<job>/cards/clip_N.png` in the same batch as the footage, or with `input.mp4` on the whole-video fallback. A problem there is logged and the clips render without cards.
- **Laid over in the one encode** (`render.encode_pass`, needs `modal deploy`): the card is a looped still (input 2) that fades in over 0.5 s and rises 240 px into place over 0.8 s, decelerating (cubic ease-out), from `end_card_start` (4.5 s before the end, never in the clip's first half); it is readable for about 3.7 s, inside the 3-6 s broadcast lower thirds use. A 0.35 s pop felt rushed and a 2.5 s rise from the bottom edge spent its start under the platforms' own text and could not be read while moving. The captions keep running, lifted to sit just above the card (`write_subtitles(lift_at=...)`, bottom at `END_CARD_CAPTION_Y` 1012), so the payoff line stays captioned. If that encode fails, `encode_with_fallbacks` encodes the clip again without the card, then with libx264 (`clipTimings[].endCard` says whether it was used). The looped PNG is fed only over its own window (`render.end_card_window`: from the last 25 fps frame at or before the card's start, so every card frame keeps its time and fade, to a second past the end): FFmpeg reads the PNG again for every looped frame, and fed over the whole clip that cost about 18 s per clip on Modal's FFmpeg 4.4. Measured 2026-12-05 on a 63 s clip on an A10: the encode 33 s -> 16 s, the clip 68 s -> 52 s, the output bit-for-bit identical (all 1570 frames).
- **Only YouTube videos**, with the Settings page's **Credit card at the end** switch on (`settings.json` `endCard`, else `.env` `END_CARD`). Uploads get none.

Credit is not permission: YouTube's own help says that crediting the owner does not give you the right to use their content, and the thumbnail is theirs too. Post clips only from channels whose permission you have recorded (see `docs/daily-posting-plan.md`), and include the thumbnail in what you ask for.

## Post text

After ranking, `transcribe_and_rank` makes one more Gemini call (`moments.write_post_text`, prompt `prompts/post_text.md`) with each chosen clip's own transcript, its opening line (the ranking's `hook`) and the video's title and channel. Each clip gets `post`: a Shorts `title` (at most 100 characters, cut on a word), a `caption` (at most 300 characters, ending on a sentence, hashtags removed) and 3-5 `hashtags`, all checked in code (`clean_post`). The caption is built for Reels, which shows only about the first 125 characters before "more" (`POST_HOOK_MAX`, the viewer's fold mark): the hook first (the clip's most surprising claim, a sharp question or the stakes, never "X explains" or a summary), then what the viewer gets, then a question that invites comments. `postText.hookFits` in the ranking report counts the captions whose first sentence fits (`caption_hook`). On the four December videos the hook fitted for 20 of 20 clips (before: 18), about 85 characters on average (before: 97, and openers such as "Howard Marks explains why...").

To write the captions of finished videos again with the current prompt (after a prompt change), run on the laptop, no deploy needed: one Gemini call per video, about $0.003 for five clips. Only the caption changes: the title (the clip's one title), hashtags, credit line and posted marks stay; clips marked posted and captions changed by hand are left alone unless asked for; running videos and a re-rank waiting for a choice are skipped. `job.json` and `moments.json` are both updated.

```powershell
python tools/rewrite_captions.py --all --dry-run    # old and new captions, nothing saved
python tools/rewrite_captions.py --all              # or name job folders: "..\data\jobs\<id>"
python tools/rewrite_captions.py --all --include-posted --include-edited
``` The call goes down the same model chain, has its own time limit (`POST_TEXT_TIME_LIMIT_SECONDS`), adds about 3-4k input and under 1k output tokens to the run's Gemini cost (under ₹0.5 on 3.8 Flash) and never fails the run: without it the clips simply have no post text. A re-rank writes new text for its new clips; Render again keeps the text in `moments.json`.

In the clip viewer, **Post** shows the text as it will be pasted, in two blocks, each with its Copy button ("Copied" in place for 1.5 s): **Shorts title** (Copy title; YouTube's upload page has a box for it) and **Shorts description · Reels caption** (Copy text): the caption, the credit line (by default "Clip from <channel>, full episode: <link>") and the hashtags, a blank line apart (`postBody` in `lib/post-text.ts`), which is both YouTube's description box and Instagram's one caption box. An amber mark shows where Reels folds the caption to "more" (`reelsFold`: 125 characters, back to the end of the last whole word, or sooner at the first line break), with the text after it dimmed, so the hook can be checked before posting. A click on a block's text (or Enter on it) opens its editor in place: the title field with its count out of 100, or the caption, credit and hashtag fields; Done, Escape (which leaves the viewer open) or clicking elsewhere closes it, and hashtags are tidied when it closes. Below the blocks, **Posted on** Shorts / Reels: each toggle records the date you marked the clip (`post.posted`); turning it on lights its tally lamp (it fills amber and settles, 200 ms; under reduced motion it only fills). The clip card shows where it was posted, and a home row says "2 of 5 posted" once a clip of that video is marked (the list's `postedCount`). Changes save as you type (`PATCH /api/jobs/<id>/clips/<clip>/post`, into job.json `clipDetails[].post`, with `edited: true`).

A clip has one title (`lib/clip-title.ts`): its post title, else the title Gemini gave the moment, else a neutral one for a clip picked without Gemini ("Clip 3, 19:18 to 20:11"). The card, the viewer, Copy title, a download's file name and **Download all**'s ZIP all use it, so editing the post title renames the clip. The text can be changed only when the video is not running; a re-rank's new set is read-only until you keep it, and kept clips carry their text and posted marks with them.

## Preview ranking locally

Runs only the Gemini step on a finished job, with no GPU and no rendering:

```powershell
$env:GEMINI_API_KEY = "<your key>"
python tools/rank_moments.py --list-models                           # model IDs your key can use
python tools/rank_moments.py "..\data\jobs\<job id>" --max-clips 5   # writes moments.preview.json
```

To compare the saved picks of finished videos with what the current rules would pick, before deploying a prompt change:

```powershell
python tools/rank_moments.py --compare "..\data\jobs\<id 1>" "..\data\jobs\<id 2>" --dry-run   # Gemini calls it would make; makes none
python tools/rank_moments.py --compare "..\data\jobs\<id 1>" "..\data\jobs\<id 2>"             # writes data\eval\clip-comparison.html
python tools/rank_moments.py --compare "..\data\jobs\<id 1>" --reuse                         # rebuild the report from <job>\eval\ with no calls
```

The report shows old and new picks side by side with scores under both profiles, the first and payoff sentences marked, and the lines after each cut, so a clip that stops before its answer is easy to see. Each ranking also prints, and the report shows, its Gemini tokens and estimated cost (rupees at the rate saved in `data/stats/fx.json`), so `--model` runs can be compared on cost as well.

## How a job runs

Two Modal functions (CPU) do the work, called by `runner.py` (`pipeline.py` and `phases.py`):

**Phase 1, `transcribe_and_rank`**, as soon as the audio is on the volume (YouTube: the audio stream alone; an upload: copied out of the MP4 with FFmpeg, stream copy):
1. **Transcribe:** one GPU container (`Transcriber`) runs Parakeet on the audio.
2. **Rank:** Gemini picks the moments from the CPU function, so no GPU is billed while it ranks: one proposal call per 15-minute window (2 minutes overlapping, 4 at a time), made by `GEMINI_PROPOSE_MODEL` (Flash-Lite), then one judge call on the ranking model (Flash) that re-reads every shortlisted clip with the lines around it, marks it complete or names the issue, may correct its start or end (checked in code) and re-scores it. A 13-minute video makes 2 calls, a 43-minute one 4, a 103-minute one 9; `ranking.calls` records the real number, and the job's Info panel names both models ("gemini-3.5-flash-lite, judged by gemini-3.8-flash", from `ranking.proposedBy`).

   Why Flash-Lite on 15-minute pieces (measured 2026-12-05 with `tools/rank_moments.py --compare` on three December videos, 43-71 minutes of talk): proposals read the whole transcript and make 70-80% of a run's tokens, and Flash's price doubles on 2027-01-01 while Flash-Lite's does not. Flash-Lite reading 45 minutes at once proposed weaker, more often unfinished moments (final five averaging 76-78 against Flash's 81); on 15-minute pieces it hands the judge 15-17 candidates instead of 8-15 and the final five averaged 81-82 in two runs, ranking took the same ~20 s, and Gemini cost 25-50% less from 2027 (about $0.05-0.06 a video instead of $0.06-0.13). Flash's own picks vary by up to 5 points between two runs of the same video, so one run is no verdict; compare a few. To go back, set `GEMINI_PROPOSE_MODEL=gemini-3.8-flash` and redeploy (Flash on 15-minute pieces costs more than before). The transcript is saved to the job folder as soon as this phase has it.

The YouTube video starts downloading as soon as the audio stream is on the laptop, so it runs during the audio upload and phase 1 (the audio's progress shows "downloading the video meanwhile"). The progress strip shows Send audio, Transcribe, Find moments, Download (the percentage appears next to the cloud stage while both run), Send clips, Render and Save.

**Phase 2, `render_clips`**, once the laptop has cut and uploaded each chosen clip's footage (`cutter.py`, `segments.py`: one stream-copied piece per clip, checked packet by packet, uploaded as `footage/clip_N.mp4`):
- One GPU container (`Renderer`) per clip, all at the same time. Each seeks into its footage (`segments.py` makes the result identical to rendering from the whole video) and finds the speaker with LR-ASD.
- The segment's other reads (its 16 kHz audio for LR-ASD, its loudness for the -14 LUFS pass, the scene cuts) run in threads while the main thread makes the thumbnails and detects faces (`render.render_clip`); they read the same file and give the same results, so the clip is the same to the frame. Measured on an A10 (a 57.8 s clip, rendered twice each way): all 4,152 video and audio frames identical, 48.4 -> 45.4 s per clip (cut step 8.0 -> 6.3 s).
- One encode on the GPU's NVENC encoder adds the captions (one line of 3-5 words, 25% up from the bottom, each up at least 0.8 s, the spoken word in amber; the `SUBTITLE_*` constants in `render.py`) and the audio brought to -14 LUFS with a short fade. The clip is written straight to the volume.
- The runner downloads each clip as it appears in the progress `ready` list, up to `CLIP_DOWNLOADS_AT_ONCE` at a time, and publishes it to `job.json` `liveClips` so the app shows it at once.
- A container that starts without a working GPU or NVENC fails at start-up instead of rendering slowly on the CPU.

Flash frames are removed first (`render.flash_frames`): 1-3 frames of another shot between two hard cuts, found on tiny thumbnails of every frame. Every pass (face detection, speaker scoring, encoding) sees the frame before the flash instead, so face tracks run straight through it and the clip shows a 40-120 ms freeze instead of a jump. A camera change right after a flash stays a hard cut.

The crop is then steadied (`render.steady_faces`). Inside each shot of the source video, a stretch shorter than `SPEAKER_MIN_HOLD_SECONDS` goes to the stretch next to it:
- A neighbouring speaker who is still on screen keeps being followed; if both neighbours qualify, the one with the higher speaking score wins.
- Otherwise the nearest crop is held still, for example over a frame where the face was briefly lost.

Cuts in the source are never crossed, so a cut to another camera still switches immediately.

A job's details in the app show its processing time and estimated cost: Modal (`costs.py`: GPU, CPU and memory per container, using Modal's November 2026 prices when Modal's live rates can't be read) plus Gemini (`gemini_costs.py`, see [Stats page](#stats-page)). The Modal dashboard and AI Studio's Billing page have the real amounts.

#### Steady camera

Two rules decide what each clip looks like after the speaker is known (both measured on 48 real clips, 54 minutes, on 2026-11-29):

- **Quiet frames** (`render.fill_quiet`, `QUIET_FRAMING`). LR-ASD often scores a real speaker below 0 for long stretches (a microphone in front of the mouth, a profile, low light), and the old rule then showed the whole frame over a blurred fill. A one-person shot flipped between the close crop and that layout every few seconds: 11% of all clip time was the whole frame, with 262 flips. Now a frame where nobody scores as speaking stays on the person who spoke last in the shot (at the start of a shot, the first person who will speak), or on the only face; the whole frame is left for shots with several people where nobody speaks. Never across a source cut.
- **The camera path** (`camera.py`, `CAMERA_MODE`). The old window sat on the face centre every frame (13-frame median), so every nod, lean or hand near the face moved the picture: it moved on 19% of frames, 30 px/s, with 3.5 back-and-forth swings every 10 s (up to 50% of frames and 11 swings in a Tony Robbins close-up). Zooming out is not possible without bars: the window already uses the full height of the video. Now, inside a shot:
  - **Hold:** the window stays still while the face fits inside it with a 5% margin each side. For a close-up only the face's centre part has to fit (at most 30% of the window each side of its centre, `FACE_KEEP`), else a face that fills the window would move it on every lean.
  - **Glide:** only when the face would leave that zone does the window move, once, with an eased glide (0.4-1.2 s by distance) to a new still framing chosen so it lasts as long as possible.
  - **Speaker change:** a new speaker who already fits the framing moves nothing; one whose framing overlaps the current one (a move of up to half a window) gets a glide, because a cut between two near-identical framings is a jump cut; anyone further away gets a hard cut, like a multicam edit, instead of a pan across the room. A change that moves the window needs the new speaker for `SWITCH_MIN_SECONDS` (1.5 s, the minimum shot length of the GAZED editing study); a shorter interjection stays on the current speaker (`camera.hold_switches`).
  - A cut in the source, or a switch to or from the whole frame, is always a cut.

  Each clip's render log has `camera`: the counts (holds, glides, switch glides/cuts/still, short switches absorbed) and the window's movement before and after (`follow` vs `steady`: share of frames moving, px/s, reversals per 10 s).

### Fallbacks to the whole video

The whole video is uploaded first (as before the two phases) and both functions read `input.mp4` when the audio can't be had on its own (the audio download or the FFmpeg extraction fails; the reason is in `runner.log`).

Only phase 2 falls back (the whole video is uploaded after ranking, and clips render from it) when the video can't be cut into footage: `cutter.py` handles only MP4/MOV files with H.264 video and one AAC audio stream, and the cut is verified before upload; an FFmpeg error or a failed check also falls back. YouTube downloads are normally H.264 + AAC MP4, so uploads in other formats are the usual case.

### job.json fields

Besides status, progress and clip details (each with `complete` and `issue` from the judge, `post` for its post text and posted marks, and `from` after a comparison): `videoTransfer` (`audio-first`, `laptop-download` or `upload`), `engine` (Parakeet's audio length and speed, GPU), `timings`, `cost`, `runs`, `reranks`, `failedStage`, and run state: `modalCallId` (the running Modal call, so a killed runner's call can be cancelled), `modalChildCallIds` (the clip renders of that call, cancelled with it), `pendingSave` (rendered clips still on Modal), `keepRemote`, `youtubeTrouble` (yt-dlp couldn't fully read YouTube's player for this video's download: its warning, whether the download failed, the height and formats it got, the yt-dlp version). A run adds optional `clipTimings` (per clip: seconds, container start-up, render steps, encoder), `coldStarts` (per container that started: stage, start-up seconds, GPU) and `resumedFrom` (clips of an earlier attempt were downloaded instead of rendered). New `timings` keys of a two-phase run: `audio` (getting and uploading the audio), `download` (the video, in parallel with phase 1), `downloadWait` (how long the run then waited for it), `cut`, `clipUpload`; only `downloadWait` of the download adds to the total. `clipSave` (megabytes, seconds, Mbps and clips at once of the clip download), `keptVideo`, `liveClips` / `liveClipsSet` (clips saved so far, during a run), `plannedClips` (every clip the run will make, published as soon as the ranking is known, so the clips page shows a titled place per clip; cleared when the run ends) and `comparison` (a re-rank's new set waiting for a choice) are also stored. The light editor adds `mode: "edit"` for its runs; `clipDrafts` (per clip name, a change not rendered yet: `start` and `end` unpadded, `snap` `sentence` or `word`, `captions` when a caption word in it was fixed, `at`; absent or null when none); `transcriptEdits` (caption word fixes, newest last: `index` in transcript.json, `from`, `to`, `restore` when a fix was undone, `at`); `clipEdit` (the last render run: the `clips` it renders, `status` queued, running, done, partial or failed, `results` and `errors` per clip, a refused clip in `errors` only, `undo`, `stage` when it failed, `at`; runs before 2026-12-02 wrote one `clip` and `error`); `postRewrite` (`clip`, `status`, `error`); and `original` on an edited clip's details. The ledger line of a run carries the same run fields.

## Stats page

The chart icon in the header opens `/stats`, for this month or all time: Modal's bill for the month against the Starter plan's $30 credit, the average new video and re-rank (cost with Gemini, time, cost per podcast hour), the estimated Gemini spend with its calls and tokens, the average run by stage (time and cost), every run with its result and stage tooltip, and the Most replayed / SponsorBlock sentences. A time-per-video chart appears after 10 new runs. It refreshes every few seconds while a video is processing.

- **Modal's bill** comes from `modal billing summary` (works on the Starter plan). The runner saves it in `data/stats/modal-bill.json` after every run, and the page asks for a fresh one when it is older than 15 minutes. Modal's billing months are UTC calendar months.
- **Run costs** are estimates: each container's running time (plus start-up and the idle time before Modal stops it) at Modal's live rates from `modal billing rates`, saved once a day in `data/stats/rates.json`. If Modal's rate names change and can't be read, the built-in prices in `costs.py` are used (`--check-rates` shows which). The Runs card shows how the Modal part of this month's runs compares with what Modal charged for the app.
- **Gemini costs** are estimates too: every Gemini answer reports its tokens (input, cached input, output and thinking), `moments.py` keeps them per call in the ranking report (`ranking.usage` in `job.json`), and the runner prices them with the table in `gemini_costs.py` (Google's Standard paid-tier prices, with their dated changes such as 3.8 and 3.6 Flash doubling on 2027-01-01; thinking is billed as output, cached input at the caching price). At `GEMINI_THINKING_LEVEL=low`, Gemini 3.8 Flash usually reports no thinking tokens at all, so "0 thinking" is normal: its total then equals input plus output (checked 2026-11-22); at `high` the thinking is reported and priced. A run stores the result as `cost.gemini` (`usd`, `calls`, `tokens`, per-model totals, the date the price table was checked); `cost.usd` stays Modal's alone. Runs before 2026-11-22 have no token counts and count as $0 Gemini (they ran on the free tier). Calls that failed before answering are not counted. When Google changes a price, edit `PRICES` and `PRICES_CHECKED` in `gemini_costs.py` (no redeploy); a model missing from the table is listed as "No price for …" on the Gemini tile and counts as $0.
- **Stages:** Download (on the laptop: audio, the video download beyond what phase 1 hid, cutting, drawing the end cards, uploads and the Most replayed lookup; no Modal cost), Transcribe, Rank (Gemini; its cost is the Gemini API plus the job's own CPU container, split in the bar's popover), Render (time = the slowest clip, cost = all clip GPUs), Save (laptop, no cost) and Overhead (total minus the stages, mostly containers starting).
- **Rupees:** with Settings > Currency on rupees, each run is converted at the USD to INR rate saved when it finished (`fx.py`, `data/stats/fx.json`: Frankfurter, then ExchangeRate-API's open endpoint; no API key). The month's bill uses today's rate.

- **Run ledger.** When a run ends (first run, re-rank or failure), the runner appends one line to `data/stats/runs.jsonl` (`run_history.py`): the job's id, title and source, the mode, result, start and end time, step timings, cost and Parakeet's speed. The stats page reads only this file, so **deleting a video keeps its runs in the stats**; such videos are listed as "Deleted video", without a link. The same run also goes into the job's own `job.json` `runs`.
- **Starting the stats over:** delete `data/stats/runs.jsonl` (or the whole `data/stats` folder). Deleting job folders alone does not reset the stats.
- **Failed runs** show where they stopped. One that ended before reporting a cost shows "—" and counts as $0. Averages count only runs that made clips, and say how many runs they are based on ("early estimate" below 3).

## Interface: motion and touch

- **Motion tokens** live in `src/styles/globals.css` in three layers: primitives (`--duration-100/130/200/320`, `--curve-*`), what they are for (`--motion-press`, `--motion-enter`, `--motion-exit` at about 65% of an enter, `--motion-emphasis`, `--motion-ease-*`) and one component value (`--tooltip-delay`, 400 ms). Tailwind classes: `press` (colour ease plus a 3% shrink while pressed), `ease-enter` / `ease-exit` / `ease-move`, `duration-(--motion-enter)`, and `pop-in`, `icon-swap`, `shimmer` for small one-off animations.
- **The motion library** (`motion`, pinned) is loaded once by `components/motion-provider.tsx` (`LazyMotion`; all features, layout animations included, load in their own chunk after the page; components use `m.*`). `src/lib/motion.ts` mirrors the tokens in seconds; change both together. It is used where CSS can't do the job: popovers fade out after they close, clip places keep their position while clips arrive, and the progress strip fades into the "clips ready" line.
- **Reduced motion** drops movement only: the looping animations (logo bars, pulse, shimmer) stop, pop-ins and the theme icon fade instead of growing or turning, transitions keep colour and opacity (nothing slides, grows or shrinks when pressed), and the motion library drops movement but keeps fades (`reducedMotion="user"`). A clip that was just saved still lights its amber ring, and the viewer fades in and out instead of growing from and shrinking into its card.
- **Errors:** a request the app refuses or fails shows the route's own sentence, or one for its status (`lib/request-error.ts`), such as "The video is busy with something else. Try again when it's done." for a 409, never "Request failed (409)".
- **Touch:** with a touch screen (`pointer: coarse`) icon buttons, header links, clip actions, the settings stepper and text buttons grow to 44 px and switches get a 44 px hit area; with a mouse the layout stays as compact as before. The clip score badge grows to 34 px (it sits on the video). Below 360 px wide the header shows the logo without the wordmark.
- **Tooltips** (`components/ui/tooltip.tsx`) name icon-only controls: after 400 ms under a mouse, at once on keyboard focus, and on a 0.5 s long press on a touch screen (that press doesn't click). `components/ui/icon-button.tsx` builds an icon button or link with a required label and its tooltip.
- **Stats bars** name their stage inside a segment when it is wide enough, show only the value when narrower, and nothing when too small (size container queries, no guessing by share).
- **A running video** (`components/video/progress-strip.tsx`, `live-clips.tsx`, `pending-clip.tsx`, `run-finished.tsx`): a rail of the run's steps (every name visible on a phone, done steps checked), the video download as its own row while the cloud transcribes and ranks, and one place per clip with its rank, score and title (`plannedClips`) that turns into the playable clip when it is saved (its frame lights up once; screen readers hear "Clip 2 ready: <title>"). Under the rail a sentence says what is happening, with the video's length while the cloud works on it: "Transcribing 38 min of audio", "Gemini is reading 38 min of transcript" (`stageSentence` in `lib/format.ts`; no time estimate, by choice; home rows keep the short step name). A first run that ends while the page is open turns the strip into "5 clips ready in 6 min 12 s" with a toast in the same words and **Watch #1**, which opens the best clip. A failed run shows the rail with the step it stopped at.
- **Clips-ready reveal** (`lib/reveal.ts`, `video-page.tsx`, `clip-card.tsx`): the first time a finished clip set is opened, the "5 clips ready" banner with **Watch #1** sits above the clips, the cards land in rank order (opacity and 8 px, 200 ms each, 60 ms apart, from 120 ms), then #1's poster ring lights amber and fades (1.4 s); about 2 s in all, under 1 s until every card is in place. A pointer press or a key stops it at once. The server decides, so the cards carry the animation from the page's first paint: `data/reveal.json` holds `since` (when the file was made; sets finished before it never play) and `seen` (per video, the `clipsVersion` last shown, at most 300). A set counts as shown when it is opened, and when its clips were watched arriving during the run (`POST /api/jobs/<id>/reveal`). A re-rank's kept set is a new set; a light-editor render or a Rewrite is not. Under reduced motion the cards appear in place and only the ring lights.
- **While a video runs** (`lib/run-signal.ts`, `components/run-signal-effects.tsx`, `header-logo.tsx`): the header logo's bars move (the only looping animation; it stays still under reduced motion), and the tab title shows the step ("Rendering, 2 of 5 ready, Podcast Clipper"), then "Clips ready" (or "No clips" or "Failed") for 30 s. Every page knows (the stats and settings pages too), from the shared job list below; a background tab keeps reading it every 15 s while a job runs (browsers may stretch that to a minute).
- **Adding a video** (`components/new-job/`): a YouTube link is checked as it is typed or pasted (the link icon turns into the YouTube one, and a video added before shows its notice before "Make clips" is pressed); "Make clips" is soft amber until there is a link to add, then solid; a link that isn't YouTube is flagged on paste, on leaving the box or on submit. Ctrl+V anywhere on the home page (outside another field) fills the box with a YouTube link, or starts an MP4 copied in the file explorer. Dragging a file over the page shows a full-page drop target (the logo's dashed 9:16 frame; red for a file that isn't an MP4); the Upload MP4 button stays for anyone who can't drag. While an MP4 uploads, the bar shows the megabytes sent and the time left.
- **Your videos** (`components/video-list.tsx`): videos being processed come first with a compact step rail; a done row shows its clip count ("2 of 5 posted" once clips are marked posted) and the best clip's score (amber when Gemini scored it, grey for a pick made without Gemini); a failed row says where it stopped ("Failed at Send clips") and why; "Choose clips to keep" marks a re-rank waiting for a choice. Rows that appear while the page is open fade in, and rows that move glide to their place. With more than 10 videos a search box filters by title.
- **Stats page:** the stage bars and each run's time bar open a small table of their parts on hover, keyboard focus or a tap (one at a time; Escape or a press outside closes it; `components/stats/bar-popover.tsx`), and each bar's button reads the whole breakdown to screen readers. Switching This month / All time makes the average tiles glide to their new values (`lib/use-tween.ts`) and the bars glide to their new lengths; a background refresh changes them silently, and the first load shows the real numbers at once (they are in the page's HTML). Failed runs say where they stopped with the step names used everywhere ("Failed at Send clips", `STEP_LABELS` in `lib/format.ts`). Stage colours, checked with the data-viz validator: dark passes every check; light passes but Transcribe and Render are under 3:1 against a white card, which the labels inside the bars and the per-run tables cover.
- **Settings page:** each change is saved on its own and a "Saved" check appears beside that control for a moment; a failed save puts the control back to what is really saved and shows "Couldn't save. Retry" beside it (one live region tells screen readers both). Clips per video is a spinbutton (arrow keys, Home, End) whose number rolls the way it moved; Viewer replays and the currency are pills that slide to the chosen option (arrow keys, Home, End); the notification Test button shows only while notifications are on. "Remove kept videos" now asks first ("Remove 2 videos, 571 MB?", Remove or Keep them, Escape cancels).
- **Watching clips** (`components/video/clip-viewer.tsx`): a clip card is a poster; a click (or Enter) opens the full-screen viewer, which plays with sound and moves through the clip's set with Up and Down, J and K, the on-screen buttons or a vertical swipe on a phone; Space plays and pauses, M mutes, Escape or Back closes. Opening focuses the viewer itself. Moving to another clip keeps the current frame until the next clip's poster has loaded, and shows the next clip's length at once. Closing shrinks the clip back into its card (230 ms; the card is scrolled into view first) and puts focus back on it; it fades instead in full screen, in the Edit tab, with reduced motion or when the card is gone. On windows 1280 px wide or more the clip reaches from the top of the window to the bottom, the top bar's buttons beside it (narrower windows keep room for the bar). **Full screen** (the button beside the mute button, F, or a double-click on the clip) puts the viewer full screen with the clip alone, as tall as the screen; Up and Down still move through the set, and Esc (or F, or the button) comes back. It works from the Details tab only: the Edit tab's controls sit in the side panel, which full screen hides. Browsers that can't put a page element full screen (an iPhone's Safari) don't show the button. The address carries `?clip=clip_2` (and `&set=new` for a re-rank's new set), so a clip can be linked to; a linked clip starts muted, as browsers require. The details (score breakdown, why, Copy title, Download) sit beside the clip, or in a Details sheet on a phone. The viewer is always dark. A mouse resting on a card for 400 ms plays a muted preview there (not on touch screens or with reduced motion). Clips picked without Gemini get a neutral title from their place in the video ("Clip 3, 19:18 to 20:11") and a "Picked without Gemini" tag, never a transcript sentence (`components/clip-details.tsx`).
- **Pages in sync** (`lib/job-sync.ts`, `components/jobs-sync.tsx`): the tab keeps one live copy of the jobs that every page reads, so the home list and a video's page always show the same step. It is read again whenever a page opens (Back and Forward too), the tab is shown or focused, or a page comes back from the browser's back-forward cache; and polled every 3 s while a video runs, every 10 s otherwise (15 s in a background tab while one runs; an unchanged answer is an empty 304). Every answer carries the server time it was read at (`X-Served-At`, and `servedAt` in the page's HTML), and the newer copy of each job always wins, so a page Next.js shows again from its cache never puts an old list back. What a video's page reads also updates its row, and a row that changes makes an open video page read again at once. Adding a video, Try again, Re-rank and keeping clips tell the app's other tabs, which read again at once. A timer tick is skipped while the last request is still out, so a slow server never builds a queue.
- **Busy job files:** on Windows another program (runner.py, or OneDrive syncing the data folder) can hold `job.json` open for a moment. The app then tries a write again for up to about 4 s (as `runner.py` does) instead of failing the request, and a read that fails answers the last good copy, so a video never drops out of the list for one poll (`lib/job-store.ts`).
- **Notifications:** Settings > Notifications > "Notify me when a video is done" (off by default). Every run that ends, a first run, Try again, Render again or a re-rank, done or failed (not one you cancel), gets one notification in the app's words; clicking it opens the video:

  | How the run ended | Heading | Then |
  | --- | --- | --- |
  | Clips made | "5 clips ready" | the title, "Took 4 min 12 s." |
  | A re-rank's new set waiting to be chosen | "5 new clips ready" | the title, how long it took |
  | A re-rank that found nothing, or failed, next to earlier clips | "No new clips came out of a re-rank" / "A re-rank failed" | "Your previous clips are kept." (the page shows a toast saying the same, and no "clips ready" banner) |
  | No clips | "No clips came out of a video" | the title |
  | Failed | "A video failed" | where it stopped ("Rendering the clips failed.", "The run stopped unexpectedly.") |

  - **On Windows it is a Windows notification** (`notify.py`, run by `runner.py` as the run ends), so it reaches you with the app's window minimised, behind other programs or closed (the server keeps running). Browser notifications are not used there: browsers slow a minimised or background page to about one timer a minute and may freeze it. The only time Windows stays quiet is while you are looking at the app: open pages report every 20 s, and at once when it changes, whether they are visible and focused, and say when they close (`POST /api/clients`, `<data>/clients.json`); a page in front in the last 45 s shows the page's own banner and toast instead.
  - **A runner that dies** (killed, or the laptop slept or restarted) can't say so: when the app marks its job "stopped unexpectedly" (`lib/stale-jobs.ts`), it runs `runner.py --job-dir <dir> --notify`.
  - **Landing is checked:** after showing it, the script looks for it in Windows' notification history; if it isn't there under the app's own name ("Podcast Clipper", registered in `HKCU\Software\Classes\AppUserModelId\PodcastClipper.App`), it shows it again as "Windows PowerShell". The job's `runner.log` says which, and the Windows version ("Windows notification: 5 clips ready (landed: PodcastClipper.App, Windows 10.0.26200.0)").
  - **It gets through Do not disturb, also over full-screen apps, for this app only:** it is an *important* notification (Windows 11, scenario "urgent") with **Open** (the video's page) and **Dismiss** buttons and the standard notification sound. Windows turns Do not disturb on by itself while an app is full screen (a video, a game), and that rule hides every ordinary banner, priority ones and reminders included. An important notification gets past it once allowed: Windows asks on the first one, and the switch is **Allow app to send important notifications when do not disturb is on** on Podcast Clipper's page in Settings > System > Notifications. Every other app stays quiet in full screen. Tested over a full-screen video, with sound. `NOTIFY_SCENARIO=reminder` (backend `.env`) sends reminders instead, which get through ordinary Do not disturb but not the full-screen rule. Podcast Clipper's notifications are also set to **Top** in the notification centre.
  - Settings > Notifications > **Send a test** shows one and says whether Windows really showed it (`runner.py --notify-test`, logged to `<data>/stats/notify.log`). `runner.py --job-dir <dir> --notify` shows a video's notification again.
  - On another system (the app not on Windows), the pages show browser notifications instead, while open in a background tab; the Settings row there shows this browser's permission with Allow and a test.

## Choose a GPU

`tools/benchmark_gpu.py` renders clips from one of your finished jobs on several GPUs and prints the time and estimated cost of each. It runs as a separate, temporary app and does not touch the deployed one:

```powershell
modal run tools/benchmark_gpu.py --job-dir "..\data\jobs\<job id>"                          # L4, A10, L40S, 2 clips each
modal run tools/benchmark_gpu.py --job-dir "..\data\jobs\<job id>" --gpus "A10,L40S" --clips 5
modal run tools/benchmark_gpu.py --job-dir "..\data\jobs\<job id>" --parity                 # old vs new crop decisions
modal run tools/benchmark_gpu.py --job-dir "..\data\jobs\<job id>" --preview 2 --gpus none # re-render clip_2 into <job>\preview
```

`--preview` re-renders some of a job's clips (same moments, comma-separated clip numbers) with the current code into `<job dir>/preview/`, without touching the job. Use it to compare a clip before and after a change. It also prints how many crop changes the speaker hold removed.

`--parity` renders the best clip on `CLIPPER_GPU` the old way (`Columbia_test.py` in its own process) and the new way, each twice. Add `--gpus none` to skip the GPU comparison. It prints three lines of the share of frames with the same crop decision (follow a speaker or show the whole frame), frames on another person, and the mean crop-centre shift in pixels of the 1080-px-wide clip:

- **old vs old** and **new vs new**: how much each path varies between runs on its own.
- **old vs new**: the change. The two are lined up by picture first, since the old cut often starts one frame earlier.

It then lists every stretch where old and new crop differently, with its time in the video. `<job dir>/parity/` gets `report.json` and a side-by-side still of each stretch (old left, new right), so you can see which one framed the person talking.

Put the winner in `CLIPPER_GPU`, then `modal deploy main.py`.

## Logs

- GPU: `modal app logs ai-podcast-clipper`, or modal.com → Apps → ai-podcast-clipper
- A video's run: `runner.log` in its job folder
- The app server: `%LOCALAPPDATA%\ai-podcast-clipper\app.log`; notification tests: `<data>\stats\notify.log`

## Launcher and app window

`scripts\clipper.ps1` is what the **Podcast Clipper** shortcut runs: if the app already answers on http://127.0.0.1:3000 it only opens a window; otherwise it builds the frontend when its code changed since the last build (or when the running build is older than the code, after a pull or merge: it stops it first; a server started before the build on disk, after an `npm run build` by hand, is restarted on it), starts `next start` (`npm run serve`) in the background without a console window (output in `%LOCALAPPDATA%\ai-podcast-clipper\app.log`) and opens Chrome's or Edge's app mode (no tabs or address bar). Closing the window leaves the server running, so the next open is instant; a video being processed carries on either way.

| Command | What it does |
|---|---|
| `scripts\clipper.ps1` | Start if needed, then open the window |
| `scripts\clipper.ps1 -NoOpen` | Start the server only (the sign-in shortcut uses this) |
| `scripts\clipper.ps1 -Restart -NoOpen` (`npm run start`) | Stop the server if it runs, build if the code changed, start it again; never "address already in use" |
| `scripts\clipper.ps1 -Rebuild` | Build again even if nothing changed |
| `scripts\clipper.ps1 -Stop` (`npm run stop`) | Stop the server (a running video carries on) |
| `scripts\install-shortcut.ps1 [-StartAtSignIn]` | Add the desktop and Start-menu shortcuts (and start the server at sign-in) |
| `scripts\install-shortcut.ps1 -Remove` | Remove the shortcuts it made |

Run them with `powershell -ExecutionPolicy Bypass -File ...`. The app also has a web manifest and icons (`src/app/manifest.ts`), so the browser's install icon makes it a taskbar app.

## Only this computer

The server listens on 127.0.0.1 only, and `src/proxy.ts` (Next.js's proxy, formerly middleware) refuses everything else a browser could send it: a request whose Host is not `127.0.0.1`, `localhost` or `[::1]` (a site that points its own name at this computer, DNS rebinding) gets 403, and any request that changes something (anything but GET, HEAD, OPTIONS) must come from the app's own pages (`Sec-Fetch-Site` same-origin and a matching `Origin`), so a web page you visit can't start a paid run or delete a video.

## Cancel or delete a video

**Cancel** (on a running video's page, beside the timer) runs `runner.py --job-dir <job> --cancel`: it stops the runner and everything it started on this laptop, cancels the job's Modal call and the clip renders it spawned, removes the job's folder from the volume and marks the video "Cancelled at <step>". A re-rank that is cancelled keeps the previous clips. **Try again** then resumes like after any stopped run: a partial download, the saved transcript and clips kept on Modal are reused. Cancel is not offered while the clips are being saved (the run is all but done, and stopping a re-rank's file swap halfway would leave its clip folders mixed). A Modal call that could not be cancelled (offline) stays in `job.json`, and the next run's sweep cancels it.

**Delete** (the bin icon on a finished or failed video's page) removes its job folder, the copy kept for re-ranks and any download left in the temp folder. Its runs stay on the stats page. A running video must be cancelled first. If a clip is open in a player, Windows refuses and nothing is deleted.

From PowerShell, without the app: `python runner.py --job-dir "<data folder>\jobs\<job id>" --cancel`.

## Test deployment

To try changes without touching the real app, set `CLIPPER_APP=ai-podcast-clipper-test` (and optionally `CLIPPER_SECRET`, which otherwise stays the real secret so the key is shared) in `.env` or the shell, then `modal deploy main.py` and run the runner as usual. The test app gets its own volume (`<app>-jobs`) and progress Dict (`<app>-progress`), and the names reach the containers through the settings secret. Remove the line and the runner talks to the real app again. Stop the test app with `modal app stop ai-podcast-clipper-test`; never run `modal app stop` on the real app, which undeploys it.

## Tests and CI

```powershell
pip install -r requirements-dev.txt
python -m pytest tests -q
ruff check .
```

`requirements-dev.txt` has everything the offline suite needs, including `imageio-ffmpeg` (through `requirements-local.txt`); the footage tests also need `ffprobe` on the PATH and skip without them. Their exact-match checks run only when the `ffmpeg` on the PATH (or `FFMPEG_BIN`) is 4.4-6.x like Modal's, because it plays the render container; with a newer one they skip. The torch tests (batched S3FD and LR-ASD) skip without torch (CPU wheels: see the file). Settings for both tools are in `pyproject.toml`. Frontend versions: everything is on its latest release except TypeScript, which stays on 6.0 until typescript-eslint supports 7; `package.json` `overrides` let three plugins inside eslint-config-next (react, jsx-a11y, import) use ESLint 10, which they run on but have not declared yet, so `npm ci` prints no peer warnings. Remove those overrides once the plugins declare ESLint 10. [CI](../.github/workflows/ci.yml) runs the backend (ruff, pytest) and the frontend (`tsc`, `npm run lint`, `npm run format:check`, `npm test`, `npm run build`) on every push.

The frontend's tests (`npm test`, in `ai-podcast-clipper-frontend/tests/`) use Node's own test runner, no test package: Node 22.18 or newer runs the `.ts` files directly, and `tests/resolve.mjs` lets them import `~/` and extensionless paths as the app does. They cover the pure rules: the editor's snapping (`lib/snap.ts`), the post text and the Reels fold (`lib/post-text.ts`), the sentences (`lib/sentences.ts`) and the formatting of times, lengths and stages (`lib/format.ts`). `tests/fixtures/build-lines.json` holds words and the lines backend `moments.build_lines` cuts from them; `sentences.test.ts` checks `lib/sentences.ts` against it and `tests/test_light_editor.py` checks the backend, so a change to the line rules on either side fails a test. If a line rule changes on purpose, change both sides and set the fixture's `lines` to `moments.build_lines` of its `words`.

## YouTube cookies

When YouTube asks to "confirm you're not a bot", yt-dlp can use your YouTube login. Set one of these in the **backend** `.env` (they are read by the runner, which checks them once per run and carries on without cookies if they can't be read, with the reason in `runner.log`; a variable already set in the frontend `.env` or the shell wins):

- **`YTDLP_COOKIES_FILE`**: a `cookies.txt` file. This is the way to use **Chrome**: Chrome (and Edge) on Windows encrypt their cookies so that other programs can't read them, so `YTDLP_COOKIES_FROM_BROWSER=chrome` fails ("Failed to decrypt with DPAPI"). Install the "Get cookies.txt LOCALLY" extension, open youtube.com while signed in, export the cookies for youtube.com, and save the file outside OneDrive and the repo, e.g. `C:\Users\<you>\podcast-clipper-cookies\youtube.txt`. The file signs in as you: keep it private. YouTube rotates cookies, so export again if the bot check comes back.
- **`YTDLP_COOKIES_FROM_BROWSER=firefox`**: Firefox's cookies can be read directly, while you are signed in to YouTube in Firefox.

The file wins when both are set. Cookies are rarely needed: most refusals clear within minutes, and the runner already asks once more a minute later. A `cookies.txt` without youtube.com cookies (an empty export) is skipped with "no YouTube cookies in them" in `runner.log`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "YouTube asked twice, a minute apart, to confirm this computer isn't a bot" | It usually clears within minutes: **Try again** then (the transcript and any partial download are reused). If it keeps happening, set up [YouTube cookies](#youtube-cookies) |
| A YouTube download keeps timing out ("Read timed out", "connect timeout") | Your connection to YouTube's video servers is dropping. **Try again** resumes the download where it stopped. Check that `YOUTUBE_IPV4` is `on` |
| "YouTube changed its player" on a video page, or "n challenge solving failed" in `runner.log` | yt-dlp can't fully read YouTube's new player yet. The next YouTube run upgrades it as soon as a fix is out ([yt-dlp updates](#yt-dlp-updates)); to update now, from the backend folder: `.venv\Scripts\python.exe -m pip install -U "yt-dlp[default]"` |
| "The backend Python environment wasn't found" | Create the backend `.venv` (see the README's setup) or set `RUNNER_PYTHON` in the frontend `.env` |
| App or secret `ai-podcast-clipper` not found | Run `modal deploy main.py`, or create the secret (see the README's setup) |
| No Most replayed graph on a popular video | `runner.log` has the reason. "Sign in to confirm you're not a bot": set up [YouTube cookies](#youtube-cookies), then **Re-rank**. Otherwise YouTube shows no graph for that video yet |
| "Gemini was busy, so these clips were picked without it" | They came from the transcript or were cut around a replay peak. Click **Re-rank** later, or check the model IDs with `tools/rank_moments.py --list-models` |
| HTTP 429 from Hugging Face during the first deploy | Add `HF_TOKEN` to the Modal secret and deploy again |
| Modal auth or token errors | Run `modal setup` again in the backend venv |
| "Model weights missing or damaged" when deploying | Run `pip install gdown; python tools/download_weights.py` |
| Clips rendered but saving failed | Click **Try again**: the clips are still on Modal and are downloaded without rendering again |
