import { useEffect, useRef, useState } from "react";
import { CircleStop, History, Play, VideoOff } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DashcamFrame } from "@/components/tracking/DashcamFrame";
import { getDashcamHistoryPlayer, stopDashcamStream, type DashcamCab } from "@/services/dashcamService";
import { RangeFields, StateMessage } from "./DashcamParts";
import { defaultRange, NOT_CONNECTED, parseRange } from "./dashcamFormat";

const FRAME = "h-[320px] rounded-lg sm:h-[460px] xl:h-[560px]";

export function DashcamPlaybackTab({ cab }: { cab: DashcamCab }) {
  const [input, setInput] = useState(defaultRange);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const requestRef = useRef(0);
  useEffect(
    () => () => {
      requestRef.current++;
    },
    []
  );

  const play = async () => {
    const parsed = parseRange(input);
    setUrl(null);
    if ("problem" in parsed) {
      setError(parsed.problem);
      return;
    }
    const request = ++requestRef.current;
    setError(null);
    setOpening(true);
    try {
      const session = await getDashcamHistoryPlayer(cab, parsed.range);
      if (request === requestRef.current) setUrl(session.url);
    } catch (err) {
      if (request === requestRef.current) {
        setError(err instanceof Error ? err.message : "The recording could not be opened. Try again in a minute.");
      }
    } finally {
      if (request === requestRef.current) setOpening(false);
    }
  };

  const stop = async () => {
    setUrl(null);
    try {
      await stopDashcamStream(cab, "playback");
      toast.success("Playback stopped");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The camera did not confirm that it stopped.");
    }
  };

  return (
    <div className="space-y-4">
      <RangeFields id="playback" value={input} onChange={setInput}>
        <Button onClick={() => void play()} disabled={opening}>
          <Play className="mr-2 h-4 w-4" />
          Play recording
        </Button>
        {url && (
          <Button variant="outline" onClick={() => void stop()}>
            <CircleStop className="mr-2 h-4 w-4" />
            Stop
          </Button>
        )}
      </RangeFields>
      {url ? (
        <DashcamFrame
          src={url}
          title={`Recording of ${cab.cabNumber}`}
          className={FRAME}
          onFailed={() => {
            setUrl(null);
            setError(
              cab.status?.online
                ? "The camera is connected but did not send a recording for this time. Try another time. If every time fails, have the camera's memory card checked."
                : `${NOT_CONNECTED} Recordings play from the camera itself, so try again when it is online.`
            );
          }}
        />
      ) : opening ? (
        <StateMessage dark loading className={FRAME} title="Opening the recording…" />
      ) : error ? (
        <StateMessage dark icon={VideoOff} className={FRAME} title="The recording could not be opened">
          {error}
        </StateMessage>
      ) : (
        <StateMessage dark icon={History} className={FRAME} title="Watch what the camera recorded">
          Pick a date and time (Indian time). The video plays from the memory card in the camera, so the camera must be
          online.
        </StateMessage>
      )}
    </div>
  );
}
