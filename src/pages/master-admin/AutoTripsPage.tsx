import { useMemo, useState } from "react";
import { format } from "date-fns";
import { Loader2, RefreshCw, Zap } from "lucide-react";
import { toast } from "sonner";

import { DashboardLayout } from "@/components/DashboardLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
  DEFAULT_AUTO_TRIP_SETTINGS,
  getAutoTripEvents,
  getAutoTripRuns,
  getAutoTripSchools,
  getAutoTripSettings,
  getDriverLabels,
  getDriverTripTimes,
  kolkataToday,
  saveAutoTripSettings,
  setDriverTripTime,
  type AutoTripMode,
  type AutoTripRun,
  type AutoTripSettings,
} from "@/services/autoTripService";

const DAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
];

const MODE_LABEL: Record<AutoTripMode, string> = {
  off: "Off",
  trial: "Trial (log only)",
  live: "Live",
};

const NUMBER_FIELDS: { key: keyof AutoTripSettings; label: string; hint: string }[] = [
  { key: "morning_arm_minutes", label: "Morning arm window (min)", hint: "How early before the start time an engine-on counts" },
  { key: "morning_notify_lead_minutes", label: "Tell parents when cab is (min) away", hint: "Morning first trip: 'Cab has started' goes out at this ETA to the first child" },
  { key: "evening_window_minutes", label: "Evening window opens (min) early", hint: "Engine-on this many minutes before dispersal starts the trip" },
  { key: "school_radius_m", label: "School radius (m)", hint: "Counts as 'at school' inside this distance from the gate pin" },
  { key: "school_dwell_seconds", label: "Morning end: wait at school (sec)", hint: "Ends the morning trip after this long at school even if someone is pending" },
  { key: "undropped_alert_minutes", label: "Evening: alert after (min)", hint: "Critical alert if a child is still not dropped this long after start" },
  { key: "timeout_minutes", label: "Close any trip after (min)", hint: "Safety close, with an alert if a child is not dropped" },
];

function time(value: string | null | undefined) {
  return value ? format(new Date(value), "HH:mm") : "–";
}

function runBadge(run: AutoTripRun) {
  const label =
    run.status === "tracking"
      ? "Following quietly"
      : run.status === "started"
        ? run.is_trial && !run.trip_session_id
          ? "Would be running"
          : "Running"
        : run.status === "manual"
          ? "Started by driver"
          : run.status === "completed"
            ? "Done"
            : "Skipped";
  const variant =
    run.status === "started" || run.status === "manual"
      ? "default"
      : run.status === "skipped"
        ? "outline"
        : "secondary";
  return <Badge variant={variant as any}>{label}</Badge>;
}

