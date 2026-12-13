import { useCallback, useEffect, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { MapPinOff } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAuth } from "@/contexts/auth-context";
import {
  acknowledgeGeofenceAlerts,
  formatDistance,
  getGeofenceAlerts,
  googleMapsLink,
  subscribeToGeofenceAlerts,
  type TripGeofenceAlert,
} from "@/services/geofenceService";

const POLL_MS = 30000;
const PLATFORM_ADMIN_ROLES = ["admin", "master_admin"];

function alertTitle(alert: TripGeofenceAlert) {
  const cab = alert.cab_number ? ` (${alert.cab_number})` : "";
  return `${alert.driver_name || `Driver ${alert.driver_id}`}${cab} left ${alert.geofence_name}`;
}

/**
 * Header indicator for trip geofence exits. Platform admins only.
 * Renders nothing if the user is not a platform admin or the geofence
 * tables are not available yet, so the header is unchanged in those cases.
 */
export function GeofenceAlertsBell() {
  const { userRole } = useAuth();
  const enabled = PLATFORM_ADMIN_ROLES.includes(String(userRole ?? ""));
  const navigate = useNavigate();

  const [alerts, setAlerts] = useState<TripGeofenceAlert[]>([]);
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const seenIds = useRef<Set<number> | null>(null);

  const announce = useCallback(
    (alert: TripGeofenceAlert) => {
      toast.error(alertTitle(alert), {
        id: `geofence-alert-${alert.alert_id}`,
        description: `${formatDistance(alert.distance_m)} from the centre (limit ${formatDistance(alert.radius_m)}) during a ${alert.trip_type || "trip"}.`,
        duration: 15000,
        action: {
          label: "View",
          onClick: () => navigate("/master-admin/geofences?tab=alerts"),
        },
      });
    },
    [navigate]
  );

  const load = useCallback(async () => {
    try {
      const rows = await getGeofenceAlerts({ openOnly: true, limit: 50 });
      setAvailable(true);
      if (seenIds.current === null) {
        // First load: existing alerts are shown in the badge but not toasted.
        seenIds.current = new Set(rows.map((r) => r.alert_id));
      } else {
        for (const row of rows) {
          if (!seenIds.current.has(row.alert_id)) {
            seenIds.current.add(row.alert_id);
            announce(row);
          }
        }
      }
      setAlerts(rows);
    } catch {
      // Table missing or no access: stay hidden.
      setAvailable(false);
    }
  }, [announce]);

  useEffect(() => {
    if (!enabled) return;
    load();
    const timer = setInterval(load, POLL_MS);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribeToGeofenceAlerts((alert) => {
        if (seenIds.current && !seenIds.current.has(alert.alert_id)) {
          seenIds.current.add(alert.alert_id);
          announce(alert);
          setAlerts((prev) =>
            prev.some((a) => a.alert_id === alert.alert_id) ? prev : [alert, ...prev]
          );
        }
      });
    } catch {
      unsubscribe = undefined;
    }
    return () => {
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [enabled, load, announce]);

  const acknowledge = async (ids: number[]) => {
    try {
      await acknowledgeGeofenceAlerts(ids);
      setAlerts((prev) => prev.filter((a) => !ids.includes(a.alert_id)));
    } catch (err: any) {
      toast.error(err?.message || "Could not acknowledge the alert");
    }
  };

  if (!enabled || !available) return null;

  const count = alerts.length;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative"
          title="Geofence alerts"
          aria-label={`Geofence alerts${count ? `, ${count} open` : ""}`}
        >
          <MapPinOff className={`h-4 w-4 ${count ? "text-destructive" : ""}`} />
          {count > 0 && (
            <Badge
              variant="destructive"
              className="absolute -top-1 -right-1 h-5 min-w-5 rounded-full px-1 flex items-center justify-center text-xs"
            >
              {count > 99 ? "99+" : count}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-0">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div>
            <p className="text-sm font-semibold">Geofence alerts</p>
            <p className="text-xs text-muted-foreground">
              Cabs that left a geofence during a trip
            </p>
          </div>
          {count > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => acknowledge(alerts.map((a) => a.alert_id))}
            >
              Clear all
            </Button>
          )}
        </div>
        <div className="max-h-96 overflow-auto">
          {count === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No open alerts.
            </p>
          ) : (
            alerts.map((alert) => (
              <div key={alert.alert_id} className="border-b px-4 py-3 last:border-b-0">
                <p className="text-sm font-medium">{alertTitle(alert)}</p>
                <p className="text-xs text-muted-foreground">
                  {formatDistance(alert.distance_m)} from centre (limit{" "}
                  {formatDistance(alert.radius_m)}) · {alert.trip_type || "trip"} #
                  {alert.trip_session_id} ·{" "}
                  {formatDistanceToNow(new Date(alert.created_at), { addSuffix: true })}
                </p>
                <div className="mt-2 flex gap-2">
                  <Button asChild variant="outline" size="sm" className="h-7 text-xs">
                    <a
                      href={googleMapsLink(alert.latitude, alert.longitude)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open location
                    </a>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => {
                      setOpen(false);
                      navigate(`/master-admin/live-tracking/${alert.driver_id}`);
                    }}
                  >
                    Track cab
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => acknowledge([alert.alert_id])}
                  >
                    Acknowledge
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
        <div className="border-t px-4 py-2">
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() => {
              setOpen(false);
              navigate("/master-admin/geofences?tab=alerts");
            }}
          >
            Manage geofences and alert history
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
