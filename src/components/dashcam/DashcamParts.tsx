import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Loader2, MapPinOff, Power, Wifi, WifiOff } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { DashcamStatus, EngineState } from "@/services/dashcamService";
import { todayIst, type RangeInput } from "./dashcamFormat";

type Tone = "good" | "warn" | "bad" | "muted";

const TONES: Record<Tone, string> = {
  good: "border-green-200 bg-green-50 text-green-700",
  warn: "border-amber-200 bg-amber-50 text-amber-800",
  bad: "border-red-200 bg-red-50 text-red-700",
  muted: "border-border bg-muted text-muted-foreground",
};

export function Chip({
  tone,
  icon: Icon,
  large,
  children,
}: {
  tone: Tone;
  icon?: LucideIcon;
  large?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-medium",
        large ? "gap-2 px-4 py-1.5 text-base" : "px-2 py-0.5 text-xs",
        TONES[tone]
      )}
    >
      {Icon && <Icon className={large ? "h-4 w-4" : "h-3 w-3"} />}
      {children}
    </span>
  );
}

const ENGINE_LABELS: Record<EngineState, string> = {
  on: "Engine on",
  off: "Engine off",
  unknown: "Engine unknown",
};

export function EngineChip({ status, large }: { status: DashcamStatus; large?: boolean }) {
  return (
    <Chip tone={status.engine === "on" ? "good" : "muted"} icon={Power} large={large}>
      {ENGINE_LABELS[status.engine]}
    </Chip>
  );
}

export function CameraChip({ status }: { status: DashcamStatus }) {
  return status.online ? (
    <Chip tone="good" icon={Wifi}>
      Camera online
    </Chip>
  ) : (
    <Chip tone="bad" icon={WifiOff}>
      Camera offline
    </Chip>
  );
}

export function GpsChip({ status }: { status: DashcamStatus }) {
  return status.gpsStuck ? (
    <Chip tone="warn" icon={MapPinOff}>
      GPS not working
    </Chip>
  ) : null;
}

/** One place for every loading, empty and error message on this page. */
export function StateMessage({
  icon: Icon,
  title,
  children,
  actions,
  loading,
  dark,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  loading?: boolean;
  dark?: boolean;
  className?: string;
}) {
  return (
    <div
      role={loading ? "status" : undefined}
      className={cn(
        "flex flex-col items-center justify-center gap-2 px-6 py-12 text-center",
        dark && "bg-slate-950 text-slate-100",
        className
      )}
    >
      {loading ? (
        <Loader2 className="h-7 w-7 animate-spin opacity-60" />
      ) : (
        Icon && <Icon className="h-7 w-7 opacity-60" />
      )}
      <p className="font-medium">{title}</p>
      {children && (
        <div className={cn("max-w-md text-sm", dark ? "text-slate-300" : "text-muted-foreground")}>{children}</div>
      )}
      {actions && <div className="mt-2 flex flex-wrap justify-center gap-2">{actions}</div>}
    </div>
  );
}

export function RangeFields({
  id,
  value,
  onChange,
  children,
}: {
  id: string;
  value: RangeInput;
  onChange: (value: RangeInput) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label htmlFor={`${id}-date`}>Date</Label>
        <Input
          id={`${id}-date`}
          type="date"
          max={todayIst()}
          className="w-40"
          value={value.date}
          onChange={(event) => onChange({ ...value, date: event.target.value })}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-from`}>From</Label>
        <Input
          id={`${id}-from`}
          type="time"
          className="w-32"
          value={value.from}
          onChange={(event) => onChange({ ...value, from: event.target.value })}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-to`}>To</Label>
        <Input
          id={`${id}-to`}
          type="time"
          className="w-32"
          value={value.to}
          onChange={(event) => onChange({ ...value, to: event.target.value })}
        />
      </div>
      {children}
    </div>
  );
}
