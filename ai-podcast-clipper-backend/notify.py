"""
"Your video is done" as a Windows notification, from the runner (laptop only).

When a run ends (a first run, Try again, Render again, a re-rank; done or failed), the
runner shows a Windows notification, so it reaches the owner wherever they are: the app's
window minimised, in another program, or closed (the server keeps running). Browser
notifications are not used on Windows: a minimised or background page is slowed to about
one timer a minute, and may be frozen, so it can't be trusted to notify in time.

The one exception is a page you are looking at: each open page tells the server every 20 s,
and whenever that changes, whether it is visible and focused, and says when it closes
(src/app/api/clients, written to <data>/clients.json). A page seen in front in the last
FOCUS_FRESH_SECONDS shows the app's own banner and toast, so Windows stays quiet.

A runner that dies without finishing can't notify: the app marks such a job "stopped
unexpectedly" and runs `runner.py --job-dir <dir> --notify` for it (lib/stale-jobs.ts).

The notification is checked in Windows' notification history after it is shown; if it is
not there (our app id refused), it is shown again under Windows PowerShell's own id.
Follows Settings > "Notify me when a video is done". Never raises: a notification is a
courtesy, never a reason for a run to fail.
"""

from __future__ import annotations

import base64
import json
import os
import pathlib
import re
import subprocess
import sys
import time
from xml.sax.saxutils import escape, quoteattr

APP_NAME = "Podcast Clipper"
AUMID = "PodcastClipper.App"
# Windows PowerShell's own id: always registered, used if ours can't be.
FALLBACK_AUMID = r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
CLIENTS_FILE = "clients.json"
# "urgent" = an important notification (Windows 11): it gets through Do not disturb, also
# Windows' full-screen rule, for this app only, once the owner allows it (Windows asks on
# the first one). "reminder" (NOTIFY_SCENARIO=reminder) gets through ordinary Do not
# disturb for every app that sends one, and not the full-screen rule.
SCENARIO = (os.environ.get("NOTIFY_SCENARIO") or "urgent").strip().lower()
if SCENARIO not in ("urgent", "reminder"):
    SCENARIO = "urgent"
FOCUS_FRESH_SECONDS = 45    # a page in front reports every 20 s, and at once when it goes to the back
APP_URL = (os.environ.get("CLIPPER_URL") or "http://127.0.0.1:3000").rstrip("/")
ICON = (pathlib.Path(__file__).resolve().parent.parent / "ai-podcast-clipper-frontend" / "public" / "icon-192.png")


def _log(message: str) -> None:
    print(message, flush=True)


def wants_notifications(data_dir: pathlib.Path) -> bool:
    """Settings > "Notify me when a video is done" (<data>/settings.json), off by default."""
    try:
        return bool(json.loads((data_dir / "settings.json").read_text(encoding="utf-8")).get("notifyWhenDone"))
    except (OSError, ValueError, AttributeError):
        return False


def page_in_front(data_dir: pathlib.Path, now_ms: float | None = None) -> bool:
    """True when an app page was visible and focused (the owner looking at it) in the last
    FOCUS_FRESH_SECONDS: it shows the app's own banner and toast."""
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    try:
        clients = json.loads((data_dir / CLIENTS_FILE).read_text(encoding="utf-8")).get("clients") or {}
    except (OSError, ValueError, AttributeError):
        return False
    for client in clients.values():
        if not isinstance(client, dict):
            continue
        seen = client.get("seen")
        if isinstance(seen, (int, float)) and now_ms - seen <= FOCUS_FRESH_SECONDS * 1000 and client.get("focus"):
            return True
    return False


def display_title(data: dict) -> str:
    meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
    return str(meta.get("title") or data.get("title") or "Your video").strip()


