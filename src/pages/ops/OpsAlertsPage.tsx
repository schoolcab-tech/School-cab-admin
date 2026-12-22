import { useEffect, useMemo, useState } from "react";
import { format, formatDistanceToNow } from "date-fns";
import { Check, CheckCheck, History, Loader2, MapPin, Phone, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/contexts/auth-context";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import {
  AlertRuleMode,
  OpsAlert,
  OpsAlertRule,
  getAlertHistory,
  getAlertRules,
  getAlerts,
  updateAlert,
  updateAlertRule,
} from "@/services/opsService";

const LEVEL_LABEL: Record<number, string> = { 1: "L1 · Owner", 2: "L2 · Manager", 3: "L3 · Management" };
const MODE_LABEL: Record<AlertRuleMode, string> = { off: "Off", shadow: "Shadow (admins only)", live: "Live" };
const EVENT_LABEL: Record<string, string> = {
  opened: "Opened",
  escalated: "Escalated",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
  cleared: "Cleared by itself",
  notified: "Notified",
};

function levelVariant(level: number): "secondary" | "default" | "destructive" {
  return level >= 3 ? "destructive" : level === 2 ? "default" : "secondary";
}

export default function OpsAlertsPage() {
  const { userRole } = useAuth();
  const isAdmin = userRole === "admin" || userRole === "master_admin";
  const [tick, setTick] = useState(0);
  const [showResolved, setShowResolved] = useState(false);
  const [showShadow, setShowShadow] = useState(true);
  const alerts = useSimpleQuery(() => getAlerts(showResolved, 7), [tick, showResolved], { refetchInterval: 60000 });
  const [resolving, setResolving] = useState<OpsAlert | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [historyFor, setHistoryFor] = useState<OpsAlert | null>(null);
  const history = useSimpleQuery(
    () => (historyFor ? getAlertHistory(historyFor.id) : Promise.resolve([])),
    [historyFor?.id]
  );

  const list = useMemo(
    () => (alerts.data || []).filter((a) => showShadow || !a.is_shadow),
    [alerts.data, showShadow]
  );
  const openCount = (alerts.data || []).filter((a) => a.status !== "resolved" && !a.is_shadow).length;

  const acknowledge = async (a: OpsAlert) => {
    try {
      await updateAlert(a.id, "acknowledge");
      toast.success("Acknowledged. It will not escalate further.");
      setTick((t) => t + 1);
    } catch (e: any) {
      toast.error(e?.message || "Could not acknowledge");
    }
  };

  const resolve = async () => {
    if (!resolving) return;
    setBusy(true);
    try {
      await updateAlert(resolving.id, "resolve", note);
      toast.success("Resolved");
      setResolving(null);
      setNote("");
      setTick((t) => t + 1);
    } catch (e: any) {
      toast.error(e?.message || "Could not resolve");
    } finally {
      setBusy(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <PageTitle
              help="Checked every 5 minutes. An alert not acknowledged after 3 checks moves to the owner's manager, then to management. It closes by itself once the problem is gone."
            >
              Ops alerts
            </PageTitle>
          </div>
          <div className="flex items-center gap-3">
            <Badge variant={openCount ? "destructive" : "secondary"}>{openCount} open</Badge>
            <Button variant="outline" onClick={() => setTick((t) => t + 1)}>
              <RefreshCw className="mr-2 h-4 w-4" /> Refresh
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />
            Show resolved (last 7 days)
          </label>
          {isAdmin && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={showShadow} onChange={(e) => setShowShadow(e.target.checked)} />
              Show shadow alerts
            </label>
          )}
        </div>

        {alerts.isLoading && !alerts.data ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : alerts.error ? (
          <p className="text-sm text-destructive">{alerts.error.message}</p>
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">No alerts right now.</p>
        ) : (
          <div className="space-y-3">
            {list.map((a) => {
              const d = a.details || {};
              return (
                <Card key={a.id} className={a.status === "resolved" ? "opacity-60" : ""}>
                  <CardContent className="flex flex-wrap items-start justify-between gap-4 pt-6">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{a.title}</span>
                        <Badge variant={levelVariant(a.level)}>{LEVEL_LABEL[a.level]}</Badge>
                        {a.is_shadow && <Badge variant="outline">Shadow</Badge>}
                        {a.status === "acknowledged" && <Badge variant="secondary">Acknowledged</Badge>}
                        {a.status === "resolved" && <Badge variant="secondary">Resolved</Badge>}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {a.rule_name} · opened {formatDistanceToNow(new Date(a.opened_at), { addSuffix: true })}
                        {d.cab_number ? ` · ${d.cab_number}` : ""}
                        {d.distance_m ? ` · ${d.distance_m} m outside` : ""}
                        {d.scheduled_at ? ` · due ${format(new Date(d.scheduled_at), "HH:mm")}` : ""}
                        {d.minutes_silent ? ` · silent ${d.minutes_silent} min` : ""}
                        {d.parent_phone ? ` · parent ${d.parent_phone}` : ""}
                      </div>
                      <div className="text-sm">
                        Owner: {a.owner_name || "No owner"} · With: {a.assignee_name || (a.owner_id ? "Management" : "Unassigned")}
                      </div>
                      {a.resolution && <div className="text-sm text-muted-foreground">Resolution: {a.resolution}</div>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {d.driver_phone && (
                        <Button asChild size="sm" variant="outline">
                          <a href={`tel:${d.driver_phone}`}><Phone className="mr-1 h-4 w-4" /> Call</a>
                        </Button>
                      )}
                      {d.latitude != null && d.longitude != null && (
                        <Button asChild size="sm" variant="outline">
                          <a href={`https://www.google.com/maps?q=${d.latitude},${d.longitude}`} target="_blank" rel="noreferrer">
                            <MapPin className="mr-1 h-4 w-4" /> Map
                          </a>
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => setHistoryFor(a)}>
                        <History className="mr-1 h-4 w-4" /> History
                      </Button>
                      {a.status === "open" && (
                        <Button size="sm" variant="outline" onClick={() => acknowledge(a)}>
                          <Check className="mr-1 h-4 w-4" /> Acknowledge
                        </Button>
                      )}
                      {a.status !== "resolved" && (
                        <Button size="sm" onClick={() => { setResolving(a); setNote(""); }}>
                          <CheckCheck className="mr-1 h-4 w-4" /> Resolve
                        </Button>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        {isAdmin && <RuleMaster />}
      </div>

      <Dialog open={!!resolving} onOpenChange={(open) => { if (!open) setResolving(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Resolve alert</DialogTitle>
            <DialogDescription>{resolving?.title}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label>What was done</Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: driver was stuck in traffic, trip started 08:25" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResolving(null)}>Cancel</Button>
            <Button onClick={resolve} disabled={busy || !note.trim()}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Resolve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!historyFor} onOpenChange={(open) => { if (!open) setHistoryFor(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>History</DialogTitle>
            <DialogDescription>{historyFor?.title}</DialogDescription>
          </DialogHeader>
          {history.isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin" />
          ) : (
            <ul className="space-y-2 text-sm">
              {(history.data || []).map((e, i) => (
                <li key={i}>
                  <span className="font-medium">{EVENT_LABEL[e.event] || e.event}</span>
                  {e.level ? ` · L${e.level}` : ""}
                  {e.assignee_name ? ` · ${e.assignee_name}` : ""}
                  <span className="text-muted-foreground"> · {format(new Date(e.created_at), "d MMM, HH:mm")}</span>
                  {e.note && <div className="text-muted-foreground">{e.note}</div>}
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}

function RuleMaster() {
  const [tick, setTick] = useState(0);
  const rules = useSimpleQuery(getAlertRules, [tick]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Alert rules</CardTitle>
        <CardDescription>
          Shadow records alerts for admins only, so you can check they are right before the ops team is chased. Live sends them to route owners.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {rules.isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin" />
        ) : rules.error ? (
          <p className="text-sm text-destructive">{rules.error.message}</p>
        ) : (
          (rules.data || []).map((r) => <RuleRow key={r.code} rule={r} onSaved={() => setTick((t) => t + 1)} />)
        )}
      </CardContent>
    </Card>
  );
}

// Friendly labels for the number settings a rule can have.
const PARAM_LABEL: Record<string, string> = {
  grace_minutes: "Grace minutes",
  watch_minutes: "Watch for (min)",
  lookback_hours: "Look back (hours)",
  running_minutes: "Running too long (min)",
  silent_minutes: "Silent for (min)",
  halt_minutes: "Stopped for (min)",
  moved_m: "Counts as moved (m)",
  stop_radius_m: "Stop radius (m)",
  hours_after: "Hours after start",
};

function RuleRow({ rule, onSaved }: { rule: OpsAlertRule; onSaved: () => void }) {
  const numberKeys = Object.keys(rule.params || {}).filter((k) => typeof rule.params[k] === "number");
  const [mode, setMode] = useState<AlertRuleMode>(rule.mode);
  const [checks, setChecks] = useState(String(rule.escalate_after_checks));
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setMode(rule.mode);
    setChecks(String(rule.escalate_after_checks));
    setValues(Object.fromEntries(Object.keys(rule.params || {})
      .filter((k) => typeof rule.params[k] === "number")
      .map((k) => [k, String(rule.params[k])])));
  }, [rule]);

  const save = async () => {
    const n = Number(checks);
    if (!Number.isInteger(n) || n < 1 || n > 50) return toast.error("Checks before escalating must be 1 to 50");
    const params: Record<string, any> = { ...rule.params };
    for (const key of numberKeys) {
      const v = Number(values[key]);
      if (!Number.isInteger(v) || v < 0 || v > 10000) return toast.error(`${PARAM_LABEL[key] || key} must be a whole number`);
      params[key] = v;
    }
    setSaving(true);
    try {
      await updateAlertRule(rule.code, { mode, escalate_after_checks: n, params });
      toast.success(`${rule.name} saved`);
      onSaved();
    } catch (e: any) {
      toast.error(e?.message || "Could not save the rule");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 rounded-md border p-4">
      <div>
        <div className="font-medium">
          {rule.name} <span className="text-xs text-muted-foreground">{rule.code}</span>
          {rule.first_level === 2 && <Badge variant="outline" className="ml-2">Starts with the manager</Badge>}
          {!rule.auto_resolve && <Badge variant="outline" className="ml-2">Closed by hand only</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">{rule.description}</p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label>Mode</Label>
          <Select value={mode} onValueChange={(v) => setMode(v as AlertRuleMode)}>
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              {(Object.keys(MODE_LABEL) as AlertRuleMode[]).map((m) => <SelectItem key={m} value={m}>{MODE_LABEL[m]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Checks before escalating</Label>
          <Input className="w-24" type="number" min={1} max={50} value={checks} onChange={(e) => setChecks(e.target.value)} />
        </div>
        {numberKeys.map((key) => (
          <div key={key} className="space-y-1">
            <Label>{PARAM_LABEL[key] || key}</Label>
            <Input className="w-28" type="number" min={0} value={values[key] ?? ""} onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
          </div>
        ))}
        <Button onClick={save} disabled={saving}>{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save</Button>
      </div>
    </div>
  );
}
