import { FloodDashboard } from "@/components/dashboard/FloodDashboard";
import { isLocalHistoricalArchiveEnabled } from "@/lib/history/localArchiveCapability";
import { PUBLIC_HISTORY_SNAPSHOT } from "@/lib/history/publicHistorySnapshot";

export default function Home() {
  return (
    <FloodDashboard
      history={PUBLIC_HISTORY_SNAPSHOT}
      localSeriesAvailable={isLocalHistoricalArchiveEnabled()}
    />
  );
}
