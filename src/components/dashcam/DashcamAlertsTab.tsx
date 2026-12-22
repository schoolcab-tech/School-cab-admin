import { useState } from "react";
import { ExternalLink, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { getDashcamAlerts, humanizeAlarm, type DashcamAlert, type DashcamCab } from "@/services/dashcamService";
import { Chip, StateMessage } from "./DashcamParts";
import { formatDateTime } from "./dashcamFormat";

const PAGE = 20;
const CATEGORIES: Record<string, string> = { adas: "Road", dsm: "Driver" };
const isVideo = (url: string) => /\.(mp4|mov|webm|h264)(\?|$)/i.test(url);
const isImage = (url: string) => /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url);
const alertName = (alert: DashcamAlert) => (alert.type ? humanizeAlarm(alert.type) : "Camera alert");

function Evidence({ urls }: { urls: string[] }) {
  if (urls.length === 0) return <p className="text-sm text-muted-foreground">No photo or video for this alert</p>;
  return (
    <div className="flex flex-wrap gap-2">
      {urls.map((url) =>
        isVideo(url) ? (
          <video key={url} src={url} controls preload="none" className="h-28 w-48 rounded-md bg-black" />
        ) : isImage(url) ? (
          <a key={url} href={url} target="_blank" rel="noreferrer">
            <img src={url} alt="Photo taken by the camera" loading="lazy" className="h-28 w-48 rounded-md object-cover" />
          </a>
        ) : (
          <Button key={url} size="sm" variant="outline" asChild>
            <a href={url} target="_blank" rel="noreferrer">
              <ExternalLink className="mr-2 h-4 w-4" />
              Open file
            </a>
          </Button>
        )
      )}
    </div>
  );
}

export function DashcamAlertsTab({ cab }: { cab: DashcamCab }) {
  const [days, setDays] = useState("1");
  const [type, setType] = useState("all");
  const [shown, setShown] = useState(PAGE);
  const { data, isLoading, error, refetch } = useSimpleQuery(
    async () => {
      const to = Date.now();
      const from = to - Number(days) * 24 * 60 * 60 * 1000;
      const answer = await getDashcamAlerts(cab, {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      });
      return { days, alerts: answer.alerts };
    },
    [cab.driverId, cab.schoolId, days],
    { requestTimeout: 35000 }
  );

  // Never show one period's alerts under another period's name.
  const alerts = data?.days === days ? data.alerts : null;
  const counts = new Map<string, number>();
  alerts?.forEach((alert) => counts.set(alertName(alert), (counts.get(alertName(alert)) ?? 0) + 1));
  const matching = alerts?.filter((alert) => type === "all" || alertName(alert) === type) ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={days}
          onValueChange={(value) => {
            setDays(value);
            setType("all");
            setShown(PAGE);
          }}
        >
          <SelectTrigger className="w-40" aria-label="Period">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="1">Last 24 hours</SelectItem>
            <SelectItem value="3">Last 3 days</SelectItem>
            <SelectItem value="7">Last 7 days</SelectItem>
          </SelectContent>
        </Select>
        {counts.size > 0 && (
          <Select
            value={type}
            onValueChange={(value) => {
              setType(value);
              setShown(PAGE);
            }}
          >
            <SelectTrigger className="w-64" aria-label="Kind of alert">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All alerts ({alerts?.length})</SelectItem>
              {[...counts]
                .sort((a, b) => b[1] - a[1])
                .map(([name, count]) => (
                  <SelectItem key={name} value={name}>
                    {name} ({count})
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        )}
        <Button variant="outline" onClick={() => void refetch()} disabled={isLoading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && alerts && <p className="text-sm text-destructive">Could not refresh: {error.message}</p>}

      {!alerts ? (
        error ? (
          <StateMessage icon={ShieldAlert} title="Alerts could not be loaded">
            {error.message}
          </StateMessage>
        ) : (
          <StateMessage loading title="Loading alerts…" />
        )
      ) : alerts.length === 0 ? (
        <StateMessage icon={ShieldCheck} title="No alerts in this period">
          The camera did not report any road or driver warnings.
        </StateMessage>
      ) : (
        <>
          <ul className="divide-y rounded-lg border">
            {matching.slice(0, shown).map((alert) => (
              <li key={alert.id} className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{alertName(alert)}</p>
                    <p className="text-sm text-muted-foreground">
                      {formatDateTime(alert.time)}
                      {alert.speed != null && ` · ${Math.round(alert.speed)} km/h`}
                    </p>
                    {alert.address && <p className="text-sm text-muted-foreground">{alert.address}</p>}
                  </div>
                  <div className="flex gap-1.5">
                    {alert.category && <Chip tone="muted">{CATEGORIES[alert.category] ?? alert.category}</Chip>}
                    {alert.level != null && (
                      <Chip tone={alert.level >= 2 ? "bad" : "warn"}>Level {alert.level}</Chip>
                    )}
                  </div>
                </div>
                <Evidence urls={alert.evidence} />
              </li>
            ))}
          </ul>
          {matching.length > shown && (
            <Button variant="outline" className="w-full" onClick={() => setShown(shown + PAGE)}>
              Show more ({matching.length - shown} left)
            </Button>
          )}
        </>
      )}
    </div>
  );
}
