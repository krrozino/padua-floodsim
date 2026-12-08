import { FloodDashboard } from "@/components/dashboard/FloodDashboard";
import { isLocalHistoricalArchiveEnabled } from "@/lib/history/localArchiveCapability";
import { projectPublicHistory } from "@/lib/history/projectPublicHistory";

export default function Home() {
  return (
    <FloodDashboard
      history={projectPublicHistory()}
      localSeriesAvailable={isLocalHistoricalArchiveEnabled()}
    />
  );
}
