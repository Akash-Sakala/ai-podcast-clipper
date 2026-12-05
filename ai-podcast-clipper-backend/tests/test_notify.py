"""Windows notifications from the runner (notify.py): when, what, and never twice."""

import base64
import json
import subprocess
import sys
import time

import pytest

import notify


def make_job(tmp_path, notify_on=True, clients=None, **job):
    data_dir = tmp_path / "data"
    job_dir = data_dir / "jobs" / "20261129-120000-abc123"
    job_dir.mkdir(parents=True)
    (job_dir / "job.json").write_text(json.dumps({"id": job_dir.name, "title": "Episode 12", **job}))
    (data_dir / "settings.json").write_text(json.dumps({"notifyWhenDone": notify_on}))
    if clients is not None:
        (data_dir / "clients.json").write_text(json.dumps({"clients": clients}))
    return job_dir


def recorder():
    calls = []

    def fake(heading, body, url, tag):
        calls.append((heading, body, url, tag))
        return True
    return calls, fake


def now_ms():
    return time.time() * 1000


def test_headings_match_the_app():
    assert notify.finished_heading({"status": "done", "clips": ["a", "b"]}) == "2 clips ready"
    assert notify.finished_heading({"status": "done", "clips": ["a"]}) == "1 clip ready"
    assert notify.finished_heading({"status": "done", "clips": []}) == "No clips came out of a video"
    assert notify.finished_heading({"status": "failed"}) == "A video failed"
    rerank = {"status": "done", "clips": ["a"] * 5, "comparison": {"new": {"clips": ["x", "y", "z"]}}}
    assert notify.finished_heading(rerank) == "3 new clips ready"
    assert notify.finished_heading({"status": "failed", "cancelledAt": "2026-11-29T10:00:00Z"}) is None
    assert notify.finished_heading({"status": "processing"}) is None


def test_a_rerank_that_made_no_new_set_says_so():
    # It keeps the 5 previous clips (status "done"), so their count must not be announced.
    kept = {"status": "done", "clips": ["a"] * 5}
    nothing = {**kept, "runs": [{"mode": "full", "status": "done"}, {"mode": "rerank", "status": "no-clips"}]}
    assert notify.finished_heading(nothing) == "No new clips came out of a re-rank"
    failed = {**kept, "runs": [{"mode": "rerank", "status": "failed"}]}
    assert notify.finished_heading(failed) == "A re-rank failed"
    assert notify.finished_heading({**failed, "status": "failed", "clips": []}) == "A re-rank failed"
    swapped = {"status": "done", "clips": ["a", "b"], "runs": [{"mode": "rerank", "status": "done"}]}
    assert notify.finished_heading(swapped) == "2 clips ready"        # a re-rank of a video without clips
    first = {"status": "done", "clips": [], "runs": [{"mode": "full", "status": "no-clips"}]}
    assert notify.finished_heading(first) == "No clips came out of a video"


def test_bodies_say_what_happened():
    done = {"title": "Ep", "status": "done", "clips": ["a"], "timings": {"total": 252.4}}
    assert notify.finished_body(done) == "Ep. Took 4 min 12 s."
    assert notify.finished_body({"title": "Ep", "status": "failed", "failedStage": "rendering"}) == \
        "Ep. Rendering the clips failed."
    stale = {"title": "Ep", "status": "failed", "mode": "rerank", "error": "The runner stopped unexpectedly - x"}
    assert notify.finished_heading(stale) == "A re-rank failed"
    assert notify.finished_body(stale) == "Ep. The run stopped unexpectedly."
    refused = {"title": "Ep", "status": "failed", "failedStage": "downloading",
               "error": "DownloadError: ERROR: [youtube] x: Sign in to confirm you’re not a bot."}
    assert notify.finished_body(refused) == "Ep. YouTube asked to confirm this computer isn't a bot. " \
        "Try again in a few minutes."
    both = {"title": "Ep", "status": "failed", "failedStage": "rendering", "error": "both clips failed"}
    assert notify.finished_body(both) == "Ep. Rendering the clips failed."    # "bot" inside a word is not it
    kept = {"title": "Ep", "status": "done", "clips": ["a"] * 5, "runs": [{"mode": "rerank", "status": "no-clips"}],
            "timings": {"total": 99}}
    assert notify.finished_body(kept) == "Ep. Your previous clips are kept."
    assert notify.step_time(45) == "45 s" and notify.step_time(120) == "2 min" and notify.step_time(700) == "12 min"


