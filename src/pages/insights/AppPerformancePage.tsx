import { DashboardLayout } from "@/components/DashboardLayout";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { getAppPerformance, type InsightsRange } from "@/services/appInsightsService";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  COLORS,
  ChartCard,
  InsightsHeader,
  Kpi,
  LoadState,
  ShareBar,
  axisProps,
  dayLabel,
  legendText,
  pct,
  tooltipStyle,
} from "./InsightsParts";

const RIDE_LABELS: Record<string, string> = {
  picked_up: "Picked up for school",
  dropped: "Dropped home",
  absent: "Absent",
  cancelled: "Cancelled",
  unmarked: "Never marked by the driver",
};

export default function AppPerformancePage() {
  const [range, setRange] = useState<InsightsRange>("7d");
  const { data, isLoading, error, refetch } = useSimpleQuery(() => getAppPerformance(range), [range]);

  const daily = (data?.daily ?? []).map((d) => ({
    day: dayLabel(d.day),
    Completed: d.completed,
    "Not completed": d.not_completed,
    Sent: d.sent,
    Opened: d.opened,
    "New students": d.new_students,
    "New bookings": d.new_bookings,
  }));
  const rides = Object.entries(data?.rides ?? {}).sort((a, b) => b[1] - a[1]);
  const ridesTotal = rides.reduce((n, [, v]) => n + v, 0);
  const opens = data ? data.dashcam_opens.ok + data.dashcam_opens.failed : 0;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <InsightsHeader
          title="App performance"
          subtitle="Whether trips, live location, cameras and alerts are working. Days are India time."
          range={range}
          onRange={setRange}
          onRefresh={refetch}
        />

        {isLoading || error || !data ? (
          <LoadState error={error} />
        ) : (
          <>
            <div className="grid gap-4 grid-cols-2 lg:grid-cols-3">
              <Kpi
                label="Cabs live on the map now"
                value={data.now.running ? `${data.now.live} of ${data.now.running}` : "No trips"}
                hint="Cabs on a trip with a location under 3 minutes old"
              />
              <Kpi
                label="Trips completed"
                value={data.trips.total ? `${pct(data.trips.completed, data.trips.total)}%` : "—"}
                hint={`${data.trips.completed} of ${data.trips.total} trips started`}
              />
              <Kpi
                label="Started on time"
                value={data.trips.scheduled ? `${pct(data.trips.scheduled - data.trips.late, data.trips.scheduled)}%` : "—"}
                hint={
                  data.trips.scheduled
                    ? `${data.trips.late} of ${data.trips.scheduled} trips were over 10 min late`
                    : "No auto trips with a planned start time"
                }
              />
              <Kpi
                label="Dashcams online now"
                value={data.dashcams.total ? `${data.dashcams.total - data.dashcams.offline} of ${data.dashcams.total}` : "—"}
                hint={`Parents can watch ${data.dashcams.parents_allowed} of them`}
              />
              <Kpi
                label="Dashcam opened for parents"
                value={opens ? `${pct(data.dashcam_opens.ok, opens)}%` : "—"}
                hint={opens ? `${data.dashcam_opens.failed} of ${opens} tries failed` : "No tries recorded yet"}
              />
              <Kpi
                label="Alerts opened by parents"
                value={data.notifications.sent ? `${pct(data.notifications.opened, data.notifications.sent)}%` : "—"}
                hint={`${data.notifications.opened} of ${data.notifications.sent}, tapped in the app's alert list`}
              />
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              <ChartCard title="Trips per day" note="Not completed includes trips still running today.">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={daily}>
                    <CartesianGrid stroke="hsl(var(--border))" vertical={false} />
                    <XAxis dataKey="day" {...axisProps} />
                    <YAxis allowDecimals={false} axisLine={false} {...axisProps} />
                    <Tooltip {...tooltipStyle} cursor={{ fill: "hsl(var(--muted))" }} />
                    <Legend formatter={legendText} />
                    <Bar isAnimationActive={false} dataKey="Completed" stackId="t" fill={COLORS.app} stroke="hsl(var(--card))" maxBarSize={24} />
                    <Bar isAnimationActive={false} dataKey="Not completed" stackId="t" fill={COLORS.map} stroke="hsl(var(--card))" radius={[4, 4, 0, 0]} maxBarSize={24} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="What happened to each student" note="One count per student per completed trip.">
                {ridesTotal === 0 ? (
                  <p className="text-sm text-muted-foreground">No completed trips in this period.</p>
                ) : (
                  <div className="space-y-3">
                    {rides.map(([status, n]) => (
                      <ShareBar key={status} label={RIDE_LABELS[status] ?? status} value={n} whole={ridesTotal} />
                    ))}
                  </div>
                )}
              </ChartCard>

              <ChartCard title="Alerts to parents per day">
                <ResponsiveContainer width="100%" height={260}>
                  <LineChart data={daily} margin={{ right: 16 }}>
                    <CartesianGrid stroke="hsl(var(--border))" vertical={false} />
                    <XAxis dataKey="day" {...axisProps} />
                    <YAxis allowDecimals={false} axisLine={false} {...axisProps} />
                    <Tooltip {...tooltipStyle} />
                    <Legend formatter={legendText} />
                    <Line isAnimationActive={false} dataKey="Sent" stroke={COLORS.app} strokeWidth={2} dot={daily.length < 10} />
                    <Line isAnimationActive={false} dataKey="Opened" stroke={COLORS.map} strokeWidth={2} dot={daily.length < 10} />
                  </LineChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="New students and bookings per day">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={daily} barGap={2}>
                    <CartesianGrid stroke="hsl(var(--border))" vertical={false} />
                    <XAxis dataKey="day" {...axisProps} />
                    <YAxis allowDecimals={false} axisLine={false} {...axisProps} />
                    <Tooltip {...tooltipStyle} cursor={{ fill: "hsl(var(--muted))" }} />
                    <Legend formatter={legendText} />
                    <Bar isAnimationActive={false} dataKey="New students" fill={COLORS.app} radius={[4, 4, 0, 0]} maxBarSize={24} />
                    <Bar isAnimationActive={false} dataKey="New bookings" fill={COLORS.map} radius={[4, 4, 0, 0]} maxBarSize={24} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>
            </div>

            <ChartCard title="Problems found" note="From the ops alert rules, including rules still in test mode.">
              {data.problems.length === 0 ? (
                <p className="text-sm text-muted-foreground">No problems were found in this period.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Problem</TableHead>
                      <TableHead className="text-right">Times</TableHead>
                      <TableHead className="text-right">Still open</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.problems.map((p) => (
                      <TableRow key={p.name}>
                        <TableCell>{p.name}</TableCell>
                        <TableCell className="text-right">{p.total}</TableCell>
                        <TableCell className="text-right">{p.still_open}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              <Link to="/ops/reports" className="text-sm text-primary hover:underline inline-block mt-3">
                Open the alert report
              </Link>
            </ChartCard>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
