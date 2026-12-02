"use client";

import { useEffect, useState } from "react";
import { displayTitle, plural } from "~/lib/format";
import { editHeading } from "~/lib/job-types";
import {
  onRunFinished,
  useRunSignal,
  type FinishedRun,
} from "~/lib/run-signal";

const APP = "Podcast Clipper";
/** How long the tab says "Clips ready" (or "Failed") after a run ends. */
const FINISHED_FOR_MS = 30_000;

/** The tab title's first words while a run is going, or just after it ended. */
function titleText(
  active: { stage: string }[],
  finished: FinishedRun | null,
  now: number,
) {
  if (active.length === 1) return active[0]!.stage;
  if (active.length > 1) return `${plural(active.length, "video")} processing`;
  if (finished && now - finished.at < FINISHED_FOR_MS)
    return finished.edit
      ? finished.edit.ok === 0
        ? finished.edit.clips.length > 1
          ? "Clips unchanged"
          : "Clip unchanged"
        : finished.edit.ok > 1
          ? "Clips ready"
          : "Clip ready"
      : finished.status === "failed"
        ? "Failed"
        : finished.clipCount > 0
          ? "Clips ready"
          : "No clips";
  return null;
}

/** The notification's heading, in the same words as the toasts. */
function finishedHeading(run: FinishedRun) {
  if (run.edit) return editHeading(run.edit);
  if (run.rerankOutcome === "failed") return "A re-rank failed";
  if (run.rerankOutcome === "no-clips")
    return "No new clips came out of a re-rank";
  if (run.status === "failed") return "A video failed";
  if (run.clipCount === 0) return "No clips came out of a video";
  const what = run.fresh ? "new clip" : "clip";
  return run.clipCount === 1
    ? `1 ${what} ready`
    : `${run.clipCount} ${what}s ready`;
}

/**
 * Side effects of the run signal, mounted once for the whole app:
 * - the tab title shows the stage ("Rendering, 2 of 5 ready, Podcast Clipper") while a
 *   run is going and "Clips ready" for 30 s after it ends, then the page's own title;
 * - with Settings > "Notify me when a video is done" on, when the app does not run on
 *   Windows: a browser notification when a run ends while this tab is in the background
 *   (on Windows the runner shows a Windows notification instead, notify.py);
 * - it tells the server whether this page is open and in front (usePresence): the
 *   runner stays quiet only while you are looking at the app.
 */
export function RunSignalEffects() {
  const { active, finished } = useRunSignal();
  usePresence();
  const [now, setNow] = useState(() => Date.now());

  // Ends the "Clips ready" title once its 30 s are up.
  useEffect(() => {
    if (!finished) return;
    const left = Math.max(0, finished.at + FINISHED_FOR_MS - Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), left + 50);
    return () => window.clearTimeout(timer);
  }, [finished]);

  const text = titleText(active, finished, now);

  // The page's own title (Next.js sets it on every navigation) is kept as the base: a
  // title change that isn't ours becomes the new base and ours goes back on top.
  useEffect(() => {
    if (!text) return;
    let base = document.title;
    const ours = () => `${text}, ${APP}`;
    const apply = () => {
      if (document.title !== ours()) document.title = ours();
    };
    apply();
    const titleElement = document.querySelector("title");
    const observer = new MutationObserver(() => {
      if (document.title === ours()) return;
      base = document.title;
      apply();
    });
    if (titleElement)
      observer.observe(titleElement, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    return () => {
      observer.disconnect();
      if (document.title === ours()) document.title = base;
    };
  }, [text]);

  useEffect(
    () =>
      onRunFinished((run) => {
        if (document.visibilityState === "visible" && document.hasFocus())
          return;
        void notify(run);
      }),
    [],
  );

  return null;
}

/** This browser lets the app show notifications. */
export function canNotify() {
  return "Notification" in window && Notification.permission === "granted";
}

function newPageId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `page-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  }
}

/**
 * Tells the server this page is open (POST /api/clients, lib/clients.ts): whether it can
 * show a notification and whether it is in front, every 20 s and whenever that changes,
 * and that it is gone when it closes. The runner reads it when a run ends: a page that
 * will tell the owner itself means no Windows notification.
 */
function usePresence() {
  useEffect(() => {
    let id = newPageId();
    // After its goodbye a page says nothing more (the server ignores that id from then on).
    let gone = false;
    const send = (closed = false) => {
      if (gone) return;
      if (closed) gone = true;
      const body = JSON.stringify({
        id,
        notify: canNotify(),
        focus: document.visibilityState === "visible" && document.hasFocus(),
        ...(closed ? { closed: true } : {}),
      });
      // A closing page can't wait for fetch: a beacon is delivered after it goes.
      if (closed && "sendBeacon" in navigator) {
        navigator.sendBeacon(
          "/api/clients",
          new Blob([body], { type: "text/plain" }),
        );
        return;
      }
      void fetch("/api/clients", {
        method: "POST",
        body,
        keepalive: true,
      }).catch(() => undefined);
    };
    send();
    const timer = window.setInterval(() => send(), 20_000);
    const changed = () => send();
    const hidden = () => send(true);
    const shown = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // Back from the back/forward cache: the same page, open again, under a new id.
      id = newPageId();
      gone = false;
      send();
    };
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("focus", changed);
    window.addEventListener("blur", changed);
    window.addEventListener("pagehide", hidden);
    window.addEventListener("pageshow", shown);
    // Settings asks for permission: the answer changes what this page can do.
    window.addEventListener(PERMISSION_EVENT, changed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("focus", changed);
      window.removeEventListener("blur", changed);
      window.removeEventListener("pagehide", hidden);
      window.removeEventListener("pageshow", shown);
      window.removeEventListener(PERMISSION_EVENT, changed);
      send(true);
    };
  }, []);
}

/** Fired by the Settings page after the browser answered a permission request. */
export const PERMISSION_EVENT = "clipper:notification-permission";

/** A browser notification (for a finished run, or Settings' test). False when it can't. */
export function showNotification(
  heading: string,
  body: string,
  options: { tag: string; href: string },
) {
  if (!canNotify()) return false;
  try {
    const notification = new Notification(heading, {
      body,
      // One notification per run, even with several app tabs open.
      tag: options.tag,
      icon: "/icon-192.png",
    });
    notification.onclick = () => {
      window.focus();
      window.location.href = options.href;
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

async function notify(run: FinishedRun) {
  if (!canNotify()) return;
  try {
    const response = await fetch("/api/settings", { cache: "no-store" });
    const settings = (await response.json()) as {
      notifyWhenDone?: boolean;
      desktopNotifications?: boolean;
    };
    // On Windows the runner notifies (notify.py): it reaches a minimised or closed app,
    // which a background page, slowed or frozen by the browser, can't be trusted to.
    if (!settings.notifyWhenDone || settings.desktopNotifications) return;
  } catch {
    return;
  }
  const kept = run.rerankOutcome ? ". Your previous clips are kept." : "";
  showNotification(finishedHeading(run), `${displayTitle(run)}${kept}`, {
    tag: `finished-${run.id}`,
    href: `/videos/${run.id}`,
  });
}
