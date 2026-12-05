import fsp from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./job-store";
import type { Job } from "./job-types";
import { DATA_DIR } from "./paths";

/**
 * The clips-ready reveal plays once per clip set: the first time a finished set is
 * opened, and never when its clips were watched arriving during the run. The server
 * decides (so the cards animate from the page's first paint, with no flash) from
 * data/reveal.json: the set each video last showed (its clipsVersion), and when the
 * reveal first existed, so sets finished before it never play.
 */
const FILE = path.join(DATA_DIR, "reveal.json");
const MAX_ENTRIES = 300;

type Store = { since: string; seen: Record<string, string> };

// One read-modify-write of the file at a time.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => undefined);
  return next;
}

async function readStore(): Promise<Store> {
  try {
    const data = JSON.parse(
      await fsp.readFile(FILE, "utf-8"),
    ) as Partial<Store>;
    if (
      typeof data.since === "string" &&
      data.seen &&
      typeof data.seen === "object"
    )
      return { since: data.since, seen: data.seen };
  } catch {
    // missing or unreadable: start now
  }
  const store = { since: new Date().toISOString(), seen: {} };
  await save(store);
  return store;
}

async function save(store: Store) {
  try {
    await writeFileAtomic(FILE, JSON.stringify(store, null, 2));
  } catch {
    // a busy file: the reveal may play once more, nothing worse
  }
}

/** When the set on show was made: the end of the last run that changed the clips. */
function setFinishedAt(job: Job): string | null {
  for (const run of [...(job.runs ?? [])].reverse()) {
    // A Rewrite changes no clip; a failed run left the set as it was.
    if (run.status !== "done" || run.mode === "post") continue;
    // A light-editor render changes some clips of the same set: no reveal for it.
    if (run.mode === "edit") return null;
    return run.finishedAt;
  }
  return null;
}

/** Whether this page load should play the reveal for the job's clip set. */
export async function shouldReveal(job: Job): Promise<boolean> {
  const version = job.clipsVersion;
  if (!version || !job.clips.length || job.comparison) return false;
  if (job.status !== "done") return false;
  const store = await locked(readStore);
  if (store.seen[job.id] === version) return false;
  const finished = setFinishedAt(job);
  if (!finished || Date.parse(finished) < Date.parse(store.since)) {
    await markRevealed(job.id, version);
    return false;
  }
  return true;
}

/** The set has been shown (revealed, or watched as it arrived): it never plays again. */
export function markRevealed(jobId: string, version: string) {
  return locked(async () => {
    const store = await readStore();
    if (store.seen[jobId] === version) return;
    delete store.seen[jobId];
    store.seen[jobId] = version;
    const ids = Object.keys(store.seen);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_ENTRIES)))
      delete store.seen[id];
    await save(store);
  });
}
