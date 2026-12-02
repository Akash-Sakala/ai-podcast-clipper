import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env } from "~/env";
import { updateJob } from "./job-store";
import { BACKEND_DIR, DATA_DIR, jobDir, STATS_DIR } from "./paths";

const RUNNER_PYTHON =
  env.RUNNER_PYTHON ??
  (process.platform === "win32"
    ? path.join(BACKEND_DIR, ".venv", "Scripts", "python.exe")
    : path.join(BACKEND_DIR, ".venv", "bin", "python"));

/**
 * On Windows a detached console program always gets its own console window
 * (Node ignores windowsHide for detached children), which pops up over the app.
 * pythonw.exe from the same environment runs the same Python without a console;
 * runner.py hides the windows of anything it starts in turn.
 */
function runnerInterpreter() {
  if (process.platform !== "win32") return RUNNER_PYTHON;
  const pythonw = RUNNER_PYTHON.replace(/python\.exe$/i, "pythonw.exe");
  return pythonw !== RUNNER_PYTHON && fs.existsSync(pythonw)
    ? pythonw
    : RUNNER_PYTHON;
}

/**
 * Starts `runner.py <args>` detached (it outlives this server), its output appended to
 * `log`. onEnd(ok) runs once when it exits (ok: code 0), unless this server stops first.
 */
function spawnRunner(
  args: string[],
  log: string,
  onEnd?: (ok: boolean, error?: Error) => void,
) {
  const logFd = fs.openSync(log, "a");
  let ended = false;
  const end = (ok: boolean, error?: Error) => {
    if (ended) return;
    ended = true;
    onEnd?.(ok, error);
  };
  try {
    // turbopackIgnore: the backend's Python is outside the app's own files.
    const child = spawn(
      /*turbopackIgnore: true*/ runnerInterpreter(),
      [path.join(BACKEND_DIR, "runner.py"), ...args],
      {
        cwd: BACKEND_DIR,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          DATA_DIR,
          PYTHONUTF8: "1",
          PYTHONUNBUFFERED: "1",
        },
      },
    );
    child.on("error", (error) => end(false, error));
    child.on("exit", (code) => end(code === 0));
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
}

const missingPython = `Python not found at ${RUNNER_PYTHON}. Create the backend venv or set RUNNER_PYTHON in .env`;

/** Whether the backend Python environment is there to run runner.py. */
const haveRunner = () => fs.existsSync(/*turbopackIgnore: true*/ RUNNER_PYTHON);

/**
 * `runner.py --job-dir <job dir> <args>` in the background, its output appended to the
 * job's runner.log. Returns false (and runs nothing) when the backend Python is missing.
 */
function spawnForJob(
  id: string,
  args: string[],
  onEnd?: (ok: boolean, error?: Error) => void,
) {
  if (!haveRunner()) return false;
  const dir = jobDir(id);
  spawnRunner(["--job-dir", dir, ...args], path.join(dir, "runner.log"), onEnd);
  return true;
}

/** Starts runner.py for a job in the background and returns immediately. */
export async function startRunner(id: string, extraArgs: string[] = []) {
  const started = spawnForJob(id, extraArgs, (_ok, error) => {
    if (!error) return;
    void updateJob(id, {
      status: "failed",
      message: "Failed",
      error: `Could not start the runner: ${error.message}`,
    });
  });
  if (!started)
    await updateJob(id, {
      status: "failed",
      message: "Failed",
      error: missingPython,
    });
}

/**
 * Cancels a running job (runner.py --cancel: stops its runner, cancels its Modal calls,
 * cleans the volume and writes job.json). Resolves when that is done, with whether it
 * worked; the job's runner.log says why not.
 */
export function cancelRunner(id: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!spawnForJob(id, ["--cancel"], (ok) => resolve(ok))) resolve(false);
  });
}

/**
 * Runs `runner.py --job-dir <job dir> <args>` and resolves when it exits: true when it
 * exited with code 0, false when it failed or the backend Python is missing. For short
 * tasks the app waits for (the light editor's Rewrite).
 */
export function runForJob(id: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    if (!spawnForJob(id, args, (ok) => resolve(ok))) resolve(false);
  });
}

/**
 * "Video done" notifications come from Windows (runner.py, notify.py) when this server
 * runs on Windows with the backend environment in place; elsewhere the app's pages show
 * browser notifications instead.
 */
export function desktopNotifications() {
  return process.platform === "win32" && haveRunner();
}

/**
 * The "video done" notification for a job whose runner died (lib/stale-jobs.ts): the
 * runner can't send it, so `runner.py --job-dir <dir> --notify` does.
 */
export function notifyRunEnded(id: string) {
  spawnForJob(id, ["--notify"]);
}

/**
 * Runs `runner.py <args>` in the background for a task that has no job (for example
 * reading the Modal bill), logging to <DATA_DIR>/stats/<logName>. Returns false when
 * the backend Python environment is missing.
 */
export function startRunnerTask(
  args: string[],
  logName: string,
  /** Called once when the task ends (ok: it exited with code 0). Not called if this server stops first. */
  onEnd?: (ok: boolean) => void,
) {
  if (!haveRunner()) return false;
  fs.mkdirSync(STATS_DIR, { recursive: true });
  spawnRunner(
    ["--data-dir", DATA_DIR, ...args],
    path.join(STATS_DIR, logName),
    (ok) => onEnd?.(ok),
  );
  return true;
}
