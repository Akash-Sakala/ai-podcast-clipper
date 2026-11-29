import fsp from "node:fs/promises";
import path from "node:path";
import { APP_DATA_ROOT } from "./paths";

/**
 * The runner's last yt-dlp check (backend ytdlp_update.py writes
 * <app data root>/ytdlp-update.json before a YouTube run, at most once a day, or
 * sooner after YouTube changed its player). Server only.
 */
export type YtdlpStatus = {
  /** False until a YouTube run has checked once. */
  known: boolean;
  version: string | null;
  checkedAt: string | null;
  ok: boolean;
  error: string | null;
  updatedAt: string | null;
  previous: string | null;
  /** When a download first met YouTube's player warning since the last fix. */
  troubleSince: string | null;
};

const STATUS_FILE = path.join(APP_DATA_ROOT, "ytdlp-update.json");

const text = (value: unknown) =>
  typeof value === "string" && value ? value : null;

export async function readYtdlpStatus(): Promise<YtdlpStatus> {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      await fsp.readFile(STATUS_FILE, "utf-8"),
    );
    if (parsed && typeof parsed === "object")
      data = parsed as Record<string, unknown>;
  } catch {
    // No YouTube run has checked yet.
  }
  return {
    known: Boolean(text(data.checkedAt)),
    version: text(data.version),
    checkedAt: text(data.checkedAt),
    ok: data.ok !== false,
    error: text(data.error),
    updatedAt: text(data.updatedAt),
    previous: text(data.previous),
    troubleSince: text(data.troubleSince),
  };
}
