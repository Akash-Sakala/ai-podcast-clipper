"use client";

import { Bell, Check, Loader2, Minus, Plus, Send, Trash2 } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { duration, ease } from "~/lib/motion";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  MAX_CLIPS_RANGE,
  REPLAY_STEPS,
  replayChange,
  replayStep,
} from "~/lib/settings-types";
import { cn } from "~/lib/utils";
import type { KeptVideos } from "~/lib/video-store";
import type { YtdlpStatus } from "~/lib/ytdlp-status";
import { RelativeTime } from "./relative-time";
import { PERMISSION_EVENT, showNotification } from "./run-signal-effects";
import { Segmented } from "./ui/segmented";

type Key = keyof AppSettings;

/** Viewer replays saves two keys; a screen reader hears it once. */
function unique(items: string[]) {
  return [...new Set(items)];
}

function replayLabel(settings: AppSettings) {
  const step = replayStep(settings);
  return REPLAY_STEPS.find(([key]) => key === step)?.[1] ?? "";
}

/** What the last save did, shown next to the rows it touched. */
type SaveStatus = {
  keys: Key[];
  state: "saved" | "error";
  change: Partial<AppSettings>;
  at: number;
};

/** How long "Saved" stays next to a row. */
const SAVED_FOR_MS = 1600;

const NAMES: Record<Key, string> = {
  currency: "Currency",
  notifyWhenDone: "Notifications",
  maxClips: "Clips per video",
  mostReplayed: "Viewer replays",
  replayWeight: "Viewer replays",
  sponsorBlock: "Skip sponsor reads",
  endCard: "Episode credit",
  clipEditor: "Clip editor",
};

/** "Clips per video, 6" or "Viewer replays, Strong": what a screen reader hears after a save. */
function spoken(key: Key, settings: AppSettings) {
  const value = settings[key];
  if (key === "mostReplayed" || key === "replayWeight")
    return `${NAMES[key]}, ${replayLabel(settings)}`;
  if (typeof value === "boolean")
    return `${NAMES[key]}, ${value ? "on" : "off"}`;
  if (key === "currency")
    return `${NAMES[key]}, ${settings.currency === "inr" ? "rupees" : "dollars"}`;
  return `${NAMES[key]}, ${String(value)}`;
}

