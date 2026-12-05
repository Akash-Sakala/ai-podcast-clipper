# AI Podcast Clipper

Turn a long podcast or interview into ranked, ready-to-post vertical clips for YouTube Shorts, Instagram Reels and TikTok.

Paste a YouTube link or drop an MP4. The app:

- transcribes it and has Gemini find the strongest complete moments, 30 seconds to 2 minutes each (helped by YouTube's "Most replayed" graph when the video has one);
- crops each clip to 9:16 around whoever is speaking, with a camera that holds still and only glides or cuts when it must;
- burns in one-line captions with the spoken word highlighted, and brings every clip to the same loudness.

The heavy lifting runs on rented cloud GPUs ([Modal](https://modal.com)). Nothing stays on Modal; the video is kept on your machine for a week (outside OneDrive, 10 GB cap) so a re-rank needs no new download.

A single-user, local-first fork of [Andreaswt/ai-podcast-clipper-saas](https://github.com/Andreaswt/ai-podcast-clipper-saas): no accounts, payments, S3 or database.

**Stack:** Next.js 16 (React 19, Tailwind 4), Python 3.12, Modal (A10 GPUs), NVIDIA Parakeet TDT 0.6B v2, Gemini, LR-ASD, yt-dlp, FFmpeg.

## Demo

https://github.com/user-attachments/assets/4f1256f4-8035-4e74-be25-355fda692fc8

A 37-minute podcast became 5 ranked clips in 7 minutes for about $0.12 of GPU time (measured on the earlier pipeline that uploaded the whole video).

## How it works

```mermaid
flowchart LR
    subgraph laptop["Your machine"]
        ui["Browser<br/>127.0.0.1:3000"] --> app["Next.js app<br/>job folders in data/jobs"]
        app --> runner["runner.py"]
    end

    yt[("YouTube")] -- "audio, then video" --> runner
    sb[("SponsorBlock, Most replayed")] -. "parts to skip, hotspots" .-> runner
    runner -- "1. audio" --> vol[("Modal volume")]
    runner -- "2. footage of each chosen clip" --> vol

    subgraph modal["Modal"]
        p1["Phase 1: transcribe_and_rank<br/>Parakeet v2 on 1 GPU, then Gemini on CPU"]
        p2["Phase 2: render_clips<br/>one GPU container per clip, in parallel"]
        p1 --> p2
    end

    vol --> p1
    p1 <-. "API" .-> gemini["Gemini"]
    vol --> p2
    p2 -- "clips" --> vol
    vol -- "each clip as it is ready" --> runner
```

1. **Add a video.** The app creates a job folder and starts `runner.py` in the background, which reads the Most replayed graph and SponsorBlock segments (a few seconds, no download).
2. **Phase 1.** The audio goes to Modal first: Parakeet transcribes it and Gemini ranks the moments (no GPU billed while it ranks). Meanwhile the laptop downloads the YouTube video.
3. **Phase 2.** The laptop cuts each chosen clip's footage out of the video (no re-encode) and uploads only that. Every clip renders at once in its own GPU container: LR-ASD finds the speaker, then one encode crops to 9:16 and adds the captions, -14 LUFS audio and, for YouTube videos, a credit card over the last 4.5 seconds (thumbnail, channel, title and where the clip sits in the episode).
4. **Save.** The runner downloads each clip as soon as it is ready and the app shows it at once. The audio and footage are then deleted everywhere; the video stays only on your machine, for re-ranks.

**Speed and cost** (real runs on a 4-8 Mbps uplink): the original single-phase pipeline took 13 minutes for a 30-minute video, 8 of them uploading it. Now a 35-141 minute video takes about 4-5 minutes and $0.26, Gemini included.

## How it's built

- **Parallel GPU containers:** one A10 per clip, each clip encoded once on NVENC; every video shows its time and estimated cost (Modal plus the Gemini tokens it used).
- **Audio first, then only the footage you need:** the video is never uploaded whole unless it has to be (see [advanced.md](docs/advanced.md#fallbacks-to-the-whole-video)).
- **Parakeet TDT 0.6B v2:** about 111x real time on an A10, English only; chosen over Whisper-family and Parakeet v3 on this project's own podcasts.
- **Light editor:** a player on the source video with a timeline whose handles snap to sentences (or single words), caption fixes written into the transcript itself, and changes kept as drafts until any number of edited clips render together; the sentence list mirrors the ranking's own line rules, so edits land on the same cut points.
- **Complete clips, ranked by value:** Gemini Flash-Lite reads the transcript in 15-minute pieces and proposes moments, quoting the line where each one pays off; code checks the payoff is inside the cut, and one Gemini Flash judge call re-reads every final clip, fixes boundaries and marks incomplete ones, which never outrank complete ones. For YouTube videos the score blends 60% Gemini with 40% how often viewers replay that part. One more call writes each chosen clip's title, caption and hashtags.
- **Nothing kept on Modal:** the video stays on your machine for 7 days after its last use (10 GB cap), so Re-rank reuses it and the saved transcript.
- **Run ledger:** every run is appended to `data/stats/runs.jsonl`, so the stats page keeps its numbers when you delete a video.

## Requirements

- Windows, macOS or Linux (no local GPU needed)
- [Node.js](https://nodejs.org) 20.9 or newer (22 LTS recommended), [Python 3.12](https://www.python.org/downloads/) and Git
- A [Modal](https://modal.com) account (the Starter plan includes $30/month of credits) and a [Gemini API key](https://aistudio.google.com/apikey) from a project with billing on: the free tier runs out within a few videos a day. Ranking costs about $0.05-0.12 per video on Gemini 3.8 Flash (2026 prices; Google doubles them on 2027-01-01).
- Optional: a [Hugging Face token](https://huggingface.co/settings/tokens), if the first deploy hits download rate limits

## One-time setup

Commands are for PowerShell. On macOS/Linux, activate the venv with `source .venv/bin/activate` and use `cp` instead of `Copy-Item`.

```powershell
git clone https://github.com/Akash-Sakala/ai-podcast-clipper.git
cd ai-podcast-clipper\ai-podcast-clipper-backend
py -3.12 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements-local.txt
Copy-Item .env.example .env

pip install gdown
python tools/download_weights.py          # face-detector weights (about 90 MB), checked by SHA-256

modal setup
modal secret create ai-podcast-clipper-secret GEMINI_API_KEY=<your key> HF_TOKEN=<optional token>
modal deploy main.py                # the venv's modal (1.7); refuses to deploy if the weights are missing

cd ..\ai-podcast-clipper-frontend
npm install
```

Deploy with the venv's `modal` (activated, or `.\.venv\Scripts\modal deploy main.py`): `main.py` refuses an older one, such as a `modal` installed in a system Python, because the deploying client also runs inside the containers and Modal retires old clients (1.1.4 stops starting apps on 2027-01-01). The first deploy builds the CUDA image with the Parakeet weights (about 2.5 GB) and takes a while. After changing settings or bundled code, deploy again: see [what needs a redeploy](docs/advanced.md#when-to-redeploy). With the standard folder layout no frontend `.env` is needed.

## Running

Make a **Podcast Clipper** shortcut once (desktop and Start menu; `-StartAtSignIn` also starts the server when you sign in, so it opens instantly):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-shortcut.ps1 -StartAtSignIn
```

The shortcut starts the app if it isn't running, rebuilds it first when the code changed, and opens it in its own window (Chrome's or Edge's app mode). Closing the window leaves the server running; `scripts\clipper.ps1 -Stop` stops it. You can also install it from the browser (the install icon in the address bar) for a taskbar icon.

By hand: `cd ai-podcast-clipper-frontend; npm run start`, then open http://127.0.0.1:3000. It (re)starts the app in the background, building it first when the code changed, so it works whether or not the app is already running; `npm run stop` stops it. For development with hot reload use `npm run dev`. The app answers only on this computer and refuses requests from other sites.

**Upgrading from a version that kept its data in the repo:** run `powershell -ExecutionPolicy Bypass -File scripts\move-data.ps1` once. It moves `data\` to `%LOCALAPPDATA%\ai-podcast-clipper\data`, out of OneDrive; until then the app keeps using `data\`.

- **Home:** paste a YouTube link, click **Upload MP4**, or drop a file (up to 4 GB). Each video shows up under **Your videos** with live status.
- **Running video:** the strip says what is happening ("Transcribing 38 min of audio"); **Cancel** stops it (the run on Modal too); **Try again** later picks up where it stopped.
- **Clips ready:** the first time you open a finished video, its clips land in rank order and #1 lights up once; **Watch #1** opens the best clip. A click or key skips it, and it never plays for clips you watched arrive.
- **Clips page:** clips best first, a viewer as tall as the window (arrow keys or swipe; **Full screen**, F or a double-click shows the clip alone at the screen's full height, Esc comes back), score breakdowns, the Most replayed graph, download one or all as a ZIP.
- **Post by hand:** each clip gets a Shorts title, caption and hashtags written by Gemini; the viewer shows them exactly as they will be pasted (the Shorts title, then the text that is both the Shorts description and the Reels caption, with a mark where Reels folds it to "more"), with **Copy** beside each block; click the text to edit it there, and mark the clip **Posted** on Shorts or Reels. The score breakdown sits folded under **Why this clip**. The title is the clip's one title, on its card and in its file name too. Home shows "2 of 5 posted" per video.
- **Edit a clip:** turn on **Settings > Clip editor** (off by default, so the viewer shows clips and their details alone). The viewer's **Edit** tab then plays the video the clip came from, paused at the clip's start, with a timeline under it: watch and scrub freely, drag the amber handles (they snap to sentences; hold **Alt** or turn on **Words** for single words), or click a sentence. **Hear start** and **Hear end** play across each cut. **Captions** lists the clip's words: click one to fix it in the transcript itself. Changes are drafts, kept even if you close the app, until you render: **Render this clip**, or **Render N clips** above the clips page for every edited clip at once (in parallel, about 2-4 minutes; the old clips stay until the new ones are ready). **Undo edit** goes back to the range Gemini picked; **Rewrite with Gemini** writes its post text again. See [advanced.md](docs/advanced.md#light-editor).
- **Re-rank** asks Gemini again (no new transcription or download) and lets you keep the best of the old and new clips, clip by clip; the button says how many it keeps and deletes, and a clip you marked posted is named before it goes. **Try again** restarts a failed video; **Render again** re-renders the same moments when every clip failed.
- **Delete** (bin icon) removes a video's clips, transcript and kept video; its stats stay.
- **Stats** (chart icon): cost and time per run and per stage, and Modal's bill for the month.
- **Settings** (gear icon), in three groups: **Clips** (clips per video; Viewer replays: Off, Light, Balanced or Strong; skip sponsor reads; the credit card at the end), **App** (currency; a notification when a video is done, with a Test button: on Windows it comes from Windows, so it reaches you with the app minimised or over a full-screen video) and **Storage** (kept videos).

Stopping the app does not stop a running video; the app catches up when you start it again. Settings, command line and troubleshooting: [docs/advanced.md](docs/advanced.md).

## Limitations

- English only. Needs a Modal account and a Gemini key.
- YouTube sometimes asks to confirm you're not a bot. The runner asks again a minute later; if the run still fails, **Try again** a few minutes later. If it keeps happening, set up [cookies](docs/advanced.md#youtube-cookies).
- Videos that are not H.264 MP4/MOV with one AAC track upload whole in phase 2 (slower, same result).
- SponsorBlock data is non-commercial (CC BY-NC-SA 4.0); turn it off for commercial use.
- Tested end to end on Windows with Modal: YouTube videos, uploaded MP4s, re-ranks and the recovery paths.

## Development

```powershell
cd ai-podcast-clipper-backend
pip install -r requirements-dev.txt
python -m pytest tests -q          # offline; torch tests skip without torch
ruff check .

cd ..\ai-podcast-clipper-frontend
npx tsc --noEmit; npm run lint; npm run format:check; npm test; npm run build
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs both on every push. The backend's modules sit flat on purpose (Modal bundles them by name); developer tools live in `ai-podcast-clipper-backend/tools/`. What changed from the original project: [CHANGES.md](CHANGES.md). An editable version of the diagram: [docs/architecture.excalidraw](docs/architecture.excalidraw) (open it at [excalidraw.com](https://excalidraw.com)).

## Credits & license

MIT, see [LICENSE](LICENSE). Based on [Andreaswt/ai-podcast-clipper-saas](https://github.com/Andreaswt/ai-podcast-clipper-saas) by Andreas Trolle. Active speaker detection by [LR-ASD](https://github.com/Junhua-Liao/LR-ASD) (MIT). Uses SponsorBlock data licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) from [sponsor.ajay.app](https://sponsor.ajay.app/). Exchange rates by [Frankfurter](https://frankfurter.dev) and [ExchangeRate-API](https://www.exchangerate-api.com). Fonts: Geist and Bricolage Grotesque (SIL Open Font License). Demo music: "Happy Beats / Business Moves Vol. 1" by Sascha Ende, [ende.app](https://ende.app) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
