"use client";

import { Bell, Check, Loader2, Minus, Plus, Send, Trash2 } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { UsdInr } from "~/lib/job-types";
import { duration, ease } from "~/lib/motion";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  MAX_CLIPS_RANGE,
  REPLAY_WEIGHT_MAX,
} from "~/lib/settings-types";
import { cn } from "~/lib/utils";
import type { KeptVideos } from "~/lib/video-store";
import type { YtdlpStatus } from "~/lib/ytdlp-status";
import { RelativeTime } from "./relative-time";
import { PERMISSION_EVENT, showNotification } from "./run-signal-effects";
import { Segmented } from "./ui/segmented";

type Key = keyof AppSettings;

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
  mostReplayed: "Most replayed",
  replayWeight: "Audience weight",
  sponsorBlock: "SponsorBlock",
  endCard: "Credit card",
  hookHeadline: "Hook headline",
};

/** "Clips per video, 6" or "Most replayed, on": what a screen reader hears after a save. */
function spoken(key: Key, settings: AppSettings) {
  const value = settings[key];
  if (typeof value === "boolean")
    return `${NAMES[key]}, ${value ? "on" : "off"}`;
  if (key === "replayWeight")
    return `${NAMES[key]}, ${Math.round(settings.replayWeight * 100)}%`;
  if (key === "currency")
    return `${NAMES[key]}, ${settings.currency === "inr" ? "rupees" : "dollars"}`;
  return `${NAMES[key]}, ${String(value)}`;
}

export function SettingsPage({
  initialSettings,
  rate,
  initialKept,
  ytdlp,
  desktopNotifications = false,
}: {
  initialSettings: AppSettings;
  rate: UsdInr | null;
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

  // Saves shortly after the last change (the slider fires many changes).
  const update = (change: Partial<AppSettings>) => {
    setSettings((s) => ({ ...s, ...change }));
    pending.current = { ...pending.current, ...change };
    setStatus(null);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), 400);
  };

  const save = async () => {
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
        `Saved: ${keys.map((key) => spoken(key, confirmed)).join("; ")}.`,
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
        `Couldn't save ${keys.map((key) => NAMES[key]).join(", ")}. Is the app still running?`,
      );
    }
  };

  /** The mark for the row of `key`: "Saved" for a moment, or the error with Retry. */
  const statusFor = (key: Key) =>
    status?.keys.includes(key) ? (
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

  const weight = Math.round(settings.replayWeight * 100);
  const rateText = rate
    ? `Today $1 = ₹${rate.rate.toFixed(2)}${rate.stale ? ` (saved on ${rate.date ?? "an earlier day"})` : ""}, rates by ${rate.source === "exchangerate-api" ? "ExchangeRate-API (exchangerate-api.com)" : "Frankfurter (frankfurter.dev)"}.`
    : "The exchange rate could not be read right now; costs show in dollars until it can.";

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-8 sm:px-6 sm:py-12">
      <div className="space-y-1.5">
        <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">
          Settings
        </h1>
        <p className="text-muted-foreground text-sm">
          Changes are saved as you make them and apply to your next video or
          re-rank.
        </p>
      </div>

      <Group title="Display">
        <Row
          title="Currency"
          description={`Rupee costs use the dollar rate on the day each run finished. ${rateText}`}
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
      </Group>

      <Group title="Notifications">
        <Row
          title="Notify me when a video is done"
          description={
            desktopNotifications
              ? "When a video or re-rank finishes or fails, Windows tells you with a sound, even with the app minimised or closed or a video playing full screen. Not while you are looking at the app: it says so on the page."
              : "When a video or re-rank finishes or fails, a notification from this browser while Podcast Clipper is open in a background tab."
          }
          status={statusFor("notifyWhenDone")}
        >
          <Toggle
            label="Notify me when a video is done"
            checked={settings.notifyWhenDone}
            onChange={(on) => void setNotify(on)}
          />
        </Row>
        {settings.notifyWhenDone &&
          (desktopNotifications ? (
            <DesktopNotifyRow />
          ) : (
            <BrowserNotifyRow permission={permission} />
          ))}
      </Group>

      <Group title="Choosing clips">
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
          title="Most replayed"
          description="Use the parts YouTube viewers rewatch most as clip candidates."
          status={statusFor("mostReplayed")}
        >
          <Toggle
            label="Most replayed"
            checked={settings.mostReplayed}
            onChange={(on) => update({ mostReplayed: on })}
          />
        </Row>
        <Row
          title="Audience weight"
          description={
            settings.mostReplayed
              ? `How much rewatching counts in a clip's score. At ${weight}%, the score is ${100 - weight}% Gemini and ${weight}% viewers.`
              : "Turn on Most replayed to use it."
          }
          muted={!settings.mostReplayed}
          stackOnPhone
          id="audience-weight"
          status={statusFor("replayWeight")}
        >
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={REPLAY_WEIGHT_MAX * 100}
              step={5}
              value={weight}
              disabled={!settings.mostReplayed}
              aria-label="Audience weight"
              // Read with the slider: what it does, or why it is off.
              aria-describedby="audience-weight-description"
              onChange={(e) =>
                update({ replayWeight: Number(e.target.value) / 100 })
              }
              className="accent-tally w-40 disabled:opacity-40"
            />
            <span className="tabular w-10 text-right text-sm font-semibold">
              {weight}%
            </span>
          </div>
        </Row>
        <Row
          title="SponsorBlock"
          description="Keep sponsor reads, intros, outros and previews out of clips."
          status={statusFor("sponsorBlock")}
        >
          <Toggle
            label="SponsorBlock"
            checked={settings.sponsorBlock}
            onChange={(on) => update({ sponsorBlock: on })}
          />
        </Row>
      </Group>

      <Group title="Clip look">
        <Row
          title="Hook headline"
          description="A short headline Gemini writes for each clip, in a white box above the captions for the first 3 seconds."
          status={statusFor("hookHeadline")}
        >
          <Toggle
            label="Hook headline"
            checked={settings.hookHeadline}
            onChange={(on) => update({ hookHeadline: on })}
          />
        </Row>
        <Row
          title="Credit card at the end"
          description="The last 4.5 seconds of every clip from a YouTube video show the episode's thumbnail, channel and title, and where in the episode the clip starts."
          status={statusFor("endCard")}
        >
          <Toggle
            label="Credit card at the end"
            checked={settings.endCard}
            onChange={(on) => update({ endCard: on })}
          />
        </Row>
      </Group>

      <Group title="This laptop">
        <KeptVideosRow initial={initialKept} />
        {ytdlp && <YtdlpRow status={ytdlp} />}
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

/** What this browser does with the notifications, with Allow and Send a test. */
function BrowserNotifyRow({
  permission,
}: {
  permission: ReturnType<typeof useNotificationPermission>;
}) {
  const [testing, setTesting] = useState(false);
  const description =
    permission.state === "granted"
      ? "Allowed."
      : permission.state === "denied"
        ? `Blocked for this site. Allow notifications for ${window.location.host} in the browser's site settings.`
        : permission.state === "unsupported"
          ? "This browser can't show notifications."
          : "Not allowed yet.";

  const test = () => {
    setTesting(true);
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
    setTesting(false);
  };

  return (
    <Row title="In this browser" description={description} stackOnPhone>
      <div className="flex items-center gap-2">
        {permission.state === "default" && (
          <button
            type="button"
            onClick={() => void permission.request()}
            className={SMALL_BUTTON}
          >
            <Bell className="size-4" aria-hidden />
            Allow
          </button>
        )}
        <button
          type="button"
          onClick={test}
          disabled={testing || permission.state !== "granted"}
          className={SMALL_BUTTON}
        >
          {testing ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Send className="size-4" aria-hidden />
          )}
          Send a test
        </button>
      </div>
    </Row>
  );
}

