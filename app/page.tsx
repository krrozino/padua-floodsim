import { FloodDashboard } from "@/components/dashboard/FloodDashboard";
import { projectPublicHistory } from "@/lib/history/projectPublicHistory";

export default function Home() {
  return <FloodDashboard history={projectPublicHistory()} />;
}
