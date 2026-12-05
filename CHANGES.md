# Changes vs. upstream

Forked from [Andreaswt/ai-podcast-clipper-saas](https://github.com/Andreaswt/ai-podcast-clipper-saas) (MIT) and turned into a single-user, local-first tool. This file lists the final state; the git log has the narrative.

## What differs from upstream

**Removed**
- The SaaS layer: NextAuth login, Stripe billing and credits, Prisma/Postgres, the Inngest queue, S3 uploads and the bearer-token FastAPI endpoint.
- WhisperX (replaced by Parakeet), the AVA training and evaluation files of the vendored LR-ASD, and six unused shadcn components.

**Pipeline (`main.py` on Modal, `runner.py` and its modules on the laptop)**
- A Modal volume exchange instead of S3 and HTTP. Two functions replace upstream's single call: `transcribe_and_rank` (phase 1) and `render_clips` (phase 2).
- Two-phase upload: the audio goes up first, then only a stream-copied footage piece per chosen clip (with the clips' end cards, in one Modal batch). The whole video is uploaded only as a fallback. The YouTube download prefers at most 30 fps.
- `runner.py` (a CLI too) with modules for the job store, YouTube, transfers, phases, cutting, cleanup and the run ledger: downloads with yt-dlp, uploads to the volume, calls the two functions, saves each clip as it renders, and cleans up.
- A file-based job store (`job.json`, locked atomic writes) that detects dead runners, so a job never hangs as "processing".
- Nothing stays on Modal after a run. The video is kept on the laptop (`%LOCALAPPDATA%\ai-podcast-clipper\videos`) for 7 days after its last use, 10 GB cap, so a re-rank needs no new download.
- One YouTube lookup per run: the video downloads from what the audio download learned about it. A "confirm you're not a bot" refusal is asked again once, a minute later, before the run fails.
- yt-dlp kept current (`ytdlp_update.py`): upgraded with pip before a YouTube run once a day, sooner after YouTube changes its player; a download that couldn't fully read the player gets a note on the video page.

**Transcription and ranking**
- [NVIDIA Parakeet TDT 0.6B v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2) (ONNX on CUDA, unbatched, English only), chosen over Parakeet v3 and Whistle on this project's own podcasts.
- Moment selection rewritten (`moments.py`, `prompts/`): a six-part rubric with a code-computed, value-first score; clips of 30 s to 2 minutes that hold one whole thought (Gemini quotes the payoff line, code checks it is inside the cut); one judge call that re-reads every final clip and may correct its boundaries; overlap removal; top N by score.
- Proposals from Gemini Flash-Lite on 15-minute pieces, judged by Flash (`GEMINI_PROPOSE_MODEL`): the same or better picks as Flash alone, 25-50% less Gemini cost once Flash doubles on 2027-01-01.
- An ordered Gemini model chain (a stalled request or used-up quota goes straight to the next model) and transcript-based fallback picks, so a job is never empty.
- Most replayed hotspots and SponsorBlock filtering for YouTube videos; the final score blends Gemini (60%) with the audience (40%).
- Post text per clip: one more Gemini call writes a Shorts title, a caption and 3-5 hashtags, checked in code.

**Rendering**
- One A10 container per clip, all at once (`CLIPPER_GPU`); LR-ASD in-process with batched S3FD and speaker scoring; one NVENC encode per clip.
- Flash-frame removal, a 0.5 s speaker hold, and a steady virtual camera (`camera.py`): still framings that glide only when the speaker leaves a safe zone, glides or cuts between speakers by distance, no camera-moving switch shorter than 1.5 s. Frames where nobody scores as speaking stay on the last speaker instead of flipping to the whole frame.
- Captions on one line of 3-5 words that never cross a sentence, 25% up from the bottom, the spoken word in amber (`#F5A524`).
- Audio brought to -14 LUFS; an encode that fails with that step is retried without it, so an optional step never costs a clip.
- An end-credit card over the last 4.5 seconds of clips from YouTube videos (thumbnail, channel, title and where the clip sits in the episode), drawn on the laptop (`endcard.py`).
- Per-clip error isolation; start-up checks for the GPU and NVENC; a runtime CUDA image; `Columbia_test.py` kept as the parity reference; LR-ASD vendored with a NumPy 2 fix.

**App (Next.js, bound to 127.0.0.1)**
- Home: paste a link (checked as you type or paste) or drop an MP4 (up to 4 GB) with upload progress; a video list with running videos first, best scores, and where and why a run failed.
- While a video runs: a step rail that says what is happening ("Transcribing 38 min of audio"), a titled place per clip that turns into the clip when it is saved, a "clips ready" line with Watch #1, a clips-ready reveal the first time a finished set is opened (clips land in rank order, #1 lights up once), the step in the tab title, and a done notification (from Windows on Windows, so it reaches you minimised or over a full-screen video).
- Clips: a full-screen viewer (keyboard, swipe, linkable) that closes back into its card, muted hover previews, one title per clip (its post title), post text with Copy title and Copy description for Shorts, Copy caption for Reels and a Posted mark for each ("2 of 5 posted" on home), a ZIP of all clips.
- A light editor in the viewer: the source video with a timeline and snapping handles (sentences, or words with Alt), Hear start and Hear end, caption words fixed in the transcript itself, drafts kept until rendered, and every edited clip rendered in one run (`editor.py`, `runner.py --edit-clips`); undo, and Gemini rewrites a clip's post text (`write_post` on Modal).
- Re-rank (reuses the transcript and the kept video, then lets you keep the best of both sets, clip by clip; the button says what it keeps and deletes, and posted clips about to go are named), Try again (resumes downloads, reuses the transcript, fetches clips kept on Modal), Render again, Cancel and Delete.
- Stats: Modal's monthly bill, cost and time per run and per stage, Gemini spend, from a run ledger (`data/stats/runs.jsonl`) that survives deleting a video; costs in dollars or rupees.
- Settings in three groups (Clips, App, Storage) with one Viewer replays control and per-control "Saved" feedback; light and dark themes; motion tokens, tooltips and 44 px touch targets; one live copy of the jobs shared by every page and tab.
- A launcher and desktop shortcut (`scripts/clipper.ps1`), an installable app window, requests from other sites refused (`src/proxy.ts`), data outside OneDrive.

**Tooling**
- `tools/benchmark_gpu.py` (GPU comparison, crop parity, clip previews), `tools/rank_moments.py` (ranking preview and comparison), `tools/download_weights.py` with a deploy-time weights check, a test deployment through `CLIPPER_APP`, pinned requirements, ruff and pytest, CI.

**Unchanged from upstream:** the LR-ASD model and speaker-selection rules.

## History

- 2026-10-15 `main`: SaaS layer removed, local runner, file-based job store, YouTube and MP4 intake
- 2026-10-24 `feat/improvement`, `feat/ux-improvement`, `feat/clean-cuts-dedup`: Parakeet and ranked moments, redesigned UI, re-rank, clean cuts, duplicate check
- 2026-10-25 `feat/fast-render`: parallel per-clip GPU rendering, steady crop, flash-frame removal
- 2026-10-25 `chore/repo-cleanup`, `docs/readme-demo`: license, diagram, dead code, README demo
- 2026-10-25 `feat/stats-dashboard`: stats page with Modal cost and time per video
- 2026-10-30 `feat/cloud-download`: videos deleted after each run (its Modal download was removed on 2026-11-14)
- 2026-11-14 `feat/most-replayed`: Most replayed hotspots, audience score, SponsorBlock
- 2026-11-14 `feat/stats-ledger`: run ledger, stats page v2, settings page, rupee costs, laptop-only downloads
- 2026-11-14 `feat/optimized-version`: runner and frontend split into modules, two-phase upload, fps-capped download, robustness fixes, pinned dependencies, tooling and CI
- 2026-11-15 `feat/clip-quality-and-rerank`: complete clips up to 2 minutes with a payoff check and a judge call, kept videos, clip-by-clip comparison after a re-rank, video download during the audio upload, clips shown as they land
- 2026-11-20 `feat/ui-foundation`: motion tokens, tooltips, touch-sized controls, contrast pass
- 2026-11-21 `feat/ui-live-run`: live run view with a titled place per clip, running logo, progress in the tab title, optional done notification
- 2026-11-21 `feat/ui-home`: link checked as it is typed, paste anywhere, full-page drop target, upload progress, video list at a glance
- 2026-11-21 `feat/ui-stats-settings`: stats breakdown popovers and gliding values, per-control "Saved" feedback in settings
- 2026-11-21 `feat/ui-clip-viewer`: full-screen clip viewer, poster cards with hover previews, neutral titles for fallback clips
- 2026-11-21 `fix/gemini-failover`: stalls and used-up quotas go straight to the next Gemini model; 75 s request timeout
- 2026-11-22 `feat/gemini-token-costs`: Gemini tokens and cost per call, in each video's details, the stats page and `tools/rank_moments.py`
- 2026-11-22 `fix/live-sync`: the home list and a video's page stay in sync across pages and tabs; busy job files retried
- 2026-11-22 `fix/run-timings`: a run's Modal time no longer counts the wait for the video download
- 2026-11-22 `fix/resume-video-transfer`: Try again after a failed save keeps how the video was sent
- 2026-11-22 `fix/cancel-clip-renders`: a killed or failed run also cancels the clip renders it started on Modal
- 2026-11-28 `feat/daily-use-quick-wins`: launcher and desktop shortcut, installable window, Cancel and Delete, requests from other sites refused, data moved out of OneDrive
- 2026-11-28 `feat/caption-style`: one-line captions of 3-5 words, the spoken word in amber, -14 LUFS audio, Render again
- 2026-11-28 `feat/post-copy`: post text per clip, editable and copyable, with posted marks
- 2026-11-28 `feat/end-card`: end-credit card over the last 4.5 seconds of clips from YouTube videos
- 2026-11-28 `fix/upload-batching`: every upload sends its files in one Modal batch (about 5 s per file saved)
- 2026-11-28 `chore/docs-sync-1128`: launcher, app window and localhost guard documented
- 2026-11-29 `feat/steady-camera`: steady virtual camera and quiet-frame framing; re-rank progress like a first run's; Windows done notifications for every run end
- 2026-11-29 `fix/ytdlp-freshness`, `fix/ytdlp-test-clock`: yt-dlp kept current and YouTube player trouble flagged on the video page
- 2026-11-29 `docs/crisp-docs`: README, CHANGES and advanced.md tightened; the finished UI plan archived
- 2026-11-29 `chore/code-health`: developer tools moved to `tools/`, ranking split into stages, broad error handling narrowed or explained, runner start-up code shared
- 2026-11-29 `chore/upgrade-next16`: Next 16, ESLint 10, lucide-react 1, TypeScript 6 and the rest of the frontend at their latest versions; code fixed for React's stricter hook rules and a hydration mismatch
- 2026-12-01 `feat/settings-declutter`: Settings in three groups; Most replayed and audience weight merged into Viewer replays (Off, Light, Balanced, Strong); the notification test inside its row; the YouTube downloader row only when it needs attention; the rupee rate moved to the Stats page
- 2026-12-01 `feat/light-editor`: edit a clip by whole sentences, preview it from the local video, re-render only that clip, undo, and rewrite its post text with Gemini
- 2026-12-02 `feat/light-editor` (v2): a source player with a YouTube-style timeline and drag handles that snap to sentences or words, Hear start and Hear end, caption word fixes saved into `transcript.json`, drafts saved in job.json until rendered, and Render N edited clips in one parallel run with per-clip results; an edit log (`data/stats/edits.jsonl`) for tuning the automatic cuts later; Windows notifications no longer fail for videos whose title has a curly apostrophe (Here’s)
- 2026-12-02 `feat/viewer-fullscreen`: the clip viewer's clip reaches the window's full height on wide windows (about a fifth taller), Full screen (button, F, double-click) shows the clip alone at the screen's height, and a Settings switch (Clip editor, off by default) shows or hides the Edit tab
- 2026-12-04 `fix/app-restart`: `npm run start` no longer fails with "address already in use" when the app already runs in the background (started at sign-in or by the shortcut): it restarts it, building first when the code changed; `npm run stop` stops it; the shortcut also restarts a server that was built again by hand while it ran; `npm run preview` removed (`npm run start` does both)
- 2026-12-04 `fix/viewer-and-safety`: moving to another clip in the viewer shows its poster and length at once (no black frame, no previous clip's length); closing the viewer shrinks the clip back into its card; after a re-rank the button reads "Keep 5, delete 5" in a bar that stays in view, and names posted clips that would be deleted; reduced motion now drops only movement (fades stay); failed requests say what happened instead of "Request failed (409)"; the end card setting is called "Credit the episode at the end"
- 2026-12-05 `feat/manual-posting`: posting by hand from the laptop: the Post panel has a row per platform, Shorts with Copy title and Copy description (YouTube's two boxes), Reels with Copy caption, each with its Posted toggle (its tally lamp fills amber, 200 ms); Copy all and the per-field copy buttons are gone; a clip has one title, its post title, on the card, in the viewer, in download names and in the ZIP; home rows say "2 of 5 posted"; `.impeccable/` (a design plugin's local state) is git-ignored
- 2026-12-05 `feat/clips-ready`: the first time a finished video is opened, its clips land in rank order 60 ms apart and #1's ring lights up once, under a "5 clips ready" banner with Watch #1 (once per clip set, a click or key skips it, never for clips watched arriving, nothing for sets made before it); while a video runs the strip says "Transcribing 38 min of audio" and "Gemini is reading 38 min of transcript"
- 2026-12-05 `feat/gemini-cost`: Gemini Flash-Lite now reads the transcript in 15-minute pieces and proposes the moments, and Flash judges them (new deploy setting `GEMINI_PROPOSE_MODEL`); on three December videos the final picks scored the same or higher (81-82 vs 81) in the same ~20 s, and Gemini will cost 25-50% less per video after Flash's price doubles on 2027-01-01; the job's Info panel names both models
- 2026-12-05 `chore/modal-1-7`: the Modal client moves to 1.7 (`modal>=1.7.0,<1.8`; 1.1.4, which a system Python's `modal` had deployed with, stops starting apps on 2027-01-01); `main.py` refuses to deploy from a client older than the pin and prints the venv command; the private upload hooks in `transfer.py` were checked against 1.7.0; one test keeps the pin, the guard and the upload's tested range equal
- 2026-12-05 `chore/legacy-cleanup`: code kept for data from older versions is gone: re-ranks of jobs from the removed Whistle engine (`transcript="uploaded"`, `Transcriber.transcribe_ranges`, `render_clips`' clip words), the job statuses of the single-phase app, and the fallback to a `data\` folder inside the repo with its `scripts\move-data.ps1`; the docs' cost and speed figures follow the December runs
- 2026-12-05 `feat/post-preview`: the viewer's Post panel shows the post as it will be pasted: the Shorts title, then the text that is both the Shorts description and the Reels caption, with an amber mark where Reels folds it to "more"; Copy sits beside each block, a click on the text edits it in place (Escape or Done closes the editor, not the viewer), Posted on Shorts / Reels below; the score breakdown is folded under "Why this clip" and stays open or closed from clip to clip
- 2026-12-05 `perf/end-card-encode`: each clip renders about 16 s (a quarter) faster and cheaper with the same pixels: the end card's looped image is fed to FFmpeg only over the seconds it shows, not the whole clip
- 2026-12-05 `perf/render-overlap`: each clip renders about 3 s faster with the same frames: the audio, loudness and scene-cut reads of a clip's footage now run alongside face detection instead of before it (needs `modal deploy`).
- 2026-12-05 `feat/reels-hook`: captions open with the hook, inside the 125 characters Reels shows before "more" (then what the viewer gets, then a question); Gemini also gets each clip's opening line, and the report counts the hooks that fit (20 of 20 on the four December videos, from 18, and no more "X explains..." openers); needs `modal deploy`; `tools/rewrite_captions.py` writes the captions of finished clips again with the current prompt (caption only; posted and hand-edited ones left alone), used once on all 20 December clips
- 2026-12-05 `chore/frontend-tests`: the web app has unit tests (`npm test`, Node's own test runner, no new package; also in CI) for the editor's snapping, the post text and Reels fold, the sentences and the time/stage formatting; one shared fixture checks that the web app and the backend cut a transcript into the same lines.
