import type { DashcamCab, DashcamFile, DashcamStatus, TimeRange } from "@/services/dashcamService";

const IST = "Asia/Kolkata";

export const NOT_CONNECTED =
  "The camera is not connected to TraqCare right now. The engine may be off or the mobile signal weak.";

export function formatDateTime(iso: string | null | undefined) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "Unknown time";
  return date.toLocaleString("en-IN", {
    timeZone: IST,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatTime(iso: string | null | undefined) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleTimeString("en-IN", { timeZone: IST, hour: "numeric", minute: "2-digit" });
}

/** "45 sec", "12 min", "3 h 5 min", "4 days" */
export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

export function formatAgo(iso: string | null | undefined, now = Date.now()) {
  const time = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(time)) return "never";
  const age = now - time;
  return age < 15 * 1000 ? "just now" : `${formatDuration(age)} ago`;
}

export function formatBytes(bytes: number) {
  if (!bytes) return "Size unknown";
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function motionLabel(status: DashcamStatus) {
  if (!status.motion) return null;
  const label = { moving: "Moving", idle: "Idle", stopped: "Stopped" }[status.motion];
  const since = status.motionSince ? Date.parse(status.motionSince) : NaN;
  return Number.isNaN(since) ? label : `${label} for ${formatDuration(Date.now() - since)}`;
}

/** A date and two times as typed by the admin, always read as Indian time. */
export type RangeInput = { date: string; from: string; to: string };

function istParts(time: number) {
  const iso = new Date(time + 5.5 * 60 * 60 * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

/** The last hour, kept inside today. */
export function defaultRange(): RangeInput {
  const now = istParts(Date.now());
  const hourAgo = istParts(Date.now() - 60 * 60 * 1000);
  return { date: now.date, from: hourAgo.date === now.date ? hourAgo.time : "00:00", to: now.time };
}

export function todayIst() {
  return istParts(Date.now()).date;
}

/** Turns the typed range into absolute times, or says what is wrong with it. */
export function parseRange({ date, from, to }: RangeInput): { range: TimeRange } | { problem: string } {
  if (!date || !from || !to) return { problem: "Pick a date, a start time and an end time." };
  const start = new Date(`${date}T${from}:00+05:30`);
  const end = new Date(`${date}T${to}:00+05:30`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { problem: "That date or time is not valid." };
  }
  if (end <= start) return { problem: "The end time must be after the start time." };
  if (start.getTime() > Date.now()) return { problem: "That time is in the future. Pick an earlier time." };
  return { range: { from: start.toISOString(), to: end.toISOString() } };
}

/**
 * The camera's own clock runs on Indian time and is written into the file id
 * (channel-yyMMddHHmmss-yyMMddHHmmss-...), so that is read first.
 */
export function fileTimes(file: DashcamFile) {
  const match = /^\d+-(\d{12})-(\d{12})(?:-|$)/.exec(file.fileId);
  const read = (digits: string) => {
    const [yy, mo, dd, hh, mi, ss] = digits.match(/\d{2}/g) as string[];
    return `20${yy}-${mo}-${dd}T${hh}:${mi}:${ss}+05:30`;
  };
  return match ? { start: read(match[1]), end: read(match[2]) } : { start: file.startTime, end: file.endTime };
}

function rank(cab: DashcamCab) {
  if (cab.status?.online) return cab.status.engine === "on" ? 0 : 1;
  return cab.status?.lastUpdate ? 2 : 3;
}

/** Engine-on cabs first, then online ones, then offline ones. */
export function sortCabs(cabs: DashcamCab[]) {
  return [...cabs].sort((a, b) => rank(a) - rank(b) || a.cabNumber.localeCompare(b.cabNumber));
}
