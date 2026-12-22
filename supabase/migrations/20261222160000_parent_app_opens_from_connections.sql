-- App insights: also count a parent as using the app when their app has any live
-- connection open. Login sessions alone miss opens where the login was not due
-- for renewal. Run AFTER 20261222120000_parent_app_insights.sql.

CREATE OR REPLACE FUNCTION public.parent_app_check_maps()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v RECORD;
BEGIN
  FOR v IN
    SELECT DISTINCT x.user_id, x.driver_id
    FROM (
      SELECT (s.claims ->> 'sub')::uuid AS user_id,
             (to_jsonb(s.filters) -> 0 ->> 'value')::bigint AS driver_id
      FROM realtime.subscription s
      WHERE s.entity = 'public.driver_locations'::regclass
        AND s.claims ->> 'sub' IS NOT NULL
        AND to_jsonb(s.filters) -> 0 ->> 'column_name' = 'driver_id'
        AND to_jsonb(s.filters) -> 0 ->> 'value' ~ '^\d+$'
    ) x
    -- Drivers and staff listen to the same table: keep parents only.
    WHERE EXISTS (SELECT 1 FROM students st WHERE st.user_id = x.user_id AND st.deleted_at IS NULL)
  LOOP
    PERFORM parent_app_record_event(v.user_id, 'map', v.driver_id);
  END LOOP;

  -- Any live connection means the app is open: the home screen holds one.
  INSERT INTO parent_app_active_days AS d (user_id, day)
  SELECT DISTINCT (s.claims ->> 'sub')::uuid, (now() AT TIME ZONE 'Asia/Kolkata')::date
  FROM realtime.subscription s
  WHERE s.claims ->> 'sub' IS NOT NULL
    AND EXISTS (SELECT 1 FROM students st
      WHERE st.user_id = (s.claims ->> 'sub')::uuid AND st.deleted_at IS NULL)
  ON CONFLICT (user_id, day) DO UPDATE SET last_seen_at = now();

  UPDATE parent_app_tracking_status SET map_checked_at = now(), map_error = NULL WHERE id = 1;
EXCEPTION WHEN OTHERS THEN
  UPDATE parent_app_tracking_status SET map_error = SQLERRM WHERE id = 1;
END;
$$;

SELECT public.parent_app_check_maps();

-- Health check: errors should be empty.
SELECT t.map_error, t.sessions_error,
  (SELECT COUNT(*) FROM public.parent_app_active_days
    WHERE day = (now() AT TIME ZONE 'Asia/Kolkata')::date) AS parents_today,
  (SELECT COUNT(DISTINCT r.claims ->> 'sub') FROM realtime.subscription r
    WHERE EXISTS (SELECT 1 FROM public.students st
      WHERE st.user_id::text = r.claims ->> 'sub' AND st.deleted_at IS NULL)) AS parents_connected_now,
  (SELECT COUNT(DISTINCT n.user_id) FROM public.notifications n
    JOIN public.students st ON st.user_id = n.user_id AND st.deleted_at IS NULL
    WHERE n.read_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')
  ) AS parents_who_opened_an_alert_today
FROM public.parent_app_tracking_status t;
