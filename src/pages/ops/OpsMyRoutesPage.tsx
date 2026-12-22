import { useMemo, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { Loader2, MapPin, Phone, RefreshCw } from "lucide-react";

import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { Link } from "react-router-dom";
import { MyRoute, getAlerts, getMyRoutes } from "@/services/opsService";

const ALL = "all";
// A driver whose phone has not reported in this long is shown as offline.
const OFFLINE_AFTER_MS = 10 * 60 * 1000;

function hhmm(value: string | null) {
  return value ? value.slice(0, 5) : "—";
}

function liveState(route: MyRoute): { label: string; variant: "default" | "secondary" | "outline" | "destructive" } {
  if (route.trip_session_id) {
    return { label: `${route.trip_type === "drop" ? "Evening" : "Morning"} trip ${route.trip_status || "running"}`, variant: "default" };
  }
  if (!route.last_seen_at) return { label: "No location yet", variant: "outline" };
  if (Date.now() - new Date(route.last_seen_at).getTime() > OFFLINE_AFTER_MS) return { label: "Offline", variant: "destructive" };
  return { label: "Online, no trip", variant: "secondary" };
}

export default function OpsMyRoutesPage() {
  const [tick, setTick] = useState(0);
  const routes = useSimpleQuery(getMyRoutes, [tick], { refetchInterval: 60000 });
  const alerts = useSimpleQuery(() => getAlerts(false, 2), [tick], { refetchInterval: 60000 });
  const alertCount = useMemo(() => {
    const map = new Map<string, number>();
    (alerts.data || [])
      .filter((a) => !a.is_shadow)
      .forEach((a) => map.set(`${a.driver_id}:${a.school_id}`, (map.get(`${a.driver_id}:${a.school_id}`) || 0) + 1));
    return map;
  }, [alerts.data]);
  const [owner, setOwner] = useState(ALL);
  const [search, setSearch] = useState("");

  const owners = useMemo(() => {
    const map = new Map<string, string>();
    (routes.data || []).forEach((r) => map.set(r.owner_id, r.owner_name));
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [routes.data]);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (routes.data || []).filter((r) => {
      if (owner !== ALL && r.owner_id !== owner) return false;
      if (!q) return true;
      return [r.driver_name, r.school_name, r.cab_number, r.driver_phone]
        .some((v) => (v || "").toLowerCase().includes(q));
    });
  }, [routes.data, owner, search]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <PageTitle
              help="The routes you own, plus your team's routes and any you are covering. Refreshes every minute."
            >
              My routes
            </PageTitle>
          </div>
          <Button variant="outline" onClick={() => setTick((t) => t + 1)}>
            <RefreshCw className="mr-2 h-4 w-4" /> Refresh
          </Button>
        </div>

        <div className="flex flex-wrap gap-3">
          <Input className="w-64" placeholder="Search driver, school or cab" value={search} onChange={(e) => setSearch(e.target.value)} />
          {owners.length > 1 && (
            <Select value={owner} onValueChange={setOwner}>
              <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All owners</SelectItem>
                {owners.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
        </div>

        {routes.isLoading && !routes.data ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : routes.error ? (
          <p className="text-sm text-destructive">{routes.error.message}</p>
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {(routes.data || []).length === 0 ? "No routes are assigned to you yet. Ask the master admin to assign them on Route Owners." : "No routes match."}
          </p>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {list.map((r) => {
              const state = liveState(r);
              return (
                <Card key={`${r.driver_id}:${r.school_id}`} className={r.schedule_active ? "" : "opacity-60"}>
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <CardTitle className="text-base">{r.driver_name || `Driver ${r.driver_id}`}</CardTitle>
                        <p className="text-sm text-muted-foreground">{r.school_name || `School ${r.school_id}`}{r.cab_number ? ` · ${r.cab_number}` : ""}</p>
                      </div>
                      <Badge variant={state.variant}>{state.label}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                      <span>Morning {hhmm(r.morning_start_time)}</span>
                      <span>Evening {hhmm(r.evening_start_time)}</span>
                      {!r.schedule_active && <span>Schedule paused</span>}
                    </div>
                    {r.trip_session_id && (
                      <div>
                        Picked up {r.picked_up_count ?? 0} of {r.total_students ?? 0}, dropped {r.dropped_count ?? 0}
                      </div>
                    )}
                    <div className="text-muted-foreground">
                      {r.last_seen_at ? `Last seen ${formatDistanceToNow(new Date(r.last_seen_at), { addSuffix: true })}` : "Location not reported"}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {r.driver_phone && (
                        <Button asChild size="sm" variant="outline">
                          <a href={`tel:${r.driver_phone}`}><Phone className="mr-1 h-4 w-4" /> Call driver</a>
                        </Button>
                      )}
                      {r.latitude != null && r.longitude != null && (
                        <Button asChild size="sm" variant="outline">
                          <a href={`https://www.google.com/maps?q=${r.latitude},${r.longitude}`} target="_blank" rel="noreferrer">
                            <MapPin className="mr-1 h-4 w-4" /> Map
                          </a>
                        </Button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2 border-t pt-2 text-xs text-muted-foreground">
                      <span>Owner: {r.owner_name}</span>
                      {r.covering && <Badge variant="outline">Covering</Badge>}
                      <Link to="/ops/alerts" className="ml-auto">
                        {alertCount.get(`${r.driver_id}:${r.school_id}`) ? (
                          <Badge variant="destructive">{alertCount.get(`${r.driver_id}:${r.school_id}`)} open alerts</Badge>
                        ) : (
                          <span>No open alerts</span>
                        )}
                      </Link>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