export default function AutoTripsPage() {
  const [date, setDate] = useState(kolkataToday());
  const [driverFilter, setDriverFilter] = useState<string>("all");
  const [showIgnition, setShowIgnition] = useState(false);
  const [editing, setEditing] = useState<AutoTripSettings | null>(null);
  const [holidayText, setHolidayText] = useState("");
  const [saving, setSaving] = useState(false);
  const [timesSchool, setTimesSchool] = useState<string>("");

  const schoolsQuery = useSimpleQuery(getAutoTripSchools, []);
  const schools = Array.isArray(schoolsQuery.data) ? schoolsQuery.data : [];
  const settingsQuery = useSimpleQuery(getAutoTripSettings, []);
  const driversQuery = useSimpleQuery(getDriverLabels, []);
  const runsQuery = useSimpleQuery(() => getAutoTripRuns(date), [date], { refetchInterval: 20000 });
  const eventsQuery = useSimpleQuery(
    () =>
      getAutoTripEvents({
        date,
        driverId: driverFilter === "all" ? null : Number(driverFilter),
        includeIgnition: showIgnition,
      }),
    [date, driverFilter, showIgnition],
    { refetchInterval: 20000 }
  );
  const timesQuery = useSimpleQuery(
    () => (timesSchool ? getDriverTripTimes(Number(timesSchool)) : Promise.resolve([])),
    [timesSchool]
  );

  const settingsBySchool = useMemo(
    () => new Map((settingsQuery.data ?? []).map((row) => [row.school_id, row])),
    [settingsQuery.data]
  );
  const driverById = useMemo(
    () => new Map((driversQuery.data ?? []).map((row) => [row.driver_id, row])),
    [driversQuery.data]
  );
  const schoolName = (id: number | null) =>
    schools.find((school) => school.school_id === id)?.name ?? (id != null ? `School ${id}` : "–");
  const driverName = (id: number | null) => {
    const driver = id != null ? driverById.get(id) : null;
    if (!driver) return id != null ? `Driver ${id}` : "–";
    return driver.cab_number ? `${driver.name} (${driver.cab_number})` : driver.name;
  };

  const tablesMissing =
    settingsQuery.error && /auto_trip_settings|relation|schema cache/i.test(settingsQuery.error.message);

  const openSettings = (schoolId: number) => {
    const current = settingsBySchool.get(schoolId) ?? { school_id: schoolId, ...DEFAULT_AUTO_TRIP_SETTINGS };
    setEditing({ ...current });
    setHolidayText((current.holidays ?? []).join(", "));
  };

  const save = async () => {
    if (!editing) return;
    const holidays = holidayText
      .split(/[\s,]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const bad = holidays.find((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day));
    if (bad) {
      toast.error(`Holiday "${bad}" must look like 2026-12-25`);
      return;
    }
    setSaving(true);
    try {
      await saveAutoTripSettings({ ...editing, holidays });
      toast.success("Saved");
      setEditing(null);
      await settingsQuery.refetch();
    } catch (error: any) {
      toast.error(error?.message ?? "Could not save");
    } finally {
      setSaving(false);
    }
  };

  const quickMode = async (schoolId: number, mode: AutoTripMode) => {
    const current = settingsBySchool.get(schoolId) ?? { school_id: schoolId, ...DEFAULT_AUTO_TRIP_SETTINGS };
    try {
      await saveAutoTripSettings({ ...current, mode });
      toast.success(`${schoolName(schoolId)}: ${MODE_LABEL[mode]}`);
      await settingsQuery.refetch();
    } catch (error: any) {
      toast.error(error?.message ?? "Could not save");
    }
  };

  const saveTime = async (driverTripId: number, value: string) => {
    try {
      await setDriverTripTime(driverTripId, value || null);
      toast.success("Trip time saved");
      await timesQuery.refetch();
    } catch (error: any) {
      toast.error(error?.message ?? "Could not save");
    }
  };

  const runs = runsQuery.data ?? [];
  const events = eventsQuery.data ?? [];

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
              <Zap className="h-7 w-7" />
              Auto trips
            </h1>
            <p className="text-muted-foreground max-w-3xl">
              Cabs with a dashcam start and stop their trips from the engine and the schedule. Switch it on
              per school. Trial mode only logs what it would do, so you can compare it with real trips
              before going live. Drivers can always start and stop trips by hand.
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() => {
              runsQuery.refetch();
              eventsQuery.refetch();
            }}
          >
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
        </div>

        {tablesMissing && (
          <Card className="border-destructive">
            <CardContent className="pt-6 text-sm">
              The auto trip tables are not in the database yet. Apply the migration{" "}
              <code>20261213160000_auto_trip_engine.sql</code> and reload this page.
            </CardContent>
          </Card>
        )}

        <Tabs defaultValue="today">
          <TabsList>
            <TabsTrigger value="today">Today</TabsTrigger>
            <TabsTrigger value="schools">Schools</TabsTrigger>
            <TabsTrigger value="times">Trip times</TabsTrigger>
          </TabsList>

          <TabsContent value="today" className="space-y-6">
            <div className="flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <Label htmlFor="auto-trip-date">Date</Label>
                <Input id="auto-trip-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </div>
              <div className="space-y-1 min-w-[220px]">
                <Label>Driver</Label>
                <Select value={driverFilter} onValueChange={setDriverFilter}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All drivers</SelectItem>
                    {(driversQuery.data ?? []).map((driver) => (
                      <SelectItem key={driver.driver_id} value={String(driver.driver_id)}>
                        {driverName(driver.driver_id)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-2 pb-2">
                <Switch id="show-ignition" checked={showIgnition} onCheckedChange={setShowIgnition} />
                <Label htmlFor="show-ignition">Show engine on/off</Label>
              </div>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Trips</CardTitle>
                <CardDescription>Each cab's chain of trips for the day, in order.</CardDescription>
              </CardHeader>
              <CardContent>
                {runsQuery.isLoading ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : runs.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing yet for this date.</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Cab</TableHead>
                        <TableHead>School</TableHead>
                        <TableHead>Trip</TableHead>
                        <TableHead>Due</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Started</TableHead>
                        <TableHead>Ended</TableHead>
                        <TableHead>Notes</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {runs
                        .filter((run) => driverFilter === "all" || String(run.driver_id) === driverFilter)
                        .map((run) => (
                          <TableRow key={run.run_id}>
                            <TableCell>{driverName(run.driver_id)}</TableCell>
                            <TableCell>{schoolName(run.school_id)}</TableCell>
                            <TableCell className="capitalize">
                              {run.leg} {run.trip_name ? `· ${run.trip_name}` : ""}
                              {run.trip_session_id ? (
                                <span className="text-muted-foreground"> #{run.trip_session_id}</span>
                              ) : null}
                            </TableCell>
                            <TableCell>{time(run.scheduled_at)}</TableCell>
                            <TableCell className="space-x-1">
                              {runBadge(run)}
                              {run.is_trial && <Badge variant="outline">Trial</Badge>}
                            </TableCell>
                            <TableCell>{time(run.started_at ?? run.tracking_since)}</TableCell>
                            <TableCell>{time(run.ended_at)}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {[run.end_reason?.replace(/_/g, " "), ...(run.flags ?? []).map((f) => f.replace(/_/g, " "))]
                                .filter(Boolean)
                                .join(", ")}
                            </TableCell>
                          </TableRow>
                        ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Timeline</CardTitle>
                <CardDescription>Every decision the engine made, newest first.</CardDescription>
              </CardHeader>
              <CardContent>
                {eventsQuery.isLoading ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : events.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No events for this date.</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Time</TableHead>
                        <TableHead>Cab</TableHead>
                        <TableHead>School</TableHead>
                        <TableHead>What happened</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {events.map((event) => (
                        <TableRow key={event.event_id}>
                          <TableCell className="whitespace-nowrap">
                            {format(new Date(event.created_at), "HH:mm:ss")}
                          </TableCell>
                          <TableCell>{driverName(event.driver_id)}</TableCell>
                          <TableCell>{event.school_id != null ? schoolName(event.school_id) : "–"}</TableCell>
                          <TableCell>
                            <span
                              className={
                                event.event_type === "safety_alert" || event.event_type === "engine_error"
                                  ? "text-destructive font-medium"
                                  : ""
                              }
                            >
                              {event.message ?? event.event_type}
                            </span>
                            {event.is_trial && (
                              <Badge variant="outline" className="ml-2">
                                Trial
                              </Badge>
                            )}
                            {event.trip_session_id ? (
                              <span className="ml-2 text-xs text-muted-foreground">trip #{event.trip_session_id}</span>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="schools">
            <Card>
              <CardHeader>
                <CardTitle>Schools</CardTitle>
                <CardDescription>
                  Off by default. Start each school in Trial, compare the timeline with real trips for a
                  few days, then switch to Live. Only cabs with a dashcam and a trip schedule are affected.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>School</TableHead>
                      <TableHead>Mode</TableHead>
                      <TableHead>Days</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {schools.map((school) => {
                      const current = settingsBySchool.get(school.school_id);
                      const mode: AutoTripMode = current?.mode ?? "off";
                      return (
                        <TableRow key={school.school_id}>
                          <TableCell>{school.name}</TableCell>
                          <TableCell className="w-[200px]">
                            <Select
                              value={mode}
                              onValueChange={(value) => quickMode(school.school_id, value as AutoTripMode)}
                              disabled={!!tablesMissing}
                            >
                              <SelectTrigger>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="off">{MODE_LABEL.off}</SelectItem>
                                <SelectItem value="trial">{MODE_LABEL.trial}</SelectItem>
                                <SelectItem value="live">{MODE_LABEL.live}</SelectItem>
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {current
                              ? DAYS.filter((day) => current.run_days.includes(day.value))
                                  .map((day) => day.label)
                                  .join(" ")
                              : "–"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openSettings(school.school_id)}
                              disabled={!!tablesMissing}
                            >
                              Settings
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="times">
            <Card>
              <CardHeader>
                <CardTitle>Trip times</CardTitle>
                <CardDescription>
                  Optional. The first morning and evening trip of each cab already use its trip schedule.
                  Give a later trip a time (for example evening Trip 2 at 14:00) to make it wait for that
                  time. Leave it empty and it starts on the next engine-on after the previous trip ends.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="max-w-sm space-y-1">
                  <Label>School</Label>
                  <Select value={timesSchool} onValueChange={setTimesSchool}>
                    <SelectTrigger>
                      <SelectValue placeholder="Choose a school" />
                    </SelectTrigger>
                    <SelectContent>
                      {schools.map((school) => (
                        <SelectItem key={school.school_id} value={String(school.school_id)}>
                          {school.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {timesSchool && (timesQuery.data ?? []).length === 0 && !timesQuery.isLoading && (
                  <p className="text-sm text-muted-foreground">This school has no multi-trip routes.</p>
                )}
                {(timesQuery.data ?? []).length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Cab</TableHead>
                        <TableHead>Trip</TableHead>
                        <TableHead>Shift</TableHead>
                        <TableHead>Time</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(timesQuery.data ?? []).map((trip) => (
                        <TableRow key={trip.driver_trip_id}>
                          <TableCell>
                            {trip.driver_name}
                            {trip.cab_number ? ` (${trip.cab_number})` : ""}
                          </TableCell>
                          <TableCell>
                            {trip.trip_order}. {trip.trip_name}
                          </TableCell>
                          <TableCell className="capitalize">{trip.service_shift ?? "Both"}</TableCell>
                          <TableCell className="w-[160px]">
                            <Input
                              type="time"
                              defaultValue={trip.scheduled_time?.slice(0, 5) ?? ""}
                              onBlur={(e) => {
                                const next = e.target.value;
                                if (next !== (trip.scheduled_time?.slice(0, 5) ?? "")) {
                                  saveTime(trip.driver_trip_id, next);
                                }
                              }}
                            />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Auto trip settings · {editing ? schoolName(editing.school_id) : ""}</DialogTitle>
            <DialogDescription>The defaults suit most schools. Change them after the trial week.</DialogDescription>
          </DialogHeader>
          {editing && (
            <div className="space-y-5">
              <div className="space-y-1">
                <Label>Mode</Label>
                <Select
                  value={editing.mode}
                  onValueChange={(value) => setEditing({ ...editing, mode: value as AutoTripMode })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">{MODE_LABEL.off}</SelectItem>
                    <SelectItem value="trial">{MODE_LABEL.trial}</SelectItem>
                    <SelectItem value="live">{MODE_LABEL.live}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>School days</Label>
                <div className="flex flex-wrap gap-4">
                  {DAYS.map((day) => (
                    <label key={day.value} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={editing.run_days.includes(day.value)}
                        onCheckedChange={(checked) =>
                          setEditing({
                            ...editing,
                            run_days: checked
                              ? [...editing.run_days, day.value].sort()
                              : editing.run_days.filter((value) => value !== day.value),
                          })
                        }
                      />
                      {day.label}
                    </label>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="holidays">Holidays (no auto trips)</Label>
                <Input
                  id="holidays"
                  placeholder="2026-12-25, 2027-01-26"
                  value={holidayText}
                  onChange={(e) => setHolidayText(e.target.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {NUMBER_FIELDS.map((field) => (
                  <div key={field.key} className="space-y-1">
                    <Label htmlFor={field.key}>{field.label}</Label>
                    <Input
                      id={field.key}
                      type="number"
                      value={String(editing[field.key] ?? "")}
                      onChange={(e) => setEditing({ ...editing, [field.key]: Number(e.target.value) })}
                    />
                    <p className="text-xs text-muted-foreground">{field.hint}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
