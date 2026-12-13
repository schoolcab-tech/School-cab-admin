import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Circle, MapContainer, Marker, Popup, TileLayer, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { format } from "date-fns";
import { Loader2, MapPinOff, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { DashboardLayout } from "@/components/DashboardLayout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import {
  GEOFENCE_RADIUS_MAX_M,
  GEOFENCE_RADIUS_MIN_M,
  acknowledgeGeofenceAlerts,
  deleteGeofence,
  formatDistance,
  getGeofenceAlerts,
  getGeofenceSchools,
  getGeofences,
  googleMapsLink,
  saveGeofence,
  setGeofenceActive,
  type GeofenceSchool,
  type TripGeofence,
  type TripGeofenceAlert,
} from "@/services/geofenceService";

const DEFAULT_CENTER: [number, number] = [28.6139, 77.209];
const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const ALL_SCHOOLS = "all";

const centerIcon = new L.DivIcon({
  className: "leaflet-custom-marker",
  html: `<div style="width:18px;height:18px;border-radius:50%;background:#2563eb;border:3px solid white;box-shadow:0 1px 4px rgba(0,0,0,.4);"></div>`,
  iconSize: [18, 18],
  iconAnchor: [9, 9],
});

const alertIcon = new L.DivIcon({
  className: "leaflet-custom-marker",
  html: `<div style="width:16px;height:16px;border-radius:50%;background:#dc2626;border:2px solid white;box-shadow:0 1px 4px rgba(0,0,0,.4);"></div>`,
  iconSize: [16, 16],
  iconAnchor: [8, 8],
});

type FormState = {
  name: string;
  latitude: string;
  longitude: string;
  radius_m: number;
  school: string;
  is_active: boolean;
};

const emptyForm = (center?: [number, number]): FormState => ({
  name: "",
  latitude: center ? center[0].toFixed(6) : "",
  longitude: center ? center[1].toFixed(6) : "",
  radius_m: 500,
  school: ALL_SCHOOLS,
  is_active: true,
});

const formFromFence = (fence: TripGeofence): FormState => ({
  name: fence.name,
  latitude: fence.center_latitude.toFixed(6),
  longitude: fence.center_longitude.toFixed(6),
  radius_m: fence.radius_m,
  school: fence.school_id != null ? String(fence.school_id) : ALL_SCHOOLS,
  is_active: fence.is_active,
});

/* ── Map helpers ─────────────────────────────────────────────────── */