def rerank_outcome(data: dict) -> str | None:
    """A re-rank that made no new set: "no-clips" (it found nothing) or "failed". The job
    keeps its previous clips (and so reads "done" when it had some), so its clip count
    says nothing about this run. None for any other run."""
    if isinstance(data.get("comparison"), dict):
        return None
    runs = data.get("runs") if isinstance(data.get("runs"), list) else []
    last = runs[-1] if runs and isinstance(runs[-1], dict) else {}
    if last.get("mode") != "rerank":
        return None
    return last.get("status") if last.get("status") in ("no-clips", "failed") else None


def _clip_number(name) -> int:
    match = re.fullmatch(r"clip_(\d+)\.mp4", str(name or ""))
    return int(match.group(1)) + 1 if match else 0


def _clip_list(numbers: list[int]) -> str:
    """[4] -> "Clip 4", [4, 5] -> "Clips 4 and 5" (editor.clip_list, capitalised)."""
    if len(numbers) == 1:
        return f"Clip {numbers[0]}"
    return "Clips " + ", ".join(str(n) for n in numbers[:-1]) + f" and {numbers[-1]}"


def edit_outcome(data: dict) -> dict | None:
    """The light editor's last run (editor.py), when it was the last run: {"clips": the
    numbers of the clips it rendered, "done": those now in place, "unchanged": every clip it
    was asked for that is not (failed or refused)}. Reads a v1 run ({clip, status}) too.
    None for any other run."""
    edit = data.get("clipEdit")
    if data.get("mode") != "edit" or not isinstance(edit, dict):
        return None
    if isinstance(edit.get("clips"), list):
        names = [str(c) for c in edit["clips"]]
        results = edit.get("results") if isinstance(edit.get("results"), dict) else {}
    else:                                   # v1: one clip
        names = [str(edit.get("clip"))] if edit.get("clip") else []
        results = {name: "done" if edit.get("status") == "done" else "failed" for name in names}
    errors = edit.get("errors") if isinstance(edit.get("errors"), dict) else {}
    done = [name for name in names if results.get(name) == "done"]
    unchanged = [name for name in names if name not in done] + [name for name in errors if name not in names]
    return {"clips": [_clip_number(n) for n in names], "done": [_clip_number(n) for n in done],
            "unchanged": sorted(_clip_number(n) for n in unchanged)}


def edit_heading(edit: dict) -> str:
    clips, done, unchanged = edit["clips"], edit["done"], edit["unchanged"]
    if done and len(done) == len(clips):
        return f"Clip {done[0]} is ready again" if len(done) == 1 else f"{len(done)} clips are ready again"
    if done:
        return f"{len(done)} of {len(clips)} clips are ready again"
    asked = clips or unchanged
    return f"Couldn't render clip {asked[0]} again" if len(asked) == 1 else "Couldn't render the edited clips"


def finished_heading(data: dict) -> str | None:
    """The same words as the app's toasts and browser notification; None when there is
    nothing to say (still running, or cancelled by the owner)."""
    status = data.get("status")
    if data.get("cancelledAt") or status not in ("done", "failed"):
        return None
    edit = edit_outcome(data)
    if edit is not None:
        return edit_heading(edit)
    outcome = rerank_outcome(data)
    if outcome == "failed" or (status == "failed" and data.get("mode") == "rerank"):
        return "A re-rank failed"
    if outcome == "no-clips":
        return "No new clips came out of a re-rank"
    if status == "failed":
        return "A video failed"
    comparison = data.get("comparison")
    if isinstance(comparison, dict):
        count, what = len(((comparison.get("new") or {}).get("clips")) or []), "new clip"
    else:
        count, what = len(data.get("clips") or []), "clip"
    if count == 0:
        return "No clips came out of a video"
    return f"1 {what} ready" if count == 1 else f"{count} {what}s ready"


# Where a failed run stopped, in the app's words (failureSentence in lib/format.ts).
FAILED_AT = {
    "audio": "Couldn't send the audio to Modal.",
    "downloading": "Couldn't download this video.",
    "uploading": "Couldn't upload the video to Modal.",
    "clips": "Couldn't send the clips to Modal.",
    "transcribing": "Transcription failed on the GPU.",
    "ranking": "Finding moments failed.",
    "rendering": "Rendering the clips failed.",
    "saving": "Couldn't save the finished clips.",
}


