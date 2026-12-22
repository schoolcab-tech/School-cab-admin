import { DashboardLayout } from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { getParentAppUsage, type InsightsRange } from "@/services/appInsightsService";
import { format, formatDistanceToNow } from "date-fns";
import { useState } from "react";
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
  hourLabel,
  legendText,
  pct,
  tooltipStyle,
} from "./InsightsParts";

const ROWS_SHOWN = 20;

export default function ParentAppUsagePage() {
  const [range, setRange] = useState<InsightsRange>("7d");
  const [showAll, setShowAll] = useState(false);
  const { data, isLoading, error, refetch } = useSimpleQuery(() => getParentAppUsage(range), [range]);

  const daily = (data?.daily ?? []).map((d) => ({
    day: dayLabel(d.day),
    "Opened app": d.app,
    "Live map": d.map,
    "Phone stream": d.phone,
    "Dashcam stream": d.dashcam,
  }));
  const hourly = (data?.hourly ?? []).map((h) => ({
    hour: hourLabel(h.hour),
    "Live map": h.map,
    "Camera streams": h.stream,
  }));
  const startedAt = data ? new Date(data.tracking.started_at) : null;
  const trackingError = data?.tracking.map_error || data?.tracking.sessions_error;
  const inactive = data?.inactive ?? [];

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <InsightsHeader
          title="Parent app usage"
          subtitle="How many parents use the app, the live map and the camera streams. Days are India time."
          range={range}
          onRange={setRange}
          onRefresh={refetch}
        />

        {isLoading || error || !data ? (
          <LoadState error={error} />
        ) : (
          <>
            <p className="text-sm text-muted-foreground rounded-md border p-3">
              Counting started on {format(startedAt!, "d MMM yyyy, h:mm a")}. Earlier days show zero because
              nothing was recorded then. "Last opened" numbers do include the past.
            </p>
            {trackingError && (
              <p className="text-sm text-destructive rounded-md border border-destructive p-3">
                Counting has a problem, so some numbers may be too low: {trackingError}
              </p>
            )}

            <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
              <Kpi
                label="Parents who opened the app"
                color={COLORS.app}
                value={data.used.app}
                hint={`${pct(data.used.riding_app, data.totals.riding)}% of the ${data.totals.riding} parents with a cab`}
              />
              <Kpi
                label="Parents who used the live map"
                color={COLORS.map}
                value={data.used.map}
                hint={`${data.views.map} views${data.views.map ? `, about ${data.views.map_minutes} min each` : ""}`}
              />
              <Kpi
                label="Parents on phone stream"
                color={COLORS.phone}
                value={data.used.phone}
                hint={`${data.views.phone} opens; ${data.totals.can_phone} parents have it`}
              />
              <Kpi
                label="Parents on dashcam stream"
                color={COLORS.dashcam}
                value={data.used.dashcam}
                hint={`${data.views.dashcam} opens; ${data.totals.can_dashcam} parents have it`}
              />
            </div>

            <ChartCard title="Parents per day" note="Each parent is counted once a day in each line.">
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={daily} margin={{ right: 16 }}>
                  <CartesianGrid stroke="hsl(var(--border))" vertical={false} />
                  <XAxis dataKey="day" {...axisProps} />
                  <YAxis allowDecimals={false} axisLine={false} {...axisProps} />
                  <Tooltip {...tooltipStyle} />
                  <Legend formatter={legendText} />
                  <Line isAnimationActive={false} dataKey="Opened app" stroke={COLORS.app} strokeWidth={2} dot={daily.length < 10} />
                  <Line isAnimationActive={false} dataKey="Live map" stroke={COLORS.map} strokeWidth={2} dot={daily.length < 10} />
                  <Line isAnimationActive={false} dataKey="Phone stream" stroke={COLORS.phone} strokeWidth={2} dot={daily.length < 10} />
                  <Line isAnimationActive={false} dataKey="Dashcam stream" stroke={COLORS.dashcam} strokeWidth={2} dot={daily.length < 10} />
                </LineChart>
              </ResponsiveContainer>
            </ChartCard>

            <div className="grid gap-6 lg:grid-cols-2">
              <ChartCard
                title="When parents with a cab last opened the app"
                note="As of now, whatever dates are chosen above."
              >
                <div className="space-y-3">
                  <ShareBar label="Today" value={data.totals.riding_seen_today} whole={data.totals.riding} />
                  <ShareBar label="In the last 7 days" value={data.totals.riding_seen_7d} whole={data.totals.riding} />
                  <ShareBar label="In the last 30 days" value={data.totals.riding_seen_30d} whole={data.totals.riding} />
                  <ShareBar label="Never opened it" value={data.totals.riding_never} whole={data.totals.riding} color="hsl(var(--muted-foreground))" />
                  <ShareBar label="Phone can receive alerts" value={data.totals.riding_with_alerts} whole={data.totals.riding} />
                </div>
              </ChartCard>

              <ChartCard title="Busiest hours" note="Views started in each hour.">
                {hourly.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No map or stream views in this period.</p>
                ) : (
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={hourly} barGap={2}>
                      <CartesianGrid stroke="hsl(var(--border))" vertical={false} />
                      <XAxis dataKey="hour" {...axisProps} />
                      <YAxis allowDecimals={false} axisLine={false} {...axisProps} />
                      <Tooltip {...tooltipStyle} cursor={{ fill: "hsl(var(--muted))" }} />
                      <Legend formatter={legendText} />
                      <Bar isAnimationActive={false} dataKey="Live map" fill={COLORS.map} radius={[4, 4, 0, 0]} maxBarSize={24} />
                      <Bar isAnimationActive={false} dataKey="Camera streams" fill={COLORS.app} radius={[4, 4, 0, 0]} maxBarSize={24} />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </ChartCard>
            </div>

            <ChartCard title="By school" note="Parents with a cab, and how many of them used each part.">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>School</TableHead>
                    <TableHead className="text-right">With a cab</TableHead>
                    <TableHead className="text-right">Opened app</TableHead>
                    <TableHead className="text-right">Live map</TableHead>
                    <TableHead className="text-right">Phone stream</TableHead>
                    <TableHead className="text-right">Dashcam stream</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.schools.map((s, i) => (
                    <TableRow key={`${s.school}-${i}`}>
                      <TableCell>{s.school}</TableCell>
                      <TableCell className="text-right">{s.riding}</TableCell>
                      <TableCell className="text-right">
                        {s.app} <span className="text-muted-foreground">({pct(s.app, s.riding)}%)</span>
                      </TableCell>
                      <TableCell className="text-right">{s.map}</TableCell>
                      <TableCell className="text-right">{s.phone}</TableCell>
                      <TableCell className="text-right">{s.dashcam}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ChartCard>

            <ChartCard
              title={`Not using the app (${inactive.length}${inactive.length === 500 ? "+" : ""})`}
              note="Students with a cab whose parent has not opened the app for 7 days or more."
            >
              {inactive.length === 0 ? (
                <p className="text-sm text-muted-foreground">Every parent with a cab opened the app this week.</p>
              ) : (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Student</TableHead>
                        <TableHead>Phone</TableHead>
                        <TableHead>School</TableHead>
                        <TableHead>Last opened</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {inactive.slice(0, showAll ? undefined : ROWS_SHOWN).map((p) => (
                        <TableRow key={p.student_id}>
                          <TableCell>{p.student}</TableCell>
                          <TableCell className="whitespace-nowrap">{p.phone ?? "—"}</TableCell>
                          <TableCell>{p.school ?? "—"}</TableCell>
                          <TableCell className="whitespace-nowrap">
                            {p.last_seen ? formatDistanceToNow(new Date(p.last_seen), { addSuffix: true }) : "Never"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {inactive.length > ROWS_SHOWN && (
                    <Button variant="ghost" size="sm" className="mt-3" onClick={() => setShowAll(!showAll)}>
                      {showAll ? "Show fewer" : `Show all ${inactive.length}`}
                    </Button>
                  )}
                </>
              )}
            </ChartCard>

            <p className="text-xs text-muted-foreground">
              The map is checked once a minute while a trip is running, so very short looks can be missed. A phone
              stream counts when the parent opens it, even if the driver was not live yet.
            </p>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
