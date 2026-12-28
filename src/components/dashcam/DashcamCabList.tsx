import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { DashcamCab } from "@/services/dashcamService";
import { CameraChip, Chip, EngineChip, GpsChip, StateMessage } from "./DashcamParts";
import { formatAgo, motionLabel, sortCabs } from "./dashcamFormat";

type Filter = "all" | "on" | "offline";

const isOffline = (cab: DashcamCab) => cab.status?.online === false;

function CabRow({ cab, selected, onSelect }: { cab: DashcamCab; selected: boolean; onSelect: () => void }) {
  const { status } = cab;
  const motion = status ? motionLabel(status) : null;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "w-full border-l-4 px-4 py-3 text-left transition-colors hover:bg-muted/60",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-l-primary bg-primary/5" : "border-l-transparent"
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-semibold">{cab.cabNumber}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {status ? (status.lastUpdate ? formatAgo(status.lastUpdate) : "Never seen") : ""}
        </span>
      </div>
      <p className="truncate text-sm text-muted-foreground">
        {cab.name}
        {cab.schoolName ? ` · ${cab.schoolName}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {status ? (
          <>
            {status.online && <EngineChip status={status} />}
            <CameraChip status={status} />
            <GpsChip status={status} />
            {motion && <Chip tone={status.motion === "moving" ? "good" : "muted"}>{motion}</Chip>}
          </>
        ) : (
          <Chip tone="warn">Status not available</Chip>
        )}
      </div>
    </button>
  );
}

export function DashcamCabList({
  cabs,
  selectedId,
  onSelect,
}: {
  cabs: DashcamCab[];
  selectedId: number | null;
  onSelect: (driverId: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const filters: { value: Filter; label: string; count: number }[] = [
    { value: "all", label: "All", count: cabs.length },
    { value: "on", label: "Engine on", count: cabs.filter((cab) => cab.status?.engine === "on").length },
    { value: "offline", label: "Offline", count: cabs.filter(isOffline).length },
  ];

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return sortCabs(cabs).filter((cab) => {
      if (filter === "on" && cab.status?.engine !== "on") return false;
      if (filter === "offline" && !isOffline(cab)) return false;
      return !term || `${cab.cabNumber} ${cab.name} ${cab.schoolName ?? ""}`.toLowerCase().includes(term);
    });
  }, [cabs, filter, search]);

  return (
    <Card className="overflow-hidden lg:sticky lg:top-4">
      <div className="space-y-3 border-b p-4">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search cabs"
            placeholder="Cab, driver or school"
            className="pl-9"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {filters.map((item) => (
            <Button
              key={item.value}
              type="button"
              size="sm"
              variant={filter === item.value ? "default" : "outline"}
              aria-pressed={filter === item.value}
              className="h-8 rounded-full px-3"
              onClick={() => setFilter(item.value)}
            >
              {item.label} {item.count}
            </Button>
          ))}
        </div>
      </div>
      <div className="max-h-72 divide-y overflow-y-auto lg:max-h-[calc(100vh-16rem)]">
        {visible.map((cab) => (
          <CabRow
            key={cab.driverId}
            cab={cab}
            selected={cab.driverId === selectedId}
            onSelect={() => onSelect(cab.driverId)}
          />
        ))}
        {visible.length === 0 && (
          <StateMessage title="No cab matches">Clear the search or choose another filter.</StateMessage>
        )}
      </div>
    </Card>
  );
}