export function SettingsPage({
  initialSettings,
  initialKept,
  ytdlp,
  desktopNotifications = false,
}: {
  initialSettings: AppSettings;
  initialKept: KeptVideos;
  /** The runner's last yt-dlp check (lib/ytdlp-status.ts). */
  ytdlp?: YtdlpStatus;
  /** "Video done" notifications come from Windows (runner.ts), not the browser. */
  desktopNotifications?: boolean;
}) {
  const [settings, setSettings] = useState(initialSettings);
  /** What the server last confirmed: a failed save puts its rows back to this. */
  const saved = useRef(initialSettings);
  const [status, setStatus] = useState<SaveStatus | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<Partial<AppSettings>>({});

  const save = useCallback(async () => {
    const change = pending.current;
    pending.current = {};
    const keys = Object.keys(change) as Key[];
    const at = Date.now();
    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      if (!response.ok) throw new Error(String(response.status));
      const confirmed = (await response.json()) as AppSettings;
      saved.current = confirmed;
      // Newer changes made while this request was in flight stay as they are.
      if (Object.keys(pending.current).length === 0) setSettings(confirmed);
      setStatus({ keys, state: "saved", change, at });
      setAnnouncement(
        `Saved: ${unique(keys.map((key) => spoken(key, confirmed))).join("; ")}.`,
      );
      window.setTimeout(
        () => setStatus((s) => (s?.at === at ? null : s)),
        SAVED_FOR_MS,
      );
    } catch {
      // The rows go back to what is really saved, and say so next to them.
      const back: Partial<AppSettings> = {};
      for (const key of keys)
        Object.assign(back, { [key]: saved.current[key] });
      setSettings((s) => ({ ...s, ...back }));
      setStatus({ keys, state: "error", change, at });
      setAnnouncement(
        `Couldn't save ${unique(keys.map((key) => NAMES[key])).join(", ")}. Is the app still running?`,
      );
    }
  }, []);

  // Saves shortly after the last change (the slider fires many changes).
  const update = useCallback(
    (change: Partial<AppSettings>) => {
      setSettings((s) => ({ ...s, ...change }));
      pending.current = { ...pending.current, ...change };
      setStatus(null);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void save(), 400);
    },
    [save],
  );

  /** The mark for the row of `keys`: "Saved" for a moment, or the error with Retry. */
  const statusFor = (...keys: Key[]) =>
    status?.keys.some((key) => keys.includes(key)) ? (
      <SaveMark
        key={`${status.at}-${status.state}`}
        state={status.state}
        onRetry={() => update(status.change)}
      />
    ) : null;

  // Leaving the page (a link, the back button, closing the tab) must not lose a change
  // made in the last 400 ms: send what is pending with keepalive, which outlives the page.
  useEffect(() => {
    const flush = () => {
      if (timer.current) clearTimeout(timer.current);
      const change = pending.current;
      if (Object.keys(change).length === 0) return;
      pending.current = {};
      void fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
        keepalive: true,
      }).catch(() => undefined);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // On Windows the runner shows a Windows notification when a video is done (notify.py),
  // so it reaches a minimised or closed app. Elsewhere the app's pages show a browser
  // notification, which needs this browser's permission: asked only when the switch is
  // turned on or Allow is pressed.
  const permission = useNotificationPermission();
  const setNotify = async (on: boolean) => {
    if (on && !desktopNotifications && permission.state === "default")
      await permission.request();
    update({ notifyWhenDone: on });
  };

  const step = replayStep(settings);
  const weight = Math.round(settings.replayWeight * 100);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-8 sm:px-6 sm:py-12">
      <div className="space-y-1.5">
        <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">
          Settings
        </h1>
        <p className="text-muted-foreground text-sm">
          Saved as you change them; clip settings apply to your next video or
          re-rank.
        </p>
      </div>

      <Group title="Clips">
        <Row
          title="Clips per video"
          description="How many clips a new video or re-rank makes."
          status={statusFor("maxClips")}
        >
          <Stepper
            label="Clips per video"
            value={settings.maxClips}
            min={MAX_CLIPS_RANGE[0]}
            max={MAX_CLIPS_RANGE[1]}
            onChange={(maxClips) => update({ maxClips })}
          />
        </Row>
        <Row
          title="Viewer replays"
          description={
            step === "off"
              ? "Clips are chosen by Gemini alone. Turn on to let the parts YouTube viewers rewatch most count too."
              : `The parts YouTube viewers rewatch most count for ${weight}% of a clip's score, Gemini for ${100 - weight}%.`
          }
          stackOnPhone
          status={statusFor("mostReplayed", "replayWeight")}
        >
          <Segmented
            label="Viewer replays"
            value={step}
            options={REPLAY_STEPS.map(([key, text]) => [key, text] as const)}
            onChange={(next) => update(replayChange(next))}
          />
        </Row>
        <Row
          title="Skip sponsor reads"
          description="Sponsor reads, intros, outros and previews stay out of clips (from SponsorBlock)."
          status={statusFor("sponsorBlock")}
        >
          <Toggle
            label="Skip sponsor reads"
            checked={settings.sponsorBlock}
            onChange={(on) => update({ sponsorBlock: on })}
          />
        </Row>
        <Row
          title="Credit the episode at the end"
          description="The last 4.5 seconds of a YouTube video's clips credit the episode: thumbnail, channel, title and where the clip starts."
          status={statusFor("endCard")}
        >
          <Toggle
            label="Credit the episode at the end"
            checked={settings.endCard}
            onChange={(on) => update({ endCard: on })}
          />
        </Row>
      </Group>

      <Group title="App">
        <Row
          title="Currency"
          description="For costs on the Stats page and in a video's details."
          stackOnPhone
          status={statusFor("currency")}
        >
          <Segmented
            label="Currency"
            value={settings.currency}
            options={[
              ["usd", "Dollars ($)"],
              ["inr", "Rupees (₹)"],
            ]}
            onChange={(currency) => update({ currency })}
          />
        </Row>
        <Row
          title="Clip editor"
          description="An Edit tab in the clip viewer: move a clip's start and end, fix caption words, then render it again. Off, the viewer shows the clip and its details alone."
          status={statusFor("clipEditor")}
        >
          <Toggle
            label="Clip editor"
            checked={settings.clipEditor}
            onChange={(on) => update({ clipEditor: on })}
          />
        </Row>
        <NotifyRow
          on={settings.notifyWhenDone}
          onChange={(on) => void setNotify(on)}
          desktop={desktopNotifications}
          permission={permission}
          status={statusFor("notifyWhenDone")}
        />
        {ytdlp && <YtdlpRow status={ytdlp} />}
      </Group>

      <Group title="Storage">
        <KeptVideosRow initial={initialKept} />
      </Group>

      <div className="text-muted-foreground flex items-center justify-end px-1 text-sm">
        {/* One place where screen readers hear every save (the marks are visual). */}
        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>
        <button
          type="button"
          onClick={() =>
            update({
              ...DEFAULT_SETTINGS,
              currency: settings.currency,
              notifyWhenDone: settings.notifyWhenDone,
              clipEditor: settings.clipEditor,
            })
          }
          className="hover:text-foreground underline underline-offset-4 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          Reset clip settings
        </button>
      </div>
    </div>
  );
}