function FitCircles({ fences, trigger }: { fences: TripGeofence[]; trigger: string }) {
  const map = useMap();
  useEffect(() => {
    if (fences.length === 0) return;
    let bounds: L.LatLngBounds | null = null;
    for (const f of fences) {
      const b = L.latLng(f.center_latitude, f.center_longitude).toBounds(f.radius_m * 2);
      bounds = bounds ? bounds.extend(b) : b;
    }
    if (bounds) map.fitBounds(bounds, { padding: [24, 24] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trigger]);
  return null;
}

function EditorMapEvents({ onPick }: { onPick: (lat: number, lng: number) => void }) {
  const map = useMap();
  useEffect(() => {
    // Leaflet inside a dialog measures 0x0 on first paint.
    const t = setTimeout(() => map.invalidateSize(), 150);
    return () => clearTimeout(t);
  }, [map]);
  useMapEvents({
    click(e) {
      onPick(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
}

function Recenter({ center, radius, trigger }: { center: [number, number]; radius: number; trigger: number }) {
  const map = useMap();
  useEffect(() => {
    map.fitBounds(L.latLng(center[0], center[1]).toBounds(radius * 2.4));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trigger]);
  return null;
}

/* ── Page ────────────────────────────────────────────────────────── */

export default function GeofencesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "alerts" ? "alerts" : "geofences";

  const fencesQuery = useSimpleQuery(getGeofences, []);
  const alertsQuery = useSimpleQuery(() => getGeofenceAlerts({ limit: 200 }), [], {
    refetchInterval: 30000,
  });
  const { data: schoolsData } = useSimpleQuery(getGeofenceSchools, []);
  const schools = useMemo<GeofenceSchool[]>(
    () => (Array.isArray(schoolsData) ? schoolsData : []),
    [schoolsData]
  );

  const fences = fencesQuery.data ?? [];
  const alerts = alertsQuery.data ?? [];
  const openAlertCount = alerts.filter((a) => !a.acknowledged_at).length;

  const schoolNames = useMemo(() => {
    const map = new Map<number, string>();
    for (const s of schools) map.set(s.school_id, s.name);
    return map;
  }, [schools]);

  const [editing, setEditing] = useState<TripGeofence | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [deleting, setDeleting] = useState<TripGeofence | null>(null);

  const openNew = () => {
    setEditing(null);
    setEditorOpen(true);
  };
  const openEdit = (fence: TripGeofence) => {
    setEditing(fence);
    setEditorOpen(true);
  };

  const toggleActive = async (fence: TripGeofence, value: boolean) => {
    try {
      await setGeofenceActive(fence.geofence_id, value);
      toast.success(value ? `${fence.name} is on` : `${fence.name} is paused`);
      fencesQuery.refetch();
    } catch (err: any) {
      toast.error(err?.message || "Could not update the geofence");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    try {
      await deleteGeofence(deleting.geofence_id);
      toast.success(`Deleted ${deleting.name}`);
      setDeleting(null);
      fencesQuery.refetch();
    } catch (err: any) {
      toast.error(err?.message || "Could not delete the geofence");
    }
  };

  const acknowledge = async (ids: number[]) => {
    try {
      await acknowledgeGeofenceAlerts(ids);
      alertsQuery.refetch();
    } catch (err: any) {
      toast.error(err?.message || "Could not acknowledge");
    }
  };

  const tablesMissing =
    fencesQuery.error && /trip_geofences|relation|schema cache/i.test(fencesQuery.error.message);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
              <MapPinOff className="h-7 w-7" />
              Geofences
            </h1>
            <p className="text-muted-foreground">
              Draw a circle. When a cab on an active pickup or drop trip goes outside it, an
              alert appears in the admin panel.
            </p>
          </div>
          <Button onClick={openNew} disabled={!!tablesMissing}>
            <Plus className="mr-2 h-4 w-4" />
            New geofence
          </Button>
        </div>

        {tablesMissing && (
          <Card className="border-destructive">
            <CardContent className="pt-6 text-sm">
              The geofence tables are not in the database yet. Apply the migration{" "}
              <code>20261213130000_trip_geofence_exit_alerts.sql</code> and reload this page.
            </CardContent>
          </Card>
        )}

        <Tabs
          value={tab}
          onValueChange={(value) => setSearchParams(value === "alerts" ? { tab: "alerts" } : {})}
        >
          <TabsList>
            <TabsTrigger value="geofences">Geofences ({fences.length})</TabsTrigger>
            <TabsTrigger value="alerts">
              Alerts
              {openAlertCount > 0 && (
                <Badge variant="destructive" className="ml-2 h-5 px-1.5">
                  {openAlertCount}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="geofences" className="space-y-4">
            <div className="grid gap-4 lg:grid-cols-5">
              <Card className="lg:col-span-2">
                <CardHeader>
                  <CardTitle className="text-base">Configured geofences</CardTitle>
                  <CardDescription>
                    Only active geofences are checked. A school-specific geofence only checks
                    that school's trips.
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-0">
                  {fencesQuery.isLoading && !fencesQuery.data ? (
                    <div className="flex justify-center py-10">
                      <Loader2 className="h-5 w-5 animate-spin" />
                    </div>
                  ) : fences.length === 0 ? (
                    <p className="px-6 pb-6 text-sm text-muted-foreground">
                      No geofences yet. Add one to start getting exit alerts.
                    </p>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Name</TableHead>
                          <TableHead>Radius</TableHead>
                          <TableHead>On</TableHead>
                          <TableHead className="w-20" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {fences.map((fence) => (
                          <TableRow key={fence.geofence_id}>
                            <TableCell>
                              <div className="font-medium">{fence.name}</div>
                              <div className="text-xs text-muted-foreground">
                                {fence.school_id != null
                                  ? schoolNames.get(fence.school_id) || `School #${fence.school_id}`
                                  : "All schools"}
                              </div>
                            </TableCell>
                            <TableCell>{formatDistance(fence.radius_m)}</TableCell>
                            <TableCell>
                              <Switch
                                checked={fence.is_active}
                                onCheckedChange={(v) => toggleActive(fence, v)}
                                aria-label={`Turn ${fence.name} on or off`}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="flex gap-1">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8"
                                  onClick={() => openEdit(fence)}
                                  aria-label={`Edit ${fence.name}`}
                                >
                                  <Pencil className="h-4 w-4" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8 text-destructive"
                                  onClick={() => setDeleting(fence)}
                                  aria-label={`Delete ${fence.name}`}
                                >
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>

              <Card className="lg:col-span-3 overflow-hidden">
                {/* isolate: keep Leaflet's high z-index panes below dialogs and menus */}
                <div className="relative isolate h-[460px]">
                  <MapContainer center={DEFAULT_CENTER} zoom={11} className="h-full w-full">
                    <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} />
                    <FitCircles
                      fences={fences}
                      trigger={fences.map((f) => `${f.geofence_id}:${f.updated_at}`).join("|")}
                    />
                    {fences.map((fence) => (
                      <Circle
                        key={fence.geofence_id}
                        center={[fence.center_latitude, fence.center_longitude]}
                        radius={fence.radius_m}
                        pathOptions={{
                          color: fence.is_active ? "#2563eb" : "#9ca3af",
                          dashArray: fence.is_active ? undefined : "6 6",
                          fillOpacity: 0.12,
                        }}
                        eventHandlers={{ click: () => openEdit(fence) }}
                      >
                        <Popup>
                          {fence.name} · {formatDistance(fence.radius_m)}
                          {fence.is_active ? "" : " (paused)"}
                        </Popup>
                      </Circle>
                    ))}
                    {alerts
                      .filter((a) => !a.acknowledged_at)
                      .map((a) => (
                        <Marker key={a.alert_id} position={[a.latitude, a.longitude]} icon={alertIcon}>
                          <Popup>
                            {a.driver_name} left {a.geofence_name}
                            <br />
                            {format(new Date(a.created_at), "d MMM, h:mm a")}
                          </Popup>
                        </Marker>
                      ))}
                  </MapContainer>
                </div>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="alerts">
            <AlertsTable
              alerts={alerts}
              loading={alertsQuery.isLoading && !alertsQuery.data}
              schoolNames={schoolNames}
              onAcknowledge={acknowledge}
              onRefresh={() => alertsQuery.refetch()}
            />
          </TabsContent>
        </Tabs>
      </div>

      <GeofenceEditor
        open={editorOpen}
        fence={editing}
        schools={schools}
        fallbackCenter={
          fences[0] ? [fences[0].center_latitude, fences[0].center_longitude] : DEFAULT_CENTER
        }
        onClose={() => setEditorOpen(false)}
        onSaved={() => {
          setEditorOpen(false);
          fencesQuery.refetch();
        }}
      />

      <AlertDialog open={!!deleting} onOpenChange={(v) => !v && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Cabs stop being checked against this geofence. Past alerts stay in the history.
              To stop alerts for a while instead, turn it off.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DashboardLayout>
  );
}

/* ── Alerts table ────────────────────────────────────────────────── */

function AlertsTable({
  alerts,
  loading,
  schoolNames,
  onAcknowledge,
  onRefresh,
}: {
  alerts: TripGeofenceAlert[];
  loading: boolean;
  schoolNames: Map<number, string>;
  onAcknowledge: (ids: number[]) => void;
  onRefresh: () => void;
}) {
  const open = alerts.filter((a) => !a.acknowledged_at);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div>
          <CardTitle className="text-base">Exit alerts</CardTitle>
          <CardDescription>The latest 200 alerts. Refreshes every 30 seconds.</CardDescription>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          {open.length > 0 && (
            <Button size="sm" onClick={() => onAcknowledge(open.map((a) => a.alert_id))}>
              Acknowledge all ({open.length})
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {loading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : alerts.length === 0 ? (
          <p className="px-6 pb-6 text-sm text-muted-foreground">No alerts yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Cab</TableHead>
                <TableHead>Geofence</TableHead>
                <TableHead>Trip</TableHead>
                <TableHead>Distance</TableHead>
                <TableHead>Location</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {alerts.map((a) => (
                <TableRow key={a.alert_id}>
                  <TableCell className="whitespace-nowrap">
                    {format(new Date(a.created_at), "d MMM, h:mm a")}
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{a.driver_name || `Driver ${a.driver_id}`}</div>
                    <div className="text-xs text-muted-foreground">{a.cab_number}</div>
                  </TableCell>
                  <TableCell>{a.geofence_name}</TableCell>
                  <TableCell>
                    <div className="capitalize">{a.trip_type || "trip"} #{a.trip_session_id}</div>
                    {a.school_id != null && (
                      <div className="text-xs text-muted-foreground">
                        {schoolNames.get(a.school_id) || `School #${a.school_id}`}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {formatDistance(a.distance_m)}
                    <span className="text-xs text-muted-foreground"> / {formatDistance(a.radius_m)}</span>
                  </TableCell>
                  <TableCell>
                    <a
                      className="text-primary underline-offset-2 hover:underline"
                      href={googleMapsLink(a.latitude, a.longitude)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Map
                    </a>
                  </TableCell>
                  <TableCell>
                    {a.acknowledged_at ? (
                      <Badge variant="secondary">Acknowledged</Badge>
                    ) : (
                      <Button variant="outline" size="sm" onClick={() => onAcknowledge([a.alert_id])}>
                        Acknowledge
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/* ── Editor dialog ───────────────────────────────────────────────── */

function GeofenceEditor({
  open,
  fence,
  schools,
  fallbackCenter,
  onClose,
  onSaved,
}: {
  open: boolean;
  fence: TripGeofence | null;
  schools: GeofenceSchool[];
  fallbackCenter: [number, number];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<FormState>(emptyForm(fallbackCenter));
  const [saving, setSaving] = useState(false);
  const [recenterKey, setRecenterKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    setForm(fence ? formFromFence(fence) : emptyForm(fallbackCenter));
    setRecenterKey((k) => k + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, fence]);

  const lat = Number(form.latitude);
  const lng = Number(form.longitude);
  const validCenter =
    form.latitude.trim() !== "" &&
    form.longitude.trim() !== "" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180;
  const center: [number, number] = validCenter ? [lat, lng] : fallbackCenter;
  const radiusOk =
    Number.isFinite(form.radius_m) &&
    form.radius_m >= GEOFENCE_RADIUS_MIN_M &&
    form.radius_m <= GEOFENCE_RADIUS_MAX_M;
  const canSave = form.name.trim().length > 0 && validCenter && radiusOk && !saving;

  const selectedSchool =
    form.school !== ALL_SCHOOLS
      ? schools.find((s) => String(s.school_id) === form.school)
      : null;
  const schoolHasLocation =
    selectedSchool && selectedSchool.latitude != null && selectedSchool.longitude != null;

  const setCenter = (la: number, ln: number) =>
    setForm((f) => ({ ...f, latitude: la.toFixed(6), longitude: ln.toFixed(6) }));

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await saveGeofence(
        {
          name: form.name,
          center_latitude: lat,
          center_longitude: lng,
          radius_m: form.radius_m,
          school_id: form.school === ALL_SCHOOLS ? null : Number(form.school),
          is_active: form.is_active,
        },
        fence?.geofence_id
      );
      toast.success(fence ? "Geofence updated" : "Geofence created");
      onSaved();
    } catch (err: any) {
      toast.error(err?.message || "Could not save the geofence");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{fence ? `Edit ${fence.name}` : "New geofence"}</DialogTitle>
          <DialogDescription>
            Click the map to place the centre, then set the radius.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 md:grid-cols-5">
          <div className="space-y-4 md:col-span-2">
            <div className="space-y-2">
              <Label htmlFor="gf-name">Name</Label>
              <Input
                id="gf-name"
                value={form.name}
                placeholder="e.g. DPS Gurgaon service area"
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>

            <div className="space-y-2">
              <Label>Applies to</Label>
              <Select
                value={form.school}
                onValueChange={(v) => setForm((f) => ({ ...f, school: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_SCHOOLS}>All schools' trips</SelectItem>
                  {schools.map((s) => (
                    <SelectItem key={s.school_id} value={String(s.school_id)}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {schoolHasLocation && (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() => {
                    setCenter(Number(selectedSchool.latitude), Number(selectedSchool.longitude));
                    setRecenterKey((k) => k + 1);
                  }}
                >
                  Centre on {selectedSchool.name}
                </Button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-2">
                <Label htmlFor="gf-lat">Latitude</Label>
                <Input
                  id="gf-lat"
                  inputMode="decimal"
                  value={form.latitude}
                  onChange={(e) => setForm((f) => ({ ...f, latitude: e.target.value }))}
                  onBlur={() => validCenter && setRecenterKey((k) => k + 1)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="gf-lng">Longitude</Label>
                <Input
                  id="gf-lng"
                  inputMode="decimal"
                  value={form.longitude}
                  onChange={(e) => setForm((f) => ({ ...f, longitude: e.target.value }))}
                  onBlur={() => validCenter && setRecenterKey((k) => k + 1)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="gf-radius">Radius (metres)</Label>
                <span className="text-xs text-muted-foreground">
                  {formatDistance(form.radius_m || 0)}
                </span>
              </div>
              <Input
                id="gf-radius"
                type="number"
                min={GEOFENCE_RADIUS_MIN_M}
                max={GEOFENCE_RADIUS_MAX_M}
                step={50}
                value={Number.isFinite(form.radius_m) ? form.radius_m : ""}
                onChange={(e) => setForm((f) => ({ ...f, radius_m: Number(e.target.value) }))}
              />
              <Slider
                min={GEOFENCE_RADIUS_MIN_M}
                max={10000}
                step={50}
                value={[Math.min(Math.max(form.radius_m || 0, GEOFENCE_RADIUS_MIN_M), 10000)]}
                onValueChange={([v]) => setForm((f) => ({ ...f, radius_m: v }))}
              />
              {!radiusOk && (
                <p className="text-xs text-destructive">
                  Use {GEOFENCE_RADIUS_MIN_M} m to {GEOFENCE_RADIUS_MAX_M / 1000} km.
                </p>
              )}
            </div>

            <div className="flex items-center justify-between rounded-md border p-3">
              <div>
                <Label htmlFor="gf-active">Active</Label>
                <p className="text-xs text-muted-foreground">Alerts only fire when on.</p>
              </div>
              <Switch
                id="gf-active"
                checked={form.is_active}
                onCheckedChange={(v) => setForm((f) => ({ ...f, is_active: v }))}
              />
            </div>
          </div>

          <div className="relative isolate h-[380px] overflow-hidden rounded-md border md:col-span-3">
            {open && (
              <MapContainer center={center} zoom={14} className="h-full w-full">
                <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} />
                <EditorMapEvents onPick={setCenter} />
                <Recenter center={center} radius={radiusOk ? form.radius_m : 500} trigger={recenterKey} />
                {validCenter && (
                  <>
                    <Marker
                      position={center}
                      icon={centerIcon}
                      draggable
                      eventHandlers={{
                        dragend: (e) => {
                          const p = (e.target as L.Marker).getLatLng();
                          setCenter(p.lat, p.lng);
                        },
                      }}
                    />
                    {radiusOk && (
                      <Circle
                        center={center}
                        radius={form.radius_m}
                        pathOptions={{ color: "#2563eb", fillOpacity: 0.15 }}
                      />
                    )}
                  </>
                )}
              </MapContainer>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!canSave}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {fence ? "Save changes" : "Create geofence"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
