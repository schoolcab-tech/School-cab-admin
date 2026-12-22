import { Button } from "@/components/ui/button";
import { PageTitle } from "@/components/layout/PageTitle";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { INSIGHTS_RANGES, type InsightsRange } from "@/services/appInsightsService";
import { format } from "date-fns";
import { Loader2, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";

// Colours stay with the thing they stand for on every chart.
export const COLORS = {
  app: "#257de0",
  map: "#f47230",
  phone: "#00b894",
  dashcam: "#6a4ce2",
};

export const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
export const dayLabel = (day: string) => format(new Date(`${day}T00:00:00`), "dd MMM");
export const hourLabel = (h: number) => `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? "am" : "pm"}`;

export const axisProps = { fontSize: 12, tickLine: false, stroke: "hsl(var(--muted-foreground))" } as const;
export const tooltipStyle = {
  contentStyle: {
    background: "hsl(var(--popover))",
    border: "1px solid hsl(var(--border))",
    borderRadius: 8,
    color: "hsl(var(--popover-foreground))",
  },
  itemStyle: { color: "hsl(var(--popover-foreground))" },
} as const;
export const legendText = (value: string) => <span className="text-sm text-muted-foreground">{value}</span>;

export function Kpi({ label, value, hint, color }: { label: string; value: string | number; hint?: string; color?: string }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
          {color && <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: color }} />}
          {label}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value}</div>
        {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
      </CardContent>
    </Card>
  );
}

export function ChartCard({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">{title}</CardTitle>
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function ShareBar({ label, value, whole, color }: { label: string; value: number; whole: number; color?: string }) {
  return (
    <div>
      <div className="flex justify-between text-sm">
        <span>{label}</span>
        <span className="font-medium">
          {value} <span className="text-muted-foreground">({pct(value, whole)}%)</span>
        </span>
      </div>
      <div className="h-3 rounded bg-muted mt-1">
        <div
          className="h-3 rounded"
          style={{ width: `${Math.min(100, pct(value, whole))}%`, background: color ?? COLORS.app }}
        />
      </div>
    </div>
  );
}

export function InsightsHeader({
  title,
  subtitle,
  range,
  onRange,
  onRefresh,
}: {
  title: string;
  subtitle: string;
  range: InsightsRange;
  onRange: (r: InsightsRange) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-col 2xl:flex-row 2xl:items-center 2xl:justify-between gap-4">
      <div>
        <PageTitle>{title}</PageTitle>
        <p className="text-sm text-muted-foreground">{subtitle}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1 rounded-md border p-1">
          {INSIGHTS_RANGES.map((r) => (
            <Button
              key={r.value}
              size="sm"
              variant={range === r.value ? "default" : "ghost"}
              onClick={() => onRange(r.value)}
            >
              {r.label}
            </Button>
          ))}
        </div>
        <Button variant="outline" size="icon" onClick={onRefresh} title="Refresh">
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export function LoadState({ error }: { error: Error | null }) {
  return error ? (
    <p className="text-center py-10 text-destructive">Could not load the numbers. {error.message}</p>
  ) : (
    <div className="flex justify-center py-16">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
    </div>
  );
}
