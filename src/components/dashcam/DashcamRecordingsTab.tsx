import { useState } from "react";
import { CloudOff, Download, Film, Play, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { getDashcamRecordings, type DashcamCab } from "@/services/dashcamService";
import { StateMessage } from "./DashcamParts";
import { formatDateTime } from "./dashcamFormat";

export function DashcamRecordingsTab({ cab }: { cab: DashcamCab }) {
  const { data, isLoading, error, refetch } = useSimpleQuery(
    () => getDashcamRecordings(cab),
    [cab.driverId, cab.schoolId]
  );
  const [playing, setPlaying] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);

  const refresh = (
    <Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isLoading}>
      <RefreshCw className={`mr-2 h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
      Refresh
    </Button>
  );

  if (isLoading && !data) return <StateMessage loading title="Loading saved clips…" />;
  if (error && !data) {
    return (
      <StateMessage icon={CloudOff} title="Saved clips could not be loaded" actions={refresh}>
        {error.message}
      </StateMessage>
    );
  }
  if (!data?.length) {
    return (
      <StateMessage icon={Film} title="No saved clips for this cab" actions={refresh}>
        Open the On camera tab, find a recording and choose Copy to cloud. It appears here once the camera has sent it.
      </StateMessage>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {error ? `Could not refresh: ${error.message}` : `${data.length} saved, newest first`}
        </p>
        {refresh}
      </div>
      {playing &&
        (broken ? (
          <StateMessage dark icon={CloudOff} className="rounded-lg" title="This clip cannot be played here">
            Download it and open it on your computer instead.
          </StateMessage>
        ) : (
          <video
            key={playing}
            src={playing}
            controls
            autoPlay
            className="max-h-[480px] w-full rounded-lg bg-black"
            onError={() => setBroken(true)}
          />
        ))}
      <ul className="divide-y rounded-lg border">
        {data.map((clip) => (
          <li key={clip.url} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="truncate font-medium">{clip.fileName || "Clip"}</p>
              <p className="text-sm text-muted-foreground">Saved {formatDateTime(clip.uploadedAt)}</p>
            </div>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant={playing === clip.url ? "default" : "outline"}
                onClick={() => {
                  setBroken(false);
                  setPlaying(clip.url);
                }}
              >
                <Play className="mr-2 h-4 w-4" />
                Play
              </Button>
              <Button size="sm" variant="outline" asChild>
                <a href={clip.url} download target="_blank" rel="noreferrer">
                  <Download className="mr-2 h-4 w-4" />
                  Download
                </a>
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
