import { useEffect, useRef, useState } from "react";
import { Check, CloudUpload, HardDrive, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  copyDashcamFileToCloud,
  getDashcamFiles,
  type DashcamCab,
  type DashcamFile,
} from "@/services/dashcamService";
import { Chip, RangeFields, StateMessage } from "./DashcamParts";
import { defaultRange, fileTimes, formatBytes, formatDateTime, formatDuration, formatTime, parseRange } from "./dashcamFormat";

const FILE_KINDS: Record<string, string> = { audio_video: "Video with sound", video: "Video", audio: "Sound only" };

export function DashcamFilesTab({ cab }: { cab: DashcamCab }) {
  const [input, setInput] = useState(defaultRange);
  const [files, setFiles] = useState<DashcamFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copies, setCopies] = useState<Record<string, "sending" | "sent">>({});
  const requestRef = useRef(0);
  useEffect(
    () => () => {
      requestRef.current++;
    },
    []
  );

  const search = async () => {
    const parsed = parseRange(input);
    setFiles(null);
    if ("problem" in parsed) {
      setError(parsed.problem);
      return;
    }
    const request = ++requestRef.current;
    setError(null);
    setLoading(true);
    try {
      const found = await getDashcamFiles(cab, parsed.range);
      if (request === requestRef.current) setFiles(found);
    } catch (err) {
      if (request === requestRef.current) {
        setError(err instanceof Error ? err.message : "The camera's files could not be listed. Try again in a minute.");
      }
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  };

  const copy = async (file: DashcamFile) => {
    setCopies((current) => ({ ...current, [file.fileId]: "sending" }));
    try {
      await copyDashcamFileToCloud(cab, file.fileId);
      setCopies((current) => ({ ...current, [file.fileId]: "sent" }));
      toast.success("The camera is sending this file. It appears under Saved clips in a few minutes.");
    } catch (err) {
      setCopies(({ [file.fileId]: _failed, ...rest }) => rest);
      toast.error(err instanceof Error ? err.message : "The file could not be copied. Try again in a minute.");
    }
  };

  return (
    <div className="space-y-4">
      <RangeFields id="files" value={input} onChange={setInput}>
        <Button onClick={() => void search()} disabled={loading}>
          <Search className="mr-2 h-4 w-4" />
          Find recordings
        </Button>
      </RangeFields>

      {loading ? (
        <StateMessage loading title="Asking the camera…">
          This can take up to 25 seconds.
        </StateMessage>
      ) : error ? (
        <StateMessage icon={HardDrive} title="The camera's files could not be listed">
          {error}
        </StateMessage>
      ) : !files ? (
        <StateMessage icon={HardDrive} title="Recordings on the camera's memory card">
          Pick a date and time (Indian time), then choose Find recordings. The camera must be online.
        </StateMessage>
      ) : files.length === 0 ? (
        <StateMessage icon={HardDrive} title="Nothing recorded in that time">
          The camera only records while it is running. Try another time.
        </StateMessage>
      ) : (
        <ul className="divide-y rounded-lg border">
          {files.map((file) => {
            const { start, end } = fileTimes(file);
            const copyState = copies[file.fileId];
            return (
              <li
                key={`${file.fileId}-${file.channel}`}
                className="flex flex-wrap items-center justify-between gap-3 p-3"
              >
                <div>
                  <p className="font-medium">
                    {formatDateTime(start)} to {formatTime(end)}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    Camera {file.channel} · {formatDuration((file.durationSeconds || 0) * 1000)} ·{" "}
                    {formatBytes(file.sizeBytes)} · {FILE_KINDS[file.resourceType] ?? "Recording"}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {file.alarmFlags && file.alarmFlags !== "0" && <Chip tone="warn">Has an alert</Chip>}
                  <Button size="sm" variant="outline" disabled={Boolean(copyState)} onClick={() => void copy(file)}>
                    {copyState === "sending" ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : copyState === "sent" ? (
                      <Check className="mr-2 h-4 w-4" />
                    ) : (
                      <CloudUpload className="mr-2 h-4 w-4" />
                    )}
                    {copyState === "sent" ? "Copy requested" : "Copy to cloud"}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
