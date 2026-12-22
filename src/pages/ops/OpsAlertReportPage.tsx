import { useState } from "react";
import { Loader2 } from "lucide-react";

import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/contexts/auth-context";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { AlertReportRow, getAlertReport } from "@/services/opsService";

function indiaDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function minutes(value: number | null) {
  return value == null ? "—" : `${value} min`;
}

function ReportTable({ rows, label }: { rows: AlertReportRow[]; label: string }) {
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">No alerts in this range.</p>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{label}</TableHead>
          <TableHead className="text-right">Alerts</TableHead>
          <TableHead className="text-right">Acknowledged</TableHead>
          <TableHead className="text-right">Escalated</TableHead>
          <TableHead className="text-right">Reached management</TableHead>
          <TableHead className="text-right">Resolved by hand</TableHead>
          <TableHead className="text-right">Cleared by itself</TableHead>
          <TableHead className="text-right">Still open</TableHead>
          <TableHead className="text-right">Median to acknowledge</TableHead>
          <TableHead className="text-right">Median open</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={`${r.group_kind}:${r.owner_id ?? r.rule_code ?? "none"}`}>
            <TableCell className="font-medium">{r.group_kind === "owner" ? r.owner_name : r.rule_name}</TableCell>
            <TableCell className="text-right">{r.total}</TableCell>
            <TableCell className="text-right">{r.acknowledged}</TableCell>
            <TableCell className="text-right">{r.escalated}</TableCell>
            <TableCell className="text-right">{r.reached_management}</TableCell>
            <TableCell className="text-right">{r.resolved_by_hand}</TableCell>
            <TableCell className="text-right">{r.cleared_by_itself}</TableCell>
            <TableCell className="text-right">{r.still_open}</TableCell>
            <TableCell className="text-right">{minutes(r.median_ack_minutes)}</TableCell>
            <TableCell className="text-right">{minutes(r.median_open_minutes)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export default function OpsAlertReportPage() {
  const { userRole } = useAuth();
  const isAdmin = userRole === "admin" || userRole === "master_admin";
  const [from, setFrom] = useState(indiaDate(-6));
  const [to, setTo] = useState(indiaDate());
  const [includeShadow, setIncludeShadow] = useState(isAdmin);
  const report = useSimpleQuery(() => getAlertReport(from, to, includeShadow), [from, to, includeShadow]);

  const owners = (report.data || []).filter((r) => r.group_kind === "owner");
  const rules = (report.data || []).filter((r) => r.group_kind === "rule");

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle
            help="How many alerts each owner had, how fast they were picked up and how many had to escalate. A summary for each day is posted in Slack at 8 PM."
          >
            Alert report
          </PageTitle>
        </div>

        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1">
            <Label>From</Label>
            <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>To</Label>
            <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </div>
          {isAdmin && (
            <label className="flex items-center gap-2 pb-2 text-sm text-muted-foreground">
              <input type="checkbox" checked={includeShadow} onChange={(e) => setIncludeShadow(e.target.checked)} />
              Include shadow alerts
            </label>
          )}
        </div>

        {report.isLoading && !report.data ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : report.error ? (
          <p className="text-sm text-destructive">{report.error.message}</p>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle>By owner</CardTitle>
                <CardDescription>Owner is the person who owned the route when the alert opened.</CardDescription>
              </CardHeader>
              <CardContent><ReportTable rows={owners} label="Owner" /></CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>By rule</CardTitle>
                <CardDescription>Rules that fire often but clear by themselves may need more grace minutes.</CardDescription>
              </CardHeader>
              <CardContent><ReportTable rows={rules} label="Rule" /></CardContent>
            </Card>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
