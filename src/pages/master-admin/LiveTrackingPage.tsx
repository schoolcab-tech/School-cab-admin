import { DashboardLayout } from "@/components/DashboardLayout";
import { LiveTrackingTabs } from "@/components/tracking/LiveTrackingTabs";

export default function LiveTrackingPage() {
  return (
    <DashboardLayout>
      <LiveTrackingTabs
        title="Live tracking"
        detailPathPrefix="/master-admin/live-tracking"
        refetchInterval={15000}
      />
    </DashboardLayout>
  );
}