type PermissionState = NotificationPermission | "unsupported";

/** This browser's notification permission, read again whenever the page comes back. */
function useNotificationPermission() {
  const [state, setState] = useState<PermissionState>("default");
  useEffect(() => {
    const read = () =>
      setState(
        "Notification" in window ? Notification.permission : "unsupported",
      );
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, []);
  const request = async () => {
    if (!("Notification" in window)) return;
    const answer = await Notification.requestPermission();
    setState(answer);
    // The page's presence report (run-signal-effects.tsx) says what it can do now.
    window.dispatchEvent(new Event(PERMISSION_EVENT));
  };
  return { state, request };
}

const SMALL_BUTTON =
  "text-foreground/80 hover:text-foreground hover:bg-muted press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium whitespace-nowrap disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-11";

/**
 * "Notify me when a video is done": the switch, and while it is on, Send a test (and
 * Allow, when this browser hasn't been asked yet). On Windows the runner shows a
 * Windows notification (notify.py); elsewhere the app's pages show a browser one.
 */
function NotifyRow({
  on,
  onChange,
  desktop,
  permission,
  status,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  desktop: boolean;
  permission: ReturnType<typeof useNotificationPermission>;
  status: React.ReactNode;
}) {
  const [testing, setTesting] = useState(false);

  const testWindows = async () => {
    const response = await fetch("/api/settings/notify-test", {
      method: "POST",
    });
    const { windows } = response.ok
      ? ((await response.json()) as { windows?: boolean })
      : { windows: false };
    if (windows)
      toast.success("Windows showed the test notification", {
        description:
          "To get through Do not disturb and full-screen videos, allow important notifications for Podcast Clipper in Windows Settings > System > Notifications.",
      });
    else
      toast.error("Windows didn't show it", {
        description:
          "Check that notifications are on for Podcast Clipper in Windows Settings > System > Notifications. Details are in stats\\notify.log in the data folder.",
      });
  };

  const testBrowser = () => {
    const shown = showNotification(
      "Notifications are on",
      "This is how Podcast Clipper tells you a video is done.",
      { tag: "test", href: "/settings" },
    );
    if (shown) toast.success("Test sent");
    else
      toast.error("Couldn't send a test", {
        description: "This browser isn't allowed to show notifications.",
      });
  };

  const test = async () => {
    setTesting(true);
    try {
      if (desktop) await testWindows();
      else testBrowser();
    } catch {
      toast.error("Couldn't send a test", {
        description: "Is the app still running?",
      });
    } finally {
      setTesting(false);
    }
  };

  const browserState =
    permission.state === "denied"
      ? ` Blocked for this site: allow notifications for ${window.location.host} in the browser's site settings.`
      : permission.state === "unsupported"
        ? " This browser can't show notifications."
        : permission.state === "default"
          ? " Not allowed in this browser yet."
          : "";
  const description = desktop
    ? "Windows tells you with a sound when a video or re-rank finishes or fails, even with the app closed."
    : `A notification from this browser when a video or re-rank finishes or fails while the app is in a background tab.${on ? browserState : ""}`;

  return (
    <Row
      title="Notify me when a video is done"
      description={description}
      stackOnPhone
      status={status}
    >
      {on && !desktop && permission.state === "default" && (
        <button
          type="button"
          onClick={() => void permission.request()}
          className={SMALL_BUTTON}
        >
          <Bell className="size-4" aria-hidden />
          Allow
        </button>
      )}
      {on && (
        <button
          type="button"
          onClick={() => void test()}
          disabled={testing || (!desktop && permission.state !== "granted")}
          className={SMALL_BUTTON}
        >
          {testing ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Send className="size-4" aria-hidden />
          )}
          Test
        </button>
      )}
      <Toggle
        label="Notify me when a video is done"
        checked={on}
        onChange={onChange}
      />
    </Row>
  );
}

function Group({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-muted-foreground px-1 text-sm font-medium">
        {title}
      </h2>
      <div className="bg-card divide-y rounded-xl border px-4 sm:px-5">
        {children}
      </div>
    </section>
  );
}

