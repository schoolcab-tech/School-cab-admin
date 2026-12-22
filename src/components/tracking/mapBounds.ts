import type { DriverLiveLocation } from "@/services/liveTrackingService";

export type LatLng = [number, number];

const RECENT_MIN = 24 * 60;
/** A cab further than this from the others is not in the same city. */
const OUTLIER_KM = 200;
const KM_PER_DEGREE = 111;

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Leaves out a stray point, such as a test phone abroad, that would zoom the map out to the whole world. */
export function withoutOutliers(points: LatLng[]): LatLng[] {
  if (points.length < 3) return points;
  const lat = median(points.map((point) => point[0]));
  const lng = median(points.map((point) => point[1]));
  const lngScale = Math.cos((lat * Math.PI) / 180);
  return points.filter(
    (point) => Math.hypot(point[0] - lat, (point[1] - lng) * lngScale) * KM_PER_DEGREE <= OUTLIER_KM
  );
}

/**
 * The points the map should open on: cabs sending location now. If there are
 * none, cabs seen in the last day, and if there are none of those either, all.
 */
export function pointsToFit(
  drivers: Pick<DriverLiveLocation, "latitude" | "longitude" | "is_live" | "minutes_since_last_seen">[]
): LatLng[] {
  const live = drivers.filter((driver) => driver.is_live);
  const recent = drivers.filter((driver) => driver.minutes_since_last_seen <= RECENT_MIN);
  const chosen = live.length > 0 ? live : recent.length > 0 ? recent : drivers;
  return withoutOutliers(chosen.map((driver): LatLng => [driver.latitude, driver.longitude]));
}
