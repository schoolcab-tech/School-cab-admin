import { useEffect, useState } from "react";
import { MapContainer, Marker, Popup, TileLayer, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DashcamFrame } from "@/components/tracking/DashcamFrame";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import {
  getVehicleDashcamPlayerUrl,
  listDashcamCabs,
} from "@/services/dashcamService";
import { Loader2, RefreshCw, Video } from "lucide-react";

function formatUpdated(iso: string) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function dashcamIcon(heading: number) {
  return new L.DivIcon({
    className: "leaflet-custom-marker",
    html: `<div style="width:36px;height:36px;display:flex;align-items:center;justify-content:center;transform:rotate(${heading}deg);">
      <div style="width:0;height:0;border-left:8px solid transparent;border-right:8px solid transparent;border-bottom:18px solid #2563eb;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));"></div>
    </div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -16],
  });
}

function FollowDashcam({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap();
  useEffect(() => {
    map.flyTo([lat, lng], Math.max(map.getZoom(), 15), { duration: 0.6 });
  }, [map, lat, lng]);
  return null;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}

function DashcamPlayer({ driverId, schoolId }: { driverId: number; schoolId: number }) {
  const { data: player, isLoading, error } = useSimpleQuery(
    () => getVehicleDashcamPlayerUrl(driverId, schoolId),
    [driverId, schoolId]
  );

  return (
    <Card className="overflow-hidden">
      <CardHeader className="pb-3">
        <CardTitle className="text-xl">Live camera</CardTitle>
        <p className="text-sm text-muted-foreground">
          Front and cabin views from the dashcam. Playback starts on its own, muted. Use the speaker icon on a camera for cabin audio.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        {error && (
          <p className="px-6 pb-6 text-sm text-destructive">{error.message}</p>
        )}
        {isLoading && !player && (
          <div className="flex h-[640px] items-center justify-center gap-2 bg-black text-white/70">
            <Loader2 className="h-4 w-4 animate-spin" />
            Opening camera…
          </div>
        )}
        {player && (
          <DashcamFrame
            src={player.url}
            title="Dashcam live stream"
            className="h-[640px]"
            audio={player.audio}
          />
        )}
      </CardContent>
    </Card>
  );
}

export default function DashcamPage() {
  const { data: cabs, isLoading, error, refetch } = useSimpleQuery(listDashcamCabs, [], {
    refetchInterval: 10000,
  });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selected = (cabs || []).find((cab) => cab.driverId === selectedId) || cabs?.[0] || null;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
              <Video className="h-7 w-7" />
              Dashcam
            </h1>
            <p className="text-muted-foreground">
              Each cab uses the dashcam account saved on that vehicle. Position updates every 10 seconds.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isLoading}>
            <RefreshCw className={`h-4 w-4 mr-2 ${isLoading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>

        {error && (
          <Card>
            <CardContent className="pt-6 text-sm text-destructive">{error.message}</CardContent>
          </Card>
        )}

        {isLoading && !cabs && (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading dashcams…
          </div>
        )}

        {cabs && cabs.length === 0 && (
          <Card>
            <CardContent className="pt-6 text-sm text-muted-foreground">No cab is set to a dashcam yet.</CardContent>
          </Card>
        )}

        {selected && (
          <>
            <div className="flex flex-wrap gap-2">
              {cabs?.map((cab) => (
                <Button
                  key={cab.driverId}
                  type="button"
                  size="sm"
                  variant={cab.driverId === selected.driverId ? "default" : "outline"}
                  onClick={() => setSelectedId(cab.driverId)}
                >
                  {cab.cabNumber}
                </Button>
              ))}
            </div>
            {selected.schoolId != null && (
              <DashcamPlayer driverId={selected.driverId} schoolId={selected.schoolId} />
            )}
            {selected.lat != null && selected.lng != null && (
              <div className="grid gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)]">
                <Card className="overflow-hidden">
                  <CardContent className="p-0">
                    <MapContainer
                      center={[selected.lat, selected.lng]}
                      zoom={15}
                      className="h-[520px] w-full"
                      scrollWheelZoom
                    >
                      <TileLayer
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                      />
                      <FollowDashcam lat={selected.lat} lng={selected.lng} />
                      <Marker position={[selected.lat, selected.lng]} icon={dashcamIcon(selected.heading || 0)}>
                        <Popup>
                          <div className="space-y-1 text-sm">
                            <p className="font-medium">{selected.cabNumber}</p>
                            <p>{Math.round(selected.speed || 0)} km/h</p>
                          </div>
                        </Popup>
                      </Marker>
                    </MapContainer>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-xl">{selected.name}</CardTitle>
                    <p className="text-sm text-muted-foreground">
                      {selected.cabNumber} · IMEI {selected.imei}
                    </p>
                  </CardHeader>
                  <CardContent className="grid grid-cols-2 gap-2">
                    <Stat label="Account" value={selected.provider === "traqcare-knavigo" ? "KNavigo" : "Traqcare"} />
                    <Stat label="Speed" value={`${Math.round(selected.speed || 0)} km/h`} />
                    <Stat label="Heading" value={`${Math.round(selected.heading || 0)}°`} />
                    <Stat label="Updated" value={formatUpdated(selected.lastSeenAt || "")} />
                  </CardContent>
                </Card>
              </div>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
