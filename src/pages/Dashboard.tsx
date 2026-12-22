import { ChevronRight } from "lucide-react";
import { format } from "date-fns";
import { Link } from "react-router-dom";

import { DashboardLayout } from "@/components/DashboardLayout";
import { RecentActivity } from "@/components/dashboard/RecentActivity";
import { StatsCard } from "@/components/dashboard/StatsCard";
import { PageTitle } from "@/components/layout/PageTitle";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/contexts/auth-context";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { formatCurrency } from "@/lib/utils";
import { getHomeFigures } from "@/services/homeService";

const REFRESH_MS = 60000;

export default function Dashboard() {
  const { isMasterAdmin } = useAuth();
  const { data: figures } = useSimpleQuery(getHomeFigures, [], { refetchInterval: REFRESH_MS });

  const loading = !figures;
  const show = (value: number | null | undefined) => (value == null ? "–" : value.toLocaleString("en-IN"));
  const noteFor = (value: number | null | undefined, note: string) =>
    !loading && value == null ? "Could not load this" : note;

  const silentCabs = (figures?.cabsOnTrip ?? 0) - (figures?.cabsOnTripLive ?? 0);
  const totals = [
    { label: "Students", value: figures?.students, to: "/students" },
    { label: "Drivers", value: figures?.drivers, to: "/drivers" },
    { label: "Schools", value: figures?.schools, to: "/schools" },
    { label: "Confirmed bookings", value: figures?.confirmedBookings },
  ];

  return (
    <DashboardLayout>
      <div className="space-y-5">
        <PageTitle>Today, {format(new Date(), "d MMMM")}</PageTitle>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatsCard
            title="Cabs on a trip"
            value={show(figures?.cabsOnTrip)}
            note={noteFor(
              figures?.cabsOnTrip,
              silentCabs > 0 ? `${silentCabs} not sending location` : "All sending location"
            )}
            tone={silentCabs > 0 ? "destructive" : "default"}
            to="/master-admin/live-tracking"
            loading={loading}
          />
          <StatsCard
            title="Drivers to approve"
            value={show(figures?.driversToApprove)}
            note={noteFor(figures?.driversToApprove, "Not verified yet")}
            to="/drivers"
            loading={loading}
          />
          <StatsCard
            title="Geofence alerts"
            value={show(figures?.geofenceAlerts)}
            note={noteFor(figures?.geofenceAlerts, "Open now")}
            to="/master-admin/geofences?tab=alerts"
            loading={loading}
          />
          <StatsCard
            title="Received this month"
            value={figures?.receivedThisMonth == null ? "–" : formatCurrency(figures.receivedThisMonth)}
            note={noteFor(figures?.receivedThisMonth, "Completed payments")}
            to={isMasterAdmin ? "/master-admin/earnings" : undefined}
            loading={loading}
          />
        </div>

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <RecentActivity />

          <Card>
            <CardHeader>
              <CardTitle>Totals</CardTitle>
            </CardHeader>
            <CardContent className="px-2 pb-2">
              {totals.map(({ label, value, to }) => {
                const row = (
                  <>
                    <span className="text-secondary-foreground">{label}</span>
                    <span className="ml-auto font-semibold tabular-nums">{show(value)}</span>
                    <ChevronRight className={`h-4 w-4 text-muted-foreground ${to ? "" : "invisible"}`} />
                  </>
                );
                const className = "flex items-center gap-2 rounded-md px-3 py-2.5 text-sm";
                return to ? (
                  <Link
                    key={label}
                    to={to}
                    className={`${className} outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring`}
                  >
                    {row}
                  </Link>
                ) : (
                  <div key={label} className={className}>
                    {row}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