def test_no_page_open_means_a_windows_notification(tmp_path):
    job_dir = make_job(tmp_path, status="done", clips=["clip_0.mp4"], meta={"title": "The real title"},
                       timings={"total": 300})
    calls, fake = recorder()
    assert notify.notify_finished(job_dir, notify=fake) is True
    heading, body, url, tag = calls[0]
    assert (heading, body) == ("1 clip ready", "The real title. Took 5 min.")
    assert url.endswith(f"/videos/{job_dir.name}") and tag == f"finished-{job_dir.name}"


def test_only_a_page_in_front_keeps_windows_quiet(tmp_path):
    job_dir = make_job(tmp_path, status="done", clips=["c"],
                       clients={"p1": {"seen": now_ms(), "notify": True, "focus": True}})
    calls, fake = recorder()
    assert notify.notify_finished(job_dir, notify=fake) is False and calls == []


def test_a_minimised_or_background_page_still_gets_the_windows_notification(tmp_path):
    # The desktop shortcut's window minimised (allowed to notify, not in front): the case
    # that stayed silent when a background page was trusted to notify itself.
    clients = {"minimised": {"seen": now_ms(), "notify": True, "focus": False},
               "stale-front": {"seen": now_ms() - (notify.FOCUS_FRESH_SECONDS + 5) * 1000, "focus": True}}
    job_dir = make_job(tmp_path, status="done", clips=["c"] * 5, mode="rerank",
                       comparison={"new": {"clips": ["x", "y", "z"]}}, clients=clients)
    calls, fake = recorder()
    assert notify.notify_finished(job_dir, notify=fake) is True
    assert calls[0][0] == "3 new clips ready"


def test_the_rerank_note_says_the_previous_clips_stay(tmp_path):
    job_dir = make_job(tmp_path, status="done", clips=["c"] * 5, runs=[{"mode": "rerank", "status": "no-clips"}])
    calls, fake = recorder()
    assert notify.notify_finished(job_dir, notify=fake) is True
    assert calls[0][:2] == ("No new clips came out of a re-rank", "Episode 12. Your previous clips are kept.")


def test_setting_off_or_cancelled_means_nothing(tmp_path):
    calls, fake = recorder()
    assert notify.notify_finished(make_job(tmp_path / "a", notify_on=False, status="done", clips=["c"]),
                                  notify=fake) is False
    assert notify.notify_finished(make_job(tmp_path / "b", status="failed", cancelledAt="x"), notify=fake) is False
    assert calls == []


def test_never_raises(tmp_path):
    assert notify.notify_finished(tmp_path / "missing") is False
    job_dir = make_job(tmp_path, status="done", clips=["c"])

    def boom(*args):
        raise RuntimeError("no WinRT")
    assert notify.notify_finished(job_dir, notify=boom) is False


def test_toast_xml_and_script_escape_titles():
    xml = notify.toast_xml("2 clips ready", "Tom & Jerry's <best> \"bits\"", "http://127.0.0.1:3000/videos/a?b=1&c=2")
    assert "Tom &amp; Jerry's &lt;best&gt;" in xml and 'launch="http://127.0.0.1:3000/videos/a?b=1&amp;c=2"' in xml
    script = notify.toast_script(xml, "finished-x")
    assert "Jerry''s" in script and "CreateToastNotifier($id).Show($toast)" in script
    # Checked in the notification history, with PowerShell's own id as the fallback.
    assert "History.GetHistory($id)" in script and notify.FALLBACK_AUMID in script