def step_time(seconds: float) -> str:
    """'4 min 12 s', as the app writes it (stepTime in lib/format.ts)."""
    s = round(seconds)
    if s < 60:
        return f"{s} s"
    if s >= 600:
        return f"{round(s / 60)} min"
    return f"{s // 60} min {s % 60} s" if s % 60 else f"{s // 60} min"


def failure_text(data: dict) -> str:
    error = str(data.get("error") or "").lower()
    if "stopped unexpectedly" in error:
        return "The run stopped unexpectedly."
    if "sign in" in error or "not a bot" in error:
        return "YouTube asked to confirm this computer isn't a bot. Try again in a few minutes."
    if "modal deploy" in error:
        return "The Modal app needs a new deploy."
    return FAILED_AT.get(str(data.get("failedStage") or ""), "Something went wrong while processing.")


def finished_body(data: dict) -> str:
    """The video's title, then what happened: how long it took, where it stopped, or that
    the previous clips are kept."""
    title = display_title(data)
    edit = edit_outcome(data)
    if edit is not None and edit["unchanged"]:
        unchanged = edit["unchanged"]
        if not edit["done"]:
            return f"{title}. The clip is unchanged." if len(unchanged) == 1 else f"{title}. The clips are unchanged."
        return f"{title}. {_clip_list(unchanged)} {'is' if len(unchanged) == 1 else 'are'} unchanged."
    outcome = rerank_outcome(data)
    if data.get("status") == "failed" or outcome == "failed":
        text = f"{title}. {failure_text(data)}"
    else:
        total = (data.get("timings") or {}).get("total") if isinstance(data.get("timings"), dict) else None
        took = f" Took {step_time(total)}." if isinstance(total, (int, float)) and not outcome else ""
        text = f"{title}.{took}"
    if outcome and data.get("clips"):
        text += " Your previous clips are kept."
    return text


def toast_xml(heading: str, body: str, url: str) -> str:
    """An *important* notification (scenario "urgent", Windows 11) with Open and Dismiss
    buttons and Windows' standard notification sound.

    Windows turns Do not disturb on by itself while an app is full screen (a video, a game),
    and that rule hides every banner, ordinary and priority ones alike, a *reminder* (which
    ordinary Do not disturb lets through) included.
    An important notification gets through Do not disturb, the full-screen rule included,
    for this app only, once the owner allows it: Windows asks on the first one, and the
    switch is "Allow app to send important notifications when do not disturb is on" on
    the app's page in Settings > System > Notifications. Every other app stays quiet.
    NOTIFY_SCENARIO=reminder sends reminders instead. The sound is set explicitly: a
    reminder's own sound was silent on a real Windows 11 laptop."""
    link = quoteattr(url)
    return (f'<toast activationType="protocol" launch={link} scenario="{SCENARIO}">'
            f'<visual><binding template="ToastGeneric">'
            f"<text>{escape(heading)}</text><text>{escape(body)}</text>"
            f"</binding></visual>"
            f'<actions><action content="Open" activationType="protocol" arguments={link}/>'
            f'<action content="Dismiss" activationType="system" arguments="dismiss"/></actions>'
            f'<audio src="ms-winsoundevent:Notification.Default"/>'
            f"</toast>")


# PowerShell ends a single-quoted string at any of these, not only at ' (a YouTube title's
# "Here’s" did); each is doubled to stand for itself.
PS_SINGLE_QUOTES = re.compile("['‘’‚‛]")


def _ps(value: str) -> str:
    """A PowerShell single-quoted string."""
    return "'" + PS_SINGLE_QUOTES.sub(lambda m: m.group(0) * 2, value) + "'"


