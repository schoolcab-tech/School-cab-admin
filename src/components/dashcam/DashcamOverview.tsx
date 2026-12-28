import { useEffect } from "react";
import { MapContainer, Marker, Polyline, TileLayer, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { AlertTriangle, BatteryCharging, ExternalLink, Gauge, MapPin, Plug, RefreshCw, Route } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type { DashcamCab, DashcamToday } from "@/services/dashcamService";
import { CameraChip, Chip, EngineChip, GpsChip } from "./DashcamParts";
import { formatAgo, formatDateTime, formatTime, motionLabel } from "./dashcamFormat";

function Stat({ icon: Icon, label, value, note }: { icon: LucideIcon; label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="h-3.5 w-3.5" />
        {label}
      </p>
      <p className="mt-1 font-semibold">{value}</p>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

function cabIcon(heading: number) {
  return new L.DivIcon({
    className: "leaflet-custom-marker",
    html: `<div style="width:36px;height:36px;display:flex;align-items:center;justify-content:center;transform:rotate(${Number(heading) || 0}deg);">
      <div style="width:0;height:0;border-left:8px solid transparent;border-right:8px solid transparent;border-bottom:18px solid #2563eb;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));"></div>
    </div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
  });
}

function Follow({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap();
  useEffect(() => {
    map.panTo([lat, lng]);
  }, [map, lat, lng]);
  return null;
}

/** What is wrong with this cab's camera, if anything, and what to do about it. */
function cabProblem(cab: DashcamCab): string | null {
  const { status } = cab;
  if (!status) return cab.statusError || "The live state of this cab could not be read.";
  if (status.onAccount === false) {
    return `Camera ${cab.imei} is not on the TraqCare account. Check the IMEI in the vehicle form.`;
  }
  if (!status.lastUpdate) {
    return "This camera has never sent any data. Check that it is installed, has power and has a working SIM.";
  }
  if (!status.online) {
    return `No signal since ${formatDateTime(status.lastUpdate)}, so we cannot tell if the engine is on. The cab is probably parked with the engine off, or has no mobile network.`;
  }
  if (status.power === false) return "The camera has lost power from the cab and is running on its own battery.";
  if (status.gpsStuck) {
    return "The camera is online, but TraqCare keeps getting the same old location and speed from it. Ask TraqCare to check its GPS and clock. If the date on the video is wrong, look for its recordings under that date.";
  }
  if (status.engine === "unknown") {
    return "The camera is switched on but is not sending engine or GPS readings, so the location may be old. The engine is probably running. If this lasts more than a few minutes, have the camera's GPS and wiring checked.";
  }
  return null;
}

type TodayQuery = {
  data: DashcamToday | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
};

const GPS_NOT_WORKING = { value: "Not reliable", note: "GPS not working" };

function distanceToday({ data, isLoading, error }: TodayQuery) {
  const value = data ? `${data.distanceKm.toFixed(1)} km` : isLoading ? "Loading…" : "Not available";
  if (error) return { value, note: error.message };
  if (!data) return { value };
  return {
    value,
    note: data.firstEngineOn ? `Engine first on at ${formatTime(data.firstEngineOn)}` : "Engine not started today",
  };
}

export function DashcamOverview({ cab, today }: { cab: DashcamCab; today: TodayQuery }) {
  const { status } = cab;
  const problem = cabProblem(cab);
  const motion = status ? motionLabel(status) : null;
  const gpsStuck = status?.gpsStuck === true;
  const wasLive = status?.online ? undefined : "Last known";

  return (
    <Card>
      <CardContent className="space-y-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-2xl font-bold tracking-tight">{cab.cabNumber}</h2>
            <p className="text-sm text-muted-foreground">
              {cab.name}
              {cab.schoolName ? ` · ${cab.schoolName}` : " · No school"}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {status?.lastUpdate
                ? `Last update ${formatAgo(status.lastUpdate)} (${formatDateTime(status.lastUpdate)})`
                : "No update received"}
              {" · "}
              {cab.provider === "traqcare-knavigo" ? "KNavigo account" : "TraqCare account"} · IMEI {cab.imei}
            </p>
          </div>
          {status && (
            <div className="flex flex-wrap items-center gap-2">
              {motion && <Chip tone={status.motion === "moving" ? "good" : "muted"}>{motion}</Chip>}
              <GpsChip status={status} />
              <CameraChip status={status} />
              <EngineChip status={status} large />
            </div>
          )}
        </div>

        {problem && (
          <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{problem}</p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat
            icon={Gauge}
            label="Speed"
            {...(gpsStuck
              ? GPS_NOT_WORKING
              : {
                  value: status?.speed != null ? `${Math.round(status.speed)} km/h` : "No live speed",
                  note: today.data?.maxSpeed ? `Top today ${Math.round(today.data.maxSpeed)} km/h` : undefined,
                })}
          />
          <Stat
            icon={Plug}
            label="Camera power"
            value={status?.power == null ? "Not reported" : status.power ? "Connected" : "Disconnected"}
            note={status?.power == null ? undefined : wasLive}
          />
          <Stat
            icon={BatteryCharging}
            label="Voltage"
            value={status?.voltage != null ? String(status.voltage) : "Not reported"}
            note={status?.voltage != null ? wasLive : status?.online ? "This camera does not send it" : undefined}
          />
          <Stat
            icon={Route}
            label="Distance today"
            {...(gpsStuck ? GPS_NOT_WORKING : distanceToday(today))}
          />
        </div>
      </CardContent>
    </Card>
  );
}

/** Where the cab is, and the route it drove today. */
export function DashcamLocation({ cab, today }: { cab: DashcamCab; today: TodayQuery }) {
  const { status } = cab;
  const hasPosition = status?.lat != null && status?.lng != null;
  return (
    <Card>
      <CardContent className="space-y-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <p className="flex min-w-0 items-start gap-1.5">
            <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            {status?.gpsStuck && "Old location: "}
            {status?.address || (hasPosition ? "Address not available" : "No location received")}
          </p>
          <div className="flex flex-wrap gap-2">
            {!status?.gpsStuck && (
              <Button variant="ghost" size="sm" onClick={() => today.refetch()} disabled={today.isLoading}>
                <RefreshCw className={`mr-2 h-4 w-4 ${today.isLoading ? "animate-spin" : ""}`} />
                Update today's route
              </Button>
            )}
            {hasPosition && (
              <Button variant="outline" size="sm" asChild>
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${status.lat},${status.lng}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <ExternalLink className="mr-2 h-4 w-4" />
                  Google Maps
                </a>
              </Button>
            )}
          </div>
        </div>

        {hasPosition && (
          <MapContainer
            center={[status.lat, status.lng]}
            zoom={14}
            className="z-0 h-72 w-full rounded-lg"
            scrollWheelZoom={false}
          >
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            <Follow lat={status.lat} lng={status.lng} />
            {!status.gpsStuck && today.data && today.data.track.length > 1 && (
              <Polyline positions={today.data.track} pathOptions={{ color: "#2563eb", weight: 4, opacity: 0.6 }} />
            )}
            <Marker position={[status.lat, status.lng]} icon={cabIcon(status.heading ?? 0)} />
          </MapContainer>
        )}
      </CardContent>
    </Card>
  );
}