/** Windows notifications: a test that says whether Windows really showed it. */
function DesktopNotifyRow() {
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      const response = await fetch("/api/settings/notify-test", {
        method: "POST",
      });
      const { windows } = response.ok
        ? ((await response.json()) as { windows?: boolean })
        : { windows: false };
      if (windows)
        toast.success("Windows showed the test notification", {
          description: "It is in the notification centre too.",
        });
      else
        toast.error("Windows didn't show it", {
          description:
            "Check that notifications are on for Podcast Clipper in Windows Settings > System > Notifications. Details are in stats\\notify.log in the data folder.",
        });
    } catch {
      toast.error("Couldn't send a test", {
        description: "Is the app still running?",
      });
    } finally {
      setTesting(false);
    }
  };
  return (
    <Row
      title="Test"
      description="Shows the notification a finished video brings, with a sound. It is an important notification: the first one asks to be allowed, then it gets through Do not disturb, also over full-screen videos, for Podcast Clipper only (Settings > System > Notifications > Podcast Clipper > Allow app to send important notifications)."
      stackOnPhone
    >
      <button
        type="button"
        onClick={() => void test()}
        disabled={testing}
        className={SMALL_BUTTON}
      >
        {testing ? (
          <Loader2 className="size-4 animate-spin" aria-hidden />
        ) : (
          <Send className="size-4" aria-hidden />
        )}
        Send a test
      </button>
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
  muted,
  stackOnPhone,
  id,
  status,
}: {
  title: string;
  description: React.ReactNode;
  children?: React.ReactNode;
  muted?: boolean;
  stackOnPhone?: boolean;
  /** Gives the description the id `<id>-description`, for aria-describedby. */
  id?: string;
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
      <div className={cn("min-w-0 space-y-0.5", muted && "opacity-60")}>
        <div className="text-sm font-medium">{title}</div>
        <p
          id={id ? `${id}-description` : undefined}
          className="text-muted-foreground text-sm leading-relaxed"
        >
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

/** yt-dlp, which downloads YouTube videos: the version and when the runner last checked. */
function YtdlpRow({ status }: { status: YtdlpStatus }) {
  const rule =
    "Checked before a YouTube video once a day, or sooner after YouTube changes its player.";
  let description: React.ReactNode;
  if (!status.known || !status.checkedAt) {
    description = `Downloads YouTube videos. ${rule}`;
  } else {
    description = (
      <>
        Version {status.version ?? "unknown"}, checked{" "}
        <RelativeTime iso={status.checkedAt} />
        {status.updatedAt && status.previous && (
          <>
            {" "}
            (updated from {status.previous}{" "}
            <RelativeTime iso={status.updatedAt} />)
          </>
        )}
        .{" "}
        {!status.ok &&
          "The last check couldn't finish; the next YouTube video tries again. "}
        {status.troubleSince
          ? "YouTube changed its player and this version can't fully read it yet; the next video checks for a fix."
          : rule}
      </>
    );
  }
  return <Row title="YouTube downloader" description={description} />;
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
