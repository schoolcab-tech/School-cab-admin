import { useMemo, useState } from "react";
import { format } from "date-fns";
import { Loader2, UserCheck } from "lucide-react";
import { toast } from "sonner";

import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { OPS_ROLE_LABEL, RouteRow, assignRouteOwners, getOpsPeople, getRoutes } from "@/services/opsService";

const ALL = "all";
const NONE = "unassigned";
const routeKey = (r: RouteRow) => `${r.driver_id}:${r.school_id}`;

export default function RouteOwnersPage() {
  const [tick, setTick] = useState(0);
  const routes = useSimpleQuery(getRoutes, [tick]);
  const people = useSimpleQuery(getOpsPeople, [tick]);
  const [school, setSchool] = useState(ALL);
  const [ownerFilter, setOwnerFilter] = useState(ALL);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [assignTo, setAssignTo] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const owners = useMemo(() => (people.data || []).filter((p) => p.is_active && p.ops_role), [people.data]);
  const nameOf = useMemo(() => new Map((people.data || []).map((p) => [p.id, p.name])), [people.data]);
  const schools = useMemo(() => {
    const map = new Map<number, string>();
    for (const r of routes.data || []) map.set(r.school_id, r.school_name);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [routes.data]);

  const rows = (routes.data || []).filter((r) => {
    if (school !== ALL && String(r.school_id) !== school) return false;
    if (ownerFilter === NONE && r.owner_id) return false;
    if (ownerFilter !== ALL && ownerFilter !== NONE && r.owner_id !== ownerFilter) return false;
    const q = search.trim().toLowerCase();
    if (q && !`${r.driver_name} ${r.school_name}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const total = (routes.data || []).filter((r) => r.is_active).length;
  const owned = (routes.data || []).filter((r) => r.is_active && r.owner_id).length;
  const allChecked = rows.length > 0 && rows.every((r) => selected.has(routeKey(r)));

  const toggle = (r: RouteRow) => {
    const next = new Set(selected);
    if (next.has(routeKey(r))) next.delete(routeKey(r));
    else next.add(routeKey(r));
    setSelected(next);
  };

  const toggleAll = () => {
    const next = new Set(selected);
    if (allChecked) rows.forEach((r) => next.delete(routeKey(r)));
    else rows.forEach((r) => next.add(routeKey(r)));
    setSelected(next);
  };

  const assign = async () => {
    const chosen = (routes.data || []).filter((r) => selected.has(routeKey(r)));
    if (!chosen.length || !assignTo) return;
    setSaving(true);
    try {
      const changed = await assignRouteOwners(chosen.map((r) => ({ driver_id: r.driver_id, school_id: r.school_id })), assignTo, note);
      toast.success(`${changed} route(s) assigned to ${nameOf.get(assignTo)}`);
      setSelected(new Set());
      setNote("");
      setTick((t) => t + 1);
    } catch (e: any) {
      toast.error(e?.message || "Could not assign the routes");
    } finally {
      setSaving(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle
            help="A route is one driver at one school: every driver with students on a confirmed monthly booking there, or with an auto-trip schedule. Each route has one owner from the ops team, who is responsible for its cab, driver, students and alerts."
          >
            Route owners
          </PageTitle>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Card><CardContent className="pt-6"><div className="text-2xl font-bold">{total}</div><div className="text-xs text-muted-foreground">Active routes</div></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="text-2xl font-bold">{owned}</div><div className="text-xs text-muted-foreground">With an owner</div></CardContent></Card>
          <Card><CardContent className="pt-6"><div className={`text-2xl font-bold ${total - owned > 0 ? "text-amber-600" : ""}`}>{total - owned}</div><div className="text-xs text-muted-foreground">Without an owner</div></CardContent></Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Routes</CardTitle>
            <CardDescription>Tick routes, choose a person and press Assign. Moving a route keeps its history.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Input className="w-56" placeholder="Search driver or school" value={search} onChange={(e) => setSearch(e.target.value)} />
              <Select value={school} onValueChange={setSchool}>
                <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>All schools</SelectItem>
                  {schools.map(([id, name]) => <SelectItem key={id} value={String(id)}>{name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={ownerFilter} onValueChange={setOwnerFilter}>
                <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>All owners</SelectItem>
                  <SelectItem value={NONE}>Without an owner</SelectItem>
                  {owners.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 p-3">
              <span className="text-sm">{selected.size} selected</span>
              <Select value={assignTo} onValueChange={setAssignTo}>
                <SelectTrigger className="w-64"><SelectValue placeholder="Assign to…" /></SelectTrigger>
                <SelectContent>
                  {owners.map((p) => (
                    <SelectItem key={p.id} value={p.id}>{p.name} · {OPS_ROLE_LABEL[p.ops_role!]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input className="w-64" placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
              <Button onClick={assign} disabled={saving || !selected.size || !assignTo}>
                {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <UserCheck className="mr-2 h-4 w-4" />}
                Assign
              </Button>
              {owners.length === 0 && <span className="text-xs text-muted-foreground">Give people an ops role on the Ops Team page first.</span>}
            </div>

            {routes.isLoading ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : routes.error ? (
              <p className="text-sm text-destructive">{routes.error.message}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10"><Checkbox checked={allChecked} onCheckedChange={toggleAll} /></TableHead>
                    <TableHead>School</TableHead>
                    <TableHead>Driver</TableHead>
                    <TableHead>Students</TableHead>
                    <TableHead>Morning / evening</TableHead>
                    <TableHead>Owner</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={routeKey(r)} className={r.is_active ? "" : "opacity-50"}>
                      <TableCell><Checkbox checked={selected.has(routeKey(r))} onCheckedChange={() => toggle(r)} /></TableCell>
                      <TableCell>{r.school_name}</TableCell>
                      <TableCell>{r.driver_name}{!r.is_active && <Badge variant="outline" className="ml-2">Paused</Badge>}</TableCell>
                      <TableCell className="text-sm">{r.student_count}</TableCell>
                      <TableCell className="text-sm">{r.morning_start_time?.slice(0, 5) || "—"} / {r.evening_start_time?.slice(0, 5) || "—"}</TableCell>
                      <TableCell>
                        {r.owner_id ? (
                          <div>
                            <div className="font-medium">{nameOf.get(r.owner_id) || "Unknown"}</div>
                            {r.owner_since && <div className="text-xs text-muted-foreground">since {format(new Date(r.owner_since), "d MMM yyyy")}</div>}
                          </div>
                        ) : (
                          <Badge variant="outline" className="border-amber-300 text-amber-700">No owner</Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
