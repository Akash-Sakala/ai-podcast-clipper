import { DashboardClient } from "~/components/dashboard-client";
import NavHeader from "~/components/nav-header";
import { Toaster } from "~/components/ui/sonner";
import { listJobSummaries, serverTime } from "~/lib/jobs";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // Taken before the read: the browser keeps whichever copy of the list is newer.
  const servedAt = serverTime();
  const jobs = await listJobSummaries();

  return (
    <div className="flex min-h-screen flex-col">
      <NavHeader />
      <main className="flex-1">
        <DashboardClient initialJobs={jobs} servedAt={servedAt} />
      </main>
      <Toaster />
    </div>
  );
}