function Row({
  title,
  description,
  children,
  stackOnPhone,
  status,
}: {
  title: string;
  description: React.ReactNode;
  children?: React.ReactNode;
  stackOnPhone?: boolean;
  /** The save mark ("Saved" or an error), shown beside the control. */
  status?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex justify-between gap-4 py-4",
        stackOnPhone ? "flex-col sm:flex-row sm:items-center" : "items-center",
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="text-sm font-medium">{title}</div>
        <p className="text-muted-foreground text-sm leading-relaxed">
          {description}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <AnimatePresence>{status}</AnimatePresence>
        {children}
      </div>
    </div>
  );
}

/**
 * Beside a control after a save: "Saved" with a check for a moment, then gone; or,
 * when the save failed, what happened and Retry (the control is back to the saved
 * value). Visual only: the page's live region says the same to screen readers.
 */
function SaveMark({
  state,
  onRetry,
}: {
  state: "saved" | "error";
  onRetry: () => void;
}) {
  return (
    <m.span
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{
        opacity: 1,
        scale: 1,
        transition: { duration: duration.enter, ease: ease.enter },
      }}
      exit={{
        opacity: 0,
        transition: { duration: duration.emphasis, ease: ease.exit },
      }}
      className={cn(
        "inline-flex items-center gap-1 text-xs whitespace-nowrap",
        state === "saved" ? "text-muted-foreground" : "text-destructive",
      )}
    >
      {state === "saved" ? (
        <>
          <Check className="text-foreground size-3.5" aria-hidden />
          <span aria-hidden>Saved</span>
        </>
      ) : (
        <>
          <span aria-hidden>Couldn&apos;t save.</span>
          <button
            type="button"
            onClick={onRetry}
            className="text-foreground press rounded underline underline-offset-4 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
          >
            Retry
          </button>
        </>
      )}
    </m.span>
  );
}

/** The number rolls the way it changed: up for more, down for fewer. */
const roll = {
  enter: (direction: number) => ({ y: direction * 10, opacity: 0 }),
  center: {
    y: 0,
    opacity: 1,
    transition: { duration: duration.enter, ease: ease.enter },
  },
  exit: (direction: number) => ({
    y: direction * -10,
    opacity: 0,
    transition: { duration: duration.exit, ease: ease.exit },
  }),
};

/**
 * A number between `min` and `max` with minus and plus buttons. The number itself is a
 * spinbutton: arrow keys step it, Home and End jump to the ends.
 */
function Stepper({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [direction, setDirection] = useState(1);
  const set = (next: number) => {
    if (next < min || next > max || next === value) return;
    setDirection(next > value ? 1 : -1);
    onChange(next);
  };
  const step: Record<string, number> = {
    ArrowUp: value + 1,
    ArrowRight: value + 1,
    ArrowDown: value - 1,
    ArrowLeft: value - 1,
    Home: min,
    End: max,
  };
  const button =
    "text-muted-foreground hover:text-foreground press inline-flex size-8 items-center justify-center disabled:opacity-40 pointer-coarse:size-11";
  return (
    <div className="inline-flex items-center rounded-lg border">
      <button
        type="button"
        aria-label="Fewer clips"
        disabled={value <= min}
        onClick={() => set(value - 1)}
        className={button}
      >
        <Minus className="size-4" aria-hidden />
      </button>
      <div
        role="spinbutton"
        tabIndex={0}
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        onKeyDown={(event) => {
          const next = step[event.key];
          if (next === undefined) return;
          event.preventDefault();
          set(next);
        }}
        className="tabular relative grid h-8 w-8 place-items-center overflow-hidden rounded text-sm font-semibold pointer-coarse:h-11"
      >
        <AnimatePresence initial={false} mode="popLayout" custom={direction}>
          <m.span
            key={value}
            custom={direction}
            variants={roll}
            initial="enter"
            animate="center"
            exit="exit"
          >
            {value}
          </m.span>
        </AnimatePresence>
      </div>
      <button
        type="button"
        aria-label="More clips"
        disabled={value >= max}
        onClick={() => set(value + 1)}
        className={button}
      >
        <Plus className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors pointer-coarse:before:absolute pointer-coarse:before:-inset-2.5 pointer-coarse:before:content-['']",
        // On: the amber is only 2:1 against a white card, so a darker amber edge (the
        // ring colour, 3.8:1) outlines it; in dark mode the two are the same amber.
        checked ? "bg-tally ring-ring ring-1 ring-inset" : "bg-switch-off",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "inline-block size-[18px] rounded-full bg-white shadow transition-transform",
          checked ? "translate-x-[19px]" : "translate-x-[3px]",
        )}
      />
    </button>
  );
}

