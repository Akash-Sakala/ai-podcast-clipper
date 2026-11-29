import { NextResponse } from "next/server";
import { desktopNotifications, startRunnerTask } from "~/lib/runner";

/**
 * Settings > "Send a test": the Windows notification a finished video shows
 * (runner.py --notify-test, notify.py). Answers once Windows has it in its notification
 * history ({ windows: true }), or with { windows: false } when it could not be confirmed
 * (Focus assist, notifications off, not Windows). Logged to <DATA_DIR>/stats/notify.log.
 */
export async function POST() {
  if (!desktopNotifications()) return NextResponse.json({ windows: false });
  const landed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 45_000);
    const started = startRunnerTask(["--notify-test"], "notify.log", (ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
    if (!started) {
      clearTimeout(timer);
      resolve(false);
    }
  });
  return NextResponse.json({ windows: landed });
}
