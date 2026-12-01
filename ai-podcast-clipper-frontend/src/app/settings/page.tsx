import type { Metadata } from "next";
import NavHeader from "~/components/nav-header";
import { SettingsPage } from "~/components/settings-page";
import { Toaster } from "~/components/ui/sonner";
import { readSettings } from "~/lib/app-settings";
import { desktopNotifications } from "~/lib/runner";
import { keptVideosSummary } from "~/lib/video-store";
import { readYtdlpStatus } from "~/lib/ytdlp-status";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Settings | Podcast Clipper" };

export default async function SettingsRoute() {
  const [settings, kept, ytdlp] = await Promise.all([
    readSettings(),
    keptVideosSummary(),
    readYtdlpStatus(),
  ]);
  return (
    <div className="flex min-h-screen flex-col">
      <NavHeader />
      <main className="flex-1">
        <SettingsPage
          initialSettings={settings}
          initialKept={kept}
          ytdlp={ytdlp}
          desktopNotifications={desktopNotifications()}
        />
      </main>
      <Toaster />
    </div>
  );
}
