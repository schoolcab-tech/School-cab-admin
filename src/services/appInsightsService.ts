import { supabase } from "@/integrations/supabase/client";

// App insights: both pages read one database function each
// (supabase/migrations/20261222120000_parent_app_insights.sql). Days are India dates.

export type InsightsRange = "today" | "yesterday" | "7d" | "30d" | "90d";

export const INSIGHTS_RANGES: { value: InsightsRange; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
];

export interface ParentAppUsage {
  tracking: {
    started_at: string;
    map_checked_at: string | null;
    map_error: string | null;
    sessions_checked_at: string | null;
    sessions_error: string | null;
  };
  totals: {
    parents: number;
    riding: number;
    can_phone: number;
    can_dashcam: number;
    riding_with_alerts: number;
    riding_seen_today: number;
    riding_seen_7d: number;
    riding_seen_30d: number;
    riding_never: number;
  };
  used: { app: number; riding_app: number; map: number; phone: number; dashcam: number; any_stream: number };
  views: { map: number; phone: number; dashcam: number; dashcam_failed: number; map_minutes: number | null };
  daily: { day: string; app: number; map: number; phone: number; dashcam: number }[];
  hourly: { hour: number; map: number; stream: number }[];
  schools: { school: string; riding: number; app: number; map: number; phone: number; dashcam: number }[];
  inactive: { student_id: number; student: string; phone: string | null; school: string | null; last_seen: string | null }[];
}

export interface AppPerformance {
  now: { running: number; live: number };
  trips: { total: number; completed: number; scheduled: number; late: number };
  rides: Record<string, number>;
  notifications: { sent: number; opened: number };
  dashcams: { total: number; offline: number; parents_allowed: number };
  dashcam_opens: { ok: number; failed: number };
  daily: {
    day: string;
    completed: number;
    not_completed: number;
    sent: number;
    opened: number;
    new_students: number;
    new_bookings: number;
  }[];
  problems: { name: string; total: number; still_open: number }[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;

const istDate = (daysAgo: number) =>
  new Date(Date.now() + IST_OFFSET_MS - daysAgo * DAY_MS).toISOString().slice(0, 10);

function rangeDates(range: InsightsRange) {
  switch (range) {
    case "today":
      return { p_from: istDate(0), p_to: istDate(0) };
    case "yesterday":
      return { p_from: istDate(1), p_to: istDate(1) };
    case "7d":
      return { p_from: istDate(6), p_to: istDate(0) };
    case "30d":
      return { p_from: istDate(29), p_to: istDate(0) };
    case "90d":
      return { p_from: istDate(89), p_to: istDate(0) };
  }
}

async function report<T>(name: string, range: InsightsRange): Promise<T> {
  const { data, error } = await (supabase as any).rpc(name, rangeDates(range));
  if (error?.code === "PGRST202") {
    throw new Error("Run 20261222120000_parent_app_insights.sql in Supabase first.");
  }
  if (error) throw error;
  return data as T;
}

export const getParentAppUsage = (range: InsightsRange) =>
  report<ParentAppUsage>("parent_app_usage_report", range);

export const getAppPerformance = (range: InsightsRange) =>
  report<AppPerformance>("app_performance_report", range);