def toast_script(xml: str, tag: str) -> str:
    """Windows PowerShell 5.1 (WinRT): register our app id (the name and icon on the
    notification), show the toast, then look for it in Windows' notification history; if
    it isn't there, show it again under Windows PowerShell's own id, and check that one.
    Prints the id it landed under; exits 2 when neither landed."""
    icon = str(ICON) if ICON.exists() else ""
    return "\n".join([
        "$ErrorActionPreference = 'Stop'",
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, "
        "ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        f"$tag = {_ps(tag[:64])}",
        "function Show-Toast([string]$id) {",
        "  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
        f"  $doc.LoadXml({_ps(xml)})",
        "  $toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
        "  $toast.Tag = $tag",
        "  $toast.Group = 'podcast-clipper'",
        "  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show($toast)",
        "  Start-Sleep -Milliseconds 700",
        "  try {",
        "    $shown = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($id)",
        "    foreach ($t in $shown) { if ($t.Tag -eq $tag) { return $true } }",
        "  } catch { }",
        "  return $false",
        "}",
        "$os = [Environment]::OSVersion.Version",
        f"$ours = {_ps(AUMID)}",
        "try {",
        "  $key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $ours",
        "  if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }",
        f"  Set-ItemProperty -Path $key -Name DisplayName -Value {_ps(APP_NAME)}",
        f"  if ({_ps(icon)}) {{ Set-ItemProperty -Path $key -Name IconUri -Value {_ps(icon)} }}",
        "  if (Show-Toast $ours) { Write-Output \"landed: $ours, Windows $os\"; exit 0 }",
        "} catch { }",
        f"$fallback = {_ps(FALLBACK_AUMID)}",
        "if (Show-Toast $fallback) { Write-Output \"landed: $fallback, Windows $os\"; exit 0 }",
        "Write-Output 'not in the notification history (Focus assist, or notifications off for the app)'",
        "exit 2",
    ])


def powershell_exe() -> str:
    root = os.environ.get("SystemRoot") or r"C:\Windows"
    path = pathlib.Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    return str(path) if path.exists() else "powershell.exe"


def windows_notify(heading: str, body: str, url: str, tag: str, run=subprocess.run) -> bool:
    """Show a Windows notification; False (and a line in the log) when it can't."""
    if sys.platform != "win32":
        _log(f"Notification (Windows only, not shown here): {heading}: {body}")
        return False
    script = toast_script(toast_xml(heading, body, url), tag)
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    try:
        result = run([powershell_exe(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                      "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
                     capture_output=True, text=True, timeout=30,
                     creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError) as exc:
        _log(f"Could not show the Windows notification: {exc}")
        return False
    said = (result.stdout or "").strip()
    if result.returncode != 0:
        _log(f"Windows notification not confirmed: {(said or result.stderr or '').strip()[-300:]}")
        return False
    _log(f"Windows notification: {heading} ({said or 'shown'})")
    return True


def notify_finished(job_dir: pathlib.Path, notify=windows_notify) -> bool:
    """After a run ends: a Windows notification when Settings asks for one and no open page
    will show it. Returns whether one was shown."""
    try:
        data = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
        data_dir = job_dir.parent.parent
        heading = finished_heading(data)
        if not heading or not wants_notifications(data_dir):
            return False
        if page_in_front(data_dir):
            _log("A Podcast Clipper page is in front: its banner and toast tell you")
            return False
        job_id = data.get("id") or job_dir.name
        return notify(heading, finished_body(data), f"{APP_URL}/videos/{job_id}", f"finished-{job_id}")
    except Exception as exc:  # noqa: BLE001 - a notification must never fail a run
        _log(f"Could not notify: {exc}")
        return False


def notify_test(notify=windows_notify) -> bool:
    """Settings > "Send a test": the Windows notification, whatever the pages and settings."""
    return notify("Notifications are on", "This is how Podcast Clipper tells you a video is done.",
                  f"{APP_URL}/settings", "test")
