import fsp from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./paths";

/**
 * The app's open pages, for the runner's "video done" notification (notify.py): a page
 * that can show a browser notification, or that is in front, tells the owner itself, so
 * the runner shows a Windows notification only when no such page is open. Pages report
 * every 20 s and when they close (components/run-signal-effects.tsx); this keeps them in
 * memory and writes <DATA_DIR>/clients.json for the runner. Server only.
 */

export type ClientReport = {
  /** A random id per open page. */
  id: string;
  /** This browser allows notifications for the app. */
  notify: boolean;
  /** The page is visible and focused. */
  focus: boolean;
  /** The page is closing. */
  closed?: boolean;
};

type Client = { seen: number; notify: boolean; focus: boolean };

const FILE = path.join(DATA_DIR, "clients.json");
/** Pages not heard from for this long are dropped from the file. */
const FORGET_MS = 10 * 60_000;
/** An unchanged report is written at most this often. */
const REWRITE_MS = 15_000;

type State = {
  clients: Map<string, Client>;
  /** Pages that said they closed: a report of theirs arriving late is ignored. */
  closed: Map<string, number>;
  writtenAt: number;
  writing: Promise<void>;
};

// One registry per server process, kept across hot reloads in development.
const store = globalThis as unknown as { __clipperClients?: State };
const state: State = (store.__clipperClients ??= {
  clients: new Map<string, Client>(),
  closed: new Map<string, number>(),
  writtenAt: 0,
  writing: Promise.resolve(),
});

export function isClientReport(value: unknown): value is ClientReport {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    /^[\w-]{8,64}$/.test(v.id) &&
    typeof v.notify === "boolean" &&
    typeof v.focus === "boolean" &&
    (v.closed === undefined || typeof v.closed === "boolean")
  );
}

/** Notes a page's report; writes clients.json when something changed (or now and then). */
export async function noteClient(report: ClientReport, now = Date.now()) {
  const before = state.clients.get(report.id);
  let changed = false;
  if (report.closed) {
    changed = state.clients.delete(report.id);
    state.closed.set(report.id, now);
  } else if (state.closed.has(report.id)) {
    // A report sent as the page closed (it went to the background first) that arrived
    // after its goodbye: the page is gone.
    return;
  } else {
    state.clients.set(report.id, {
      seen: now,
      notify: report.notify,
      focus: report.focus,
    });
    changed =
      !before ||
      before.notify !== report.notify ||
      before.focus !== report.focus;
  }
  for (const [id, client] of state.clients)
    if (now - client.seen > FORGET_MS) {
      state.clients.delete(id);
      changed = true;
    }
  for (const [id, at] of state.closed)
    if (now - at > FORGET_MS) state.closed.delete(id);
  if (!changed && now - state.writtenAt < REWRITE_MS) return;
  state.writtenAt = now;
  // One write at a time, each of the latest state: reports arrive together (several
  // pages, a page closing as another opens) and must not interleave in the file.
  state.writing = state.writing.then(() => write()).catch(() => undefined);
  await state.writing;
}

let tmpCount = 0;

async function write() {
  const body = JSON.stringify({
    updatedAt: Date.now(),
    clients: Object.fromEntries(state.clients),
  });
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${FILE}.${process.pid}.${++tmpCount}.tmp`;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, FILE);
  } catch {
    // Best effort: without the file the runner simply notifies from Windows.
  }
}