CURLY_TITLE = "LinkedIn CEO: The Job Market Is Frozen. Here’s How People ‘Still’ Get ‚Hired‛"


def test_curly_quotes_in_a_title_are_escaped_for_powershell():
    # PowerShell ends a single-quoted string at ’ ‘ ‚ ‛ too, not only at ': each is doubled.
    assert notify._ps("it's Here’s ‘a’ ‚b‛") == \
        "'it''s Here’’s ‘‘a’’ ‚‚b‛‛'"
    script = notify.toast_script(notify.toast_xml("Clip 4 is ready again", f"{CURLY_TITLE}. Took 1 min.",
                                                  "http://127.0.0.1:3000/videos/a"), "finished-x")
    assert "Here’’s" in script and "‘‘Still’’" in script


@pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell is only on Windows")
def test_windows_powershell_parses_the_toast_script_of_a_curly_title(tmp_path):
    # Parse only (nothing is shown): the 2026-12-01 notification failed with a ParserError here.
    script = notify.toast_script(notify.toast_xml("Clip 4 is ready again", f"{CURLY_TITLE}. Took 1 min.",
                                                  "http://127.0.0.1:3000/videos/a"), "finished-x")
    path = tmp_path / "toast.ps1"
    path.write_text(script, encoding="utf-8-sig")
    check = ("$e = $null; $t = $null; "
             f"[void][System.Management.Automation.Language.Parser]::ParseFile('{path}', [ref]$t, [ref]$e); "
             "$e.Count")
    result = subprocess.run([notify.powershell_exe(), "-NoProfile", "-NonInteractive", "-Command", check],
                            capture_output=True, text=True, timeout=60)
    assert result.stdout.strip() == "0", result.stdout + result.stderr


def test_it_is_a_reminder_with_buttons_so_do_not_disturb_lets_it_through():
    # A full-screen app turns Do not disturb on; a reminder (which needs a button) still shows.
    xml = notify.toast_xml("5 clips ready", "Ep", "http://127.0.0.1:3000/videos/a")
    assert f'scenario="{notify.SCENARIO}"' in xml and notify.SCENARIO == "urgent"
    assert '<action content="Open" activationType="protocol" arguments="http://127.0.0.1:3000/videos/a"/>' in xml
    assert 'activationType="system" arguments="dismiss"' in xml
    assert '<audio src="ms-winsoundevent:Notification.Default"/>' in xml      # a reminder's own sound is often silent


def test_windows_notify_runs_hidden_powershell(monkeypatch):
    monkeypatch.setattr(notify.sys, "platform", "win32")
    seen = {}

    def run(cmd, **kwargs):
        seen["cmd"], seen["kwargs"] = cmd, kwargs
        return subprocess.CompletedProcess(cmd, 0, "landed: PodcastClipper.App", "")
    assert notify.windows_notify("1 clip ready", "Ep", "http://x/videos/1", "t", run=run) is True
    cmd = seen["cmd"]
    assert "-WindowStyle" in cmd and cmd[cmd.index("-WindowStyle") + 1] == "Hidden"
    script = base64.b64decode(cmd[cmd.index("-EncodedCommand") + 1]).decode("utf-16-le")
    assert "1 clip ready" in script and seen["kwargs"]["timeout"] == 30

    def not_landed(cmd, **kwargs):
        return subprocess.CompletedProcess(cmd, 2, "not in the notification history", "")
    assert notify.windows_notify("h", "b", "u", "t", run=not_landed) is False


def test_not_windows_only_logs(monkeypatch, capsys):
    monkeypatch.setattr(notify.sys, "platform", "linux")
    assert notify.windows_notify("1 clip ready", "Ep", "u", "t") is False
    assert "Windows only" in capsys.readouterr().out
