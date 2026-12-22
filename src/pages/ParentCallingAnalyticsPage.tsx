import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import {
  CALL_TYPE_OPTIONS,
  RANGE_OPTIONS,
  getCallingAnalyticsData,
  istDayKey,
  istHour,
  type AnalyticsCall,
  type CallType,
  type RangeKey,
} from "@/services/parentCallingAnalyticsService";
import { format } from "date-fns";
import { Loader2, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

const PRIMARY = "hsl(var(--primary))";
const MUTED = "hsl(var(--muted-foreground))";

const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
const yes = (v: unknown) => v === true || (typeof v === "string" && /^(yes|true)$/i.test(v.trim()));
const fmtDuration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s` : `${Math.round(sec)}s`);

// One label per call, for the outcome chart.
function callOutcome(call: AnalyticsCall): string {
  if (call.connectivity_status === "busy") return "Busy";
  if (call.connectivity_status === "no_answer") return "No answer";
  if (call.connectivity_status !== "connected") return "Didn't go through";
  if (call.outcome_tag === "do_not_call") return "Do not call";
  if (!call.conversation) return "Voicemail / silent";
  switch (call.outcome_tag) {
    case "hot_link_sent":
      return "Hot";
    case "warm":
      return "Warm";
    case "cold":
      return "Cold / said no";
    case "callback":
      return "Call later";
    case "human_callback":
      return "Wants a person";
    case "invalid":
      return "Hung up early";
    case "not_serviceable":
      return "Not serviceable";
    default:
      return "Talked, no decision";
  }
}

// Why a parent needs a person to call them, from their latest call; null if they don't.
function humanReason(call: AnalyticsCall, leadPaid: boolean): string | null {
  if (leadPaid) return null;
  if (yes(call.payment_claimed)) return "Says paid — verify";
  if (call.outcome_tag === "human_callback" || yes(call.needs_human)) return "Wants a person";
  if (call.callback_time || call.outcome_tag === "callback") return `Call later${call.callback_time ? `: ${call.callback_time}` : ""}`;
  if (call.outcome_tag === "hot_link_sent" && call.conversation) return "Will pay / hot";
  return null;
}

function Kpi({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value}</div>
        {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
      </CardContent>
    </Card>
  );
}

export default function ParentCallingAnalyticsPage() {
  const [range, setRange] = useState<RangeKey>("7d");
  const [callType, setCallType] = useState<CallType>("all");
  const { data, isLoading, error, refetch } = useSimpleQuery(
    () => getCallingAnalyticsData(range),
    [range],
    { requestTimeout: 60000 },
  );

  const stats = useMemo(() => {
    if (!data) return null;
    const calls = data.calls.filter((c) => callType === "all" || c.callType === callType);
    const leadByPhone = new Map(data.leads.map((l) => [l.phone, l]));
    const inRange = (iso: string | null) =>
      !!iso && (!data.from || Date.parse(iso) >= data.from.getTime()) && (!data.to || Date.parse(iso) < data.to.getTime());

    const phones = new Set(calls.map((c) => c.phone).filter(Boolean) as string[]);
    const connected = calls.filter((c) => c.connectivity_status === "connected");
    const conversations = calls.filter((c) => c.conversation);
    const phonesWhere = (pred: (c: AnalyticsCall) => boolean) =>
      new Set(calls.filter(pred).map((c) => c.phone).filter(Boolean) as string[]);
    const connectedPhones = phonesWhere((c) => c.connectivity_status === "connected");
    const conversationPhones = phonesWhere((c) => c.conversation);
    const hotPhones = phonesWhere((c) => c.outcome_tag === "hot_link_sent");
    const saysPaidPhones = phonesWhere((c) => yes(c.payment_claimed));
    const dncPhones = phonesWhere((c) => c.outcome_tag === "do_not_call");
    for (const p of phones) if (leadByPhone.get(p)?.lead_status === "do_not_call") dncPhones.add(p);
    const notInterested = [...phones].filter((p) => leadByPhone.get(p)?.lead_status === "not_interested").length;
    const linksSent = data.leads.filter((l) => inRange(l.link_sent_at)).length;
    const paidInRange = data.leads.filter((l) => l.payment_status === "paid" && inRange(l.payment_marked_at)).length;
    const paidOfCalled = [...phones].filter((p) => leadByPhone.get(p)?.payment_status === "paid").length;
    const talkSec = connected.reduce((n, c) => n + (c.duration_sec ?? 0), 0);

    // Per day: calls and connect rate.
    const days = new Map<string, { calls: number; connected: number; conversations: number }>();
    for (const c of calls) {
      const d = days.get(istDayKey(c.created_at)) ?? { calls: 0, connected: 0, conversations: 0 };
      d.calls++;
      if (c.connectivity_status === "connected") d.connected++;
      if (c.conversation) d.conversations++;
      days.set(istDayKey(c.created_at), d);
    }
    const perDay = [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, d]) => ({
        day: format(new Date(`${day}T00:00:00`), "dd MMM"),
        Calls: d.calls,
        Conversations: d.conversations,
        "Connect %": pct(d.connected, d.calls),
      }));

    // Outcomes per call.
    const outcomeCounts = new Map<string, number>();
    for (const c of calls) outcomeCounts.set(callOutcome(c), (outcomeCounts.get(callOutcome(c)) ?? 0) + 1);
    const outcomes = [...outcomeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, value]) => ({ name, Calls: value, share: `${pct(value, calls.length)}%` }));

    // Pickup rate by hour of the day (India time).
    const hours = new Map<number, { calls: number; connected: number }>();
    for (const c of calls) {
      const h = hours.get(istHour(c.created_at)) ?? { calls: 0, connected: 0 };
      h.calls++;
      if (c.connectivity_status === "connected") h.connected++;
      hours.set(istHour(c.created_at), h);
    }
    const byHour = [...hours.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([h, v]) => ({
        hour: `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? "am" : "pm"}`,
        "Pickup %": pct(v.connected, v.calls),
        Calls: v.calls,
      }));

    // Funnel, counted in parents.
    const funnel = [
      { step: "Called", Parents: phones.size },
      { step: "Picked up", Parents: connectedPhones.size },
      { step: "Talked", Parents: conversationPhones.size },
      { step: "Hot / link agreed", Parents: hotPhones.size },
      { step: "Paid", Parents: paidOfCalled },
    ];

    // How many times each parent was called.
    const perParent = new Map<string, number>();
    for (const c of calls) if (c.phone) perParent.set(c.phone, (perParent.get(c.phone) ?? 0) + 1);
    const buckets = [
      { label: "1", test: (n: number) => n === 1 },
      { label: "2", test: (n: number) => n === 2 },
      { label: "3", test: (n: number) => n === 3 },
      { label: "4–5", test: (n: number) => n >= 4 && n <= 5 },
      { label: "6–9", test: (n: number) => n >= 6 && n <= 9 },
      { label: "10+", test: (n: number) => n >= 10 },
    ];
    const attempts = buckets.map((b) => ({
      calls: b.label,
      Parents: [...perParent.values()].filter(b.test).length,
    }));

    // Parents whose latest call in the range needs a person.
    const latest = new Map<string, AnalyticsCall>();
    for (const c of calls) if (c.phone) latest.set(c.phone, c); // calls are oldest first
    const needsHuman = [...latest.values()]
      .map((c) => {
        const lead = leadByPhone.get(c.phone!);
        if (lead?.lead_status === "do_not_call" || lead?.outcome_tag === "do_not_call") return null;
        const reason = humanReason(c, lead?.payment_status === "paid");
        return reason ? { call: c, reason, name: lead?.parent_name ?? c.parent_name } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b!.call.created_at.localeCompare(a!.call.created_at)) as {
      call: AnalyticsCall;
      reason: string;
      name: string | null;
    }[];

    return {
      total: calls.length,
      parents: phones.size,
      connectedPct: pct(connected.length, calls.length),
      connected: connected.length,
      conversations: conversations.length,
      avgTalk: connected.length ? talkSec / connected.length : 0,
      talkMinutes: Math.round(talkSec / 60),
      hot: hotPhones.size,
      linksSent,
      saysPaid: saysPaidPhones.size,
      paid: paidInRange,
      notInterested,
      dnc: dncPhones.size,
      perDay,
      outcomes,
      byHour,
      funnel,
      attempts,
      needsHuman,
    };
  }, [data, callType]);

  const rangeLabel = RANGE_OPTIONS.find((r) => r.value === range)?.label ?? "";

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <PageTitle>Calling analytics</PageTitle>
            <p className="text-sm text-muted-foreground">
              How the parent calls went. Days are India time.{" "}
              <Link to="/parent-calling" className="text-primary hover:underline">
                Open the calls list
              </Link>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap gap-1 rounded-md border p-1">
              {RANGE_OPTIONS.map((r) => (
                <Button
                  key={r.value}
                  size="sm"
                  variant={range === r.value ? "default" : "ghost"}
                  onClick={() => setRange(r.value)}
                >
                  {r.label}
                </Button>
              ))}
            </div>
            <Select value={callType} onValueChange={(v) => setCallType(v as CallType)}>
              <SelectTrigger className="w-[190px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CALL_TYPE_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" size="icon" onClick={() => refetch()} title="Refresh">
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {isLoading || (!stats && !error) ? (
          <div className="flex justify-center py-16">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
          </div>
        ) : error ? (
          <p className="text-center py-10 text-destructive">Could not load the calls. {error.message}</p>
        ) : stats && stats.total === 0 ? (
          <p className="text-center py-10 text-muted-foreground">No calls in {rangeLabel.toLowerCase()}.</p>
        ) : stats ? (
          <>
            <div className="grid gap-4 grid-cols-2 md:grid-cols-4 xl:grid-cols-6">
              <Kpi label="Calls placed" value={stats.total} hint={`${stats.parents} parents`} />
              <Kpi label="Picked up" value={`${stats.connectedPct}%`} hint={`${stats.connected} calls`} />
              <Kpi label="Real conversations" value={stats.conversations} hint="Parent spoke; no voicemail" />
              <Kpi
                label="Avg talk time"
                value={fmtDuration(stats.avgTalk)}
                hint={`${stats.talkMinutes} min in total`}
              />
              <Kpi label="Hot leads" value={stats.hot} hint="Parents tagged hot" />
              <Kpi label="Links sent" value={stats.linksSent} hint="Payment links in this period" />
              <Kpi label="Says paid" value={stats.saysPaid} hint="Verify in Razorpay" />
              <Kpi label="Paid" value={stats.paid} hint="Marked paid in this period" />
              <Kpi label="Not interested" value={stats.notInterested} />
              <Kpi label="Do not call" value={stats.dnc} />
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Calls per day</CardTitle>
              </CardHeader>
              <CardContent>
                <ResponsiveContainer width="100%" height={300}>
                  <ComposedChart data={stats.perDay}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="day" fontSize={12} />
                    <YAxis yAxisId="left" fontSize={12} allowDecimals={false} />
                    <YAxis yAxisId="right" orientation="right" fontSize={12} unit="%" domain={[0, 100]} />
                    <Tooltip />
                    <Bar yAxisId="left" dataKey="Calls" fill={MUTED} fillOpacity={0.35} />
                    <Bar yAxisId="left" dataKey="Conversations" fill={PRIMARY} />
                    <Line yAxisId="right" dataKey="Connect %" stroke="#f59e0b" strokeWidth={2} dot={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>

            <div className="grid gap-6 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle>What happened on each call</CardTitle>
                </CardHeader>
                <CardContent>
                  <ResponsiveContainer width="100%" height={Math.max(240, stats.outcomes.length * 30)}>
                    <BarChart data={stats.outcomes} layout="vertical" margin={{ left: 40 }}>
                      <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                      <XAxis type="number" fontSize={12} allowDecimals={false} />
                      <YAxis type="category" dataKey="name" fontSize={12} width={130} />
                      <Tooltip formatter={(v: number, _n, item: any) => [`${v} (${item.payload.share})`, "Calls"]} />
                      <Bar dataKey="Calls" fill={PRIMARY} />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>From called to paid (parents)</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {stats.funnel.map((f) => (
                    <div key={f.step}>
                      <div className="flex justify-between text-sm">
                        <span>{f.step}</span>
                        <span className="font-medium">
                          {f.Parents}{" "}
                          <span className="text-muted-foreground">({pct(f.Parents, stats.funnel[0].Parents)}%)</span>
                        </span>
                      </div>
                      <div className="h-3 rounded bg-muted mt-1">
                        <div
                          className="h-3 rounded bg-primary"
                          style={{ width: `${pct(f.Parents, stats.funnel[0].Parents)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                  <p className="text-xs text-muted-foreground pt-2">
                    Paid counts parents called in this period whose payment is marked done.
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Pickup rate by hour</CardTitle>
                </CardHeader>
                <CardContent>
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={stats.byHour}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="hour" fontSize={12} />
                      <YAxis fontSize={12} unit="%" domain={[0, 100]} />
                      <Tooltip
                        formatter={(v: number, _n, item: any) => [`${v}% of ${item.payload.Calls} calls`, "Picked up"]}
                      />
                      <Bar dataKey="Pickup %" fill={PRIMARY} />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Calls per parent</CardTitle>
                </CardHeader>
                <CardContent>
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={stats.attempts}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="calls" fontSize={12} />
                      <YAxis fontSize={12} allowDecimals={false} />
                      <Tooltip formatter={(v: number) => [v, "Parents"]} labelFormatter={(l) => `${l} call(s)`} />
                      <Bar dataKey="Parents" fill={PRIMARY} />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Parents who need a person to call ({stats.needsHuman.length})</CardTitle>
              </CardHeader>
              <CardContent>
                {stats.needsHuman.length === 0 ? (
                  <p className="text-muted-foreground text-sm">Nobody in this period.</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Parent</TableHead>
                        <TableHead>Phone</TableHead>
                        <TableHead>Why</TableHead>
                        <TableHead>Last call</TableHead>
                        <TableHead>Summary</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {stats.needsHuman.map(({ call, reason, name }) => (
                        <TableRow key={call.phone}>
                          <TableCell>{name ?? "—"}</TableCell>
                          <TableCell className="whitespace-nowrap">{call.phone}</TableCell>
                          <TableCell className="whitespace-nowrap">{reason}</TableCell>
                          <TableCell className="whitespace-nowrap">
                            {format(new Date(call.created_at), "dd MMM, h:mm a")}
                          </TableCell>
                          <TableCell className="max-w-md text-sm text-muted-foreground">
                            {call.call_summary ?? "—"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
