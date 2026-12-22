import { useCallback, useEffect, useRef, useState } from "react";
import { CircleStop, Play, RefreshCw, VideoOff, WifiOff } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DashcamFrame } from "@/components/tracking/DashcamFrame";
import {
  getVehicleDashcamPlayerUrl,
  stopDashcamStream,
  type DashcamCab,
  type DashcamPlayerSession,
} from "@/services/dashcamService";
import { StateMessage } from "./DashcamParts";
import { formatAgo, NOT_CONNECTED } from "./dashcamFormat";

const FRAME = "h-[320px] sm:h-[460px] xl:h-[560px]";
/** Swap in a new link this long before the old one expires. */
const RENEW_BEFORE_MS = 2 * 60 * 1000;
const MIN_RENEW_MS = 30 * 1000;

/** Mount with key={driverId}: nothing from one cab may carry over to the next. */
export function DashcamLiveTab({ cab, onCheckAgain }: { cab: DashcamCab; onCheckAgain: () => Promise<void> }) {
  const { status } = cab;
  const [session, setSession] = useState<DashcamPlayerSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [checking, setChecking] = useState(false);
  const requestRef = useRef(0);
  const wasOnlineRef = useRef(status?.online);
  /** Set when the player failed: the cab's last message then, and if we retried since. */
  const failureRef = useRef<{ lastUpdate: string | null; retried: boolean } | null>(null);
  const cabRef = useRef(cab);
  cabRef.current = cab;

  const open = useCallback(async () => {
    const request = ++requestRef.current;
    setSession(null);
    setError(null);
    setStopped(false);
    setOpening(true);
    try {
      const next = await getVehicleDashcamPlayerUrl(cabRef.current);
      if (request === requestRef.current) setSession(next);
    } catch (err) {
      if (request === requestRef.current) {
        setError(err instanceof Error ? err.message : "The camera could not be opened. Try again in a minute.");
      }
    } finally {
      if (request === requestRef.current) setOpening(false);
    }
  }, []);

  useEffect(
    () => () => {
      requestRef.current++;
    },
    []
  );

  // Open by itself only when there is something to see. Once open, a later dip
  // in signal does not take the picture away.
  const ready = !status || (status.online && status.engine !== "off");
  const untouched = !session && !opening && !error && !stopped;
  useEffect(() => {
    if (ready && untouched) void open();
  }, [ready, untouched, open]);

  // The camera came back: load a fresh player, unless the admin stopped it.
  const online = status?.online;
  const lastUpdate = status?.lastUpdate ?? null;
  useEffect(() => {
    if (online === undefined) return;
    const cameBack = online && wasOnlineRef.current === false;
    wasOnlineRef.current = online;
    if (stopped) return;
    // A silence too short to show as offline: retry once when the cab sends again.
    const failure = failureRef.current;
    const sentAgain = online && failure !== null && !failure.retried && failure.lastUpdate !== lastUpdate;
    if (sentAgain) failure.retried = true;
    if (cameBack || sentAgain) void open();
  }, [online, lastUpdate, stopped, open]);

  const playerFailed = () => {
    failureRef.current = { lastUpdate, retried: failureRef.current?.retried ?? false };
    setSession(null);
    setError(NOT_CONNECTED);
  };

  useEffect(() => {
    if (!session?.expiresAt) return;
    const left = Date.parse(session.expiresAt) - Date.now() - RENEW_BEFORE_MS;
    if (Number.isNaN(left)) return;
    const timer = setTimeout(() => void open(), Math.max(left, MIN_RENEW_MS));
    return () => clearTimeout(timer);
  }, [session, open]);

  const stop = async () => {
    requestRef.current++;
    setSession(null);
    setOpening(false);
    setStopped(true);
    try {
      await stopDashcamStream(cab, "live");
      toast.success(`${cab.cabNumber}: camera stream stopped`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The camera did not confirm that it stopped.");
    }
  };

  const checkAgain = async () => {
    setChecking(true);
    await onCheckAgain();
    setChecking(false);
  };

  if (session) {
    return (
      <div className="space-y-3">
        <DashcamFrame
          src={session.url}
          title={`Live camera of ${cab.cabNumber}`}
          className={`${FRAME} rounded-lg`}
          audio={session.audio}
          sideBySide
          onFailed={playerFailed}
          onPlaying={() => {
            failureRef.current = null;
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-xl text-sm text-muted-foreground">
            The video starts muted. Use the speaker icon on a camera to hear that camera. Stopping ends the stream for
            everyone who is watching this cab.
          </p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => void open()}>
              <RefreshCw className="mr-2 h-4 w-4" />
              Reload video
            </Button>
            <Button variant="outline" size="sm" onClick={() => void stop()}>
              <CircleStop className="mr-2 h-4 w-4" />
              Stop stream
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const box = `${FRAME} rounded-lg`;
  if (error) {
    return (
      <StateMessage
        dark
        className={box}
        icon={VideoOff}
        title="The camera could not be opened"
        actions={
          <Button variant="secondary" size="sm" onClick={() => void open()}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Retry
          </Button>
        }
      >
        {error}
      </StateMessage>
    );
  }
  if (stopped) {
    return (
      <StateMessage
        dark
        className={box}
        icon={CircleStop}
        title="Stream stopped"
        actions={
          <Button variant="secondary" size="sm" onClick={() => void open()}>
            <Play className="mr-2 h-4 w-4" />
            Start again
          </Button>
        }
      >
        The video is closed. Start it again when you need it.
      </StateMessage>
    );
  }
  if (opening || ready) return <StateMessage dark loading className={box} title="Opening camera…" />;

  const engineOff = Boolean(status?.online);
  return (
    <StateMessage
      dark
      className={box}
      icon={engineOff ? VideoOff : WifiOff}
      title={engineOff ? "The engine is off" : "The camera is offline"}
      actions={
        <>
          <Button variant="secondary" size="sm" onClick={() => void checkAgain()} disabled={checking}>
            <RefreshCw className={`mr-2 h-4 w-4 ${checking ? "animate-spin" : ""}`} />
            Retry
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="border-slate-600 bg-transparent text-slate-100 hover:bg-slate-800 hover:text-slate-100"
            onClick={() => void open()}
          >
            Open anyway
          </Button>
        </>
      }
    >
      {engineOff
        ? "Cameras usually stop sending video when the cab is parked. The video opens here by itself once the engine starts."
        : status?.lastUpdate
          ? `Last signal ${formatAgo(status.lastUpdate)}. The video opens here by itself once the camera is back online.`
          : "This camera has never sent a signal, so there is no video to show."}
    </StateMessage>
  );
}
