-- The proximity trigger (auto pickup / drop near home, 10-5-2 min alerts) calls
-- public.calculate_distance_km, but the function is missing from the database,
-- so every location write logged "proximity_uncaught_error" and no student was
-- auto-marked. Same Haversine function as the driver repo's
-- 20250125000000_add_location_coordinates.sql, recreated in public.

CREATE OR REPLACE FUNCTION public.calculate_distance_km(
  lat1 NUMERIC,
  lng1 NUMERIC,
  lat2 NUMERIC,
  lng2 NUMERIC
)
RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN lat1 IS NULL OR lng1 IS NULL OR lat2 IS NULL OR lng2 IS NULL THEN NULL
    ELSE round((2 * 6371.0 * asin(sqrt(
      power(sin(radians((lat2 - lat1)::float8) / 2), 2)
      + cos(radians(lat1::float8)) * cos(radians(lat2::float8))
        * power(sin(radians((lng2 - lng1)::float8) / 2), 2)
    )))::numeric, 3)
  END;
$$;

GRANT EXECUTE ON FUNCTION public.calculate_distance_km(NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  TO anon, authenticated, service_role;
