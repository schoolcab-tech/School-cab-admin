import { supabase } from "@/integrations/supabase/client";
import { getGeofenceAlerts } from "@/services/geofenceService";
import { getActiveTripsForTracking, getLiveDriverLocations } from "@/services/liveTrackingService";

/** Every figure on Home. Null means it could not be loaded, which is not the same as zero. */
export type HomeFigures = {
  cabsOnTrip: number | null;
  cabsOnTripLive: number | null;
  driversToApprove: number | null;
  geofenceAlerts: number | null;
  receivedThisMonth: number | null;
  students: number | null;
  drivers: number | null;
  schools: number | null;
  confirmedBookings: number | null;
};

const EXACT = { count: "exact", head: true } as const;

type CountAnswer = { count: number | null; error: unknown };

/** Rows still in use: deleting one only stamps deleted_at, which the generated types do not list yet. */
function countInUse(table: "drivers" | "students" | "schools", idColumn: string) {
  return (supabase as any).from(table).select(idColumn, EXACT).is("deleted_at", null);
}

async function countOf(query: PromiseLike<CountAnswer>): Promise<number> {
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

async function cabsOnTrip() {
  const [trips, locations] = await Promise.all([getActiveTripsForTracking(), getLiveDriverLocations()]);
  const onTrip = new Set(trips.map((trip) => trip.driver_id));
  const live = locations.filter((driver) => driver.is_live && onTrip.has(driver.driver_id));
  return { total: onTrip.size, live: live.length };
}

/** Completed payments only: pending, failed and refunded ones are not money received. */
async function receivedThisMonth() {
  const now = new Date();
  const { data, error } = await supabase
    .from("payments")
    .select("amount")
    .eq("status", "completed")
    .gte("payment_date", new Date(now.getFullYear(), now.getMonth(), 1).toISOString());
  if (error) throw error;
  return (data || []).reduce((sum, payment) => sum + Number(payment.amount), 0);
}

export async function getHomeFigures(): Promise<HomeFigures> {
  const orNull = async <T>(work: Promise<T>): Promise<T | null> => {
    try {
      return await work;
    } catch (error) {
      console.error("A Home figure could not be loaded:", error);
      return null;
    }
  };

  const [onTrip, toApprove, alerts, received, students, drivers, schools, bookings] = await Promise.all([
    orNull(cabsOnTrip()),
    orNull(countOf(countInUse("drivers", "driver_id").eq("is_verified", false))),
    orNull(getGeofenceAlerts({ openOnly: true, limit: 100 })),
    orNull(receivedThisMonth()),
    orNull(countOf(countInUse("students", "student_id"))),
    orNull(countOf(countInUse("drivers", "driver_id"))),
    orNull(countOf(countInUse("schools", "school_id"))),
    orNull(countOf(supabase.from("bookings").select("booking_id", EXACT).eq("status", "confirmed"))),
  ]);

  return {
    cabsOnTrip: onTrip?.total ?? null,
    cabsOnTripLive: onTrip?.live ?? null,
    driversToApprove: toApprove,
    geofenceAlerts: alerts?.length ?? null,
    receivedThisMonth: received,
    students,
    drivers,
    schools,
    confirmedBookings: bookings,
  };
}