function formatSize(bytes: number) {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function keptText(kept: KeptVideos) {
  const days = kept.keepDays === 1 ? "1 day" : `${kept.keepDays} days`;
  const rule = `A video is kept for ${days} after its last use, so a re-rank needs no new download.`;
  if (!kept.known) return "No videos kept yet.";
  if (kept.keepDays <= 0) return "Videos are not kept after a run.";
  if (kept.count === 0) return `No videos kept right now. ${rule}`;
  const count = kept.count === 1 ? "1 video" : `${kept.count} videos`;
  const cap = kept.maxGb > 0 ? ` of ${kept.maxGb} GB` : "";
  return `${count}, ${formatSize(kept.bytes)}${cap}. ${rule}`;
}

/**
 * yt-dlp, which downloads YouTube videos. It updates itself (the runner, ytdlp_update.py),
 * so the row shows only when something needs attention: YouTube changed its player and
 * this version can't fully read it yet, or the last update check couldn't finish.
 */
function YtdlpRow({ status }: { status: YtdlpStatus }) {
  if (!status.known || !status.checkedAt) return null;
  if (status.ok && !status.troubleSince) return null;
  const version = `Version ${status.version ?? "unknown"}, checked `;
  return (
    <Row
      title="YouTube downloader"
      description={
        <>
          {version}
          <RelativeTime iso={status.checkedAt} />.{" "}
          {status.troubleSince
            ? "YouTube changed its player and this version can't fully read it yet; the next YouTube video checks for a fix."
            : "The last update check couldn't finish; the next YouTube video tries again."}
        </>
      }
    />
  );
}

function KeptVideosRow({ initial }: { initial: KeptVideos }) {
  const [kept, setKept] = useState(initial);
  const [busy, setBusy] = useState(false);
  // Removing can't be undone, so the button asks once more, saying what goes.
  const [confirming, setConfirming] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) keep.current?.focus();
  }, [confirming]);
  const cancel = () => {
    setConfirming(false);
    window.setTimeout(() => start.current?.focus());
  };

  const refresh = async () => {
    const response = await fetch("/api/videos-kept", { cache: "no-store" });
    if (response.ok) setKept((await response.json()) as KeptVideos);
  };

  const remove = async () => {
    setConfirming(false);
    setBusy(true);
    try {
      const response = await fetch("/api/videos-kept", { method: "DELETE" });
      if (!response.ok) throw new Error(String(response.status));
      const { removed, bytes } = (await response.json()) as {
        removed: number;
        bytes: number;
      };
      toast.success(
        removed === 0
          ? "No videos removed"
          : `Removed ${removed === 1 ? "1 video" : `${removed} videos`}, ${formatSize(bytes)}`,
        removed === 0
          ? { description: "A video that is in use is kept." }
          : undefined,
      );
    } catch {
      toast.error("Couldn't remove the kept videos", {
        description: "Is the app still running?",
      });
    } finally {
      await refresh().catch(() => undefined);
      setBusy(false);
    }
  };

  return (
    <Row title="Kept videos" description={keptText(kept)} stackOnPhone>
      {confirming ? (
        <div
          role="group"
          aria-label="Remove the kept videos?"
          onKeyDown={(event) => {
            if (event.key === "Escape") cancel();
          }}
          className="pop-in flex flex-wrap items-center gap-2 sm:max-w-56 sm:justify-end"
        >
          <span className="text-sm">
            Remove {kept.count === 1 ? "1 video" : `${kept.count} videos`},{" "}
            {formatSize(kept.bytes)}?
          </span>
          <button
            type="button"
            onClick={() => void remove()}
            // Page-background ink on red: 4.7:1 light, 5.7:1 dark (white is 3.3:1 in dark).
            className="bg-destructive text-background press inline-flex h-8 items-center rounded-lg px-3 text-sm font-medium pointer-coarse:h-11"
          >
            Remove
          </button>
          <button
            ref={keep}
            type="button"
            onClick={cancel}
            className="text-foreground/80 hover:text-foreground hover:bg-muted press inline-flex h-8 items-center rounded-lg border px-3 text-sm font-medium pointer-coarse:h-11"
          >
            Keep them
          </button>
        </div>
      ) : (
        <button
          ref={start}
          type="button"
          onClick={() => setConfirming(true)}
          disabled={busy || kept.count === 0}
          className="text-foreground/80 hover:text-foreground hover:bg-muted press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium whitespace-nowrap disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-11"
        >
          {busy ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Trash2 className="size-4" aria-hidden />
          )}
          Remove kept videos
        </button>
      )}
    </Row>
  );
}
