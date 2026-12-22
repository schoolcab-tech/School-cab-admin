import { useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, Video, VideoOff } from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { DashcamAlertsTab } from "@/components/dashcam/DashcamAlertsTab";
import { DashcamCabList } from "@/components/dashcam/DashcamCabList";
import { DashcamFilesTab } from "@/components/dashcam/DashcamFilesTab";
import { DashcamLiveTab } from "@/components/dashcam/DashcamLiveTab";
import { DashcamLocation, DashcamOverview } from "@/components/dashcam/DashcamOverview";
import { StateMessage } from "@/components/dashcam/DashcamParts";
import { DashcamPlaybackTab } from "@/components/dashcam/DashcamPlaybackTab";
import { DashcamRecordingsTab } from "@/components/dashcam/DashcamRecordingsTab";
import { sortCabs } from "@/components/dashcam/dashcamFormat";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDashcamFleet } from "@/hooks/useDashcamFleet";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { getDashcamToday, type DashcamCab } from "@/services/dashcamService";

function CabDetails({ cab, onCheckAgain }: { cab: DashcamCab; onCheckAgain: () => Promise<void> }) {
  const today = useSimpleQuery(() => getDashcamToday(cab), [cab.driverId, cab.schoolId], { requestTimeout: 35000 });
  return (
    <div className="min-w-0 space-y-6">
      <DashcamOverview cab={cab} today={today} />
      <Card>
        <CardContent className="p-4 sm:p-6">
          <Tabs defaultValue="live">
            <div className="mb-4 overflow-x-auto">
              <TabsList>
                <TabsTrigger value="live">Live</TabsTrigger>
                <TabsTrigger value="playback">Playback</TabsTrigger>
                <TabsTrigger value="recordings">Saved clips</TabsTrigger>
                <TabsTrigger value="files">On camera</TabsTrigger>
                <TabsTrigger value="alerts">AI alerts</TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value="live">
              <DashcamLiveTab cab={cab} onCheckAgain={onCheckAgain} />
            </TabsContent>
            <TabsContent value="playback">
              <DashcamPlaybackTab cab={cab} />
            </TabsContent>
            <TabsContent value="recordings">
              <DashcamRecordingsTab cab={cab} />
            </TabsContent>
            <TabsContent value="files">
              <DashcamFilesTab cab={cab} />
            </TabsContent>
            <TabsContent value="alerts">
              <DashcamAlertsTab cab={cab} />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
      <DashcamLocation cab={cab} today={today} />
    </div>
  );
}

export default function DashcamPage() {
  const { fleet, error, refreshing, refresh } = useDashcamFleet();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const cabs = fleet?.cabs ?? [];
  const selected = cabs.find((cab) => cab.driverId === selectedId) ?? null;

  // Pick the first cab once and keep it: the list re-sorts as cabs start and
  // stop, and that must not switch the camera someone is watching.
  useEffect(() => {
    if (fleet && !selected) setSelectedId(sortCabs(fleet.cabs)[0]?.driverId ?? null);
  }, [fleet, selected]);

  const warning = error
    ? `Could not refresh, so this may be out of date. ${error}`
    : fleet?.statusError
      ? `Live state is not available. ${fleet.statusError}`
      : null;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="flex items-center gap-2 text-3xl font-bold tracking-tight">
              <Video className="h-7 w-7" />
              Dashcam
            </h1>
            <p className="text-muted-foreground">Live video, recordings and alerts from the cameras in your cabs.</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={refreshing}>
            <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>

        {fleet && warning && (
          <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{warning}</p>
          </div>
        )}

        {!fleet && (
          <Card>
            {error ? (
              <StateMessage
                icon={VideoOff}
                title="The dashcams could not be loaded"
                actions={
                  <Button size="sm" onClick={() => void refresh()} disabled={refreshing}>
                    Retry
                  </Button>
                }
              >
                {error}
              </StateMessage>
            ) : (
              <StateMessage loading title="Loading dashcams…" />
            )}
          </Card>
        )}

        {fleet && cabs.length === 0 && (
          <Card>
            <StateMessage icon={VideoOff} title="No cab has a dashcam yet">
              Open a vehicle, set its tracking to dashcam and enter the camera's IMEI. It then appears here.
            </StateMessage>
          </Card>
        )}

        {selected && (
          <div className="grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
            <DashcamCabList cabs={cabs} selectedId={selected.driverId} onSelect={setSelectedId} />
            <CabDetails key={selected.driverId} cab={selected} onCheckAgain={refresh} />
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
