-- ============================================================================
-- Ops alert report (phase 5).
-- Run AFTER 20261221170000_ops_alert_slack.sql.
--
-- ops_alert_report(from, to, include_shadow): one row per route owner with
-- how many alerts they had, how fast they were acknowledged, how many
-- escalated, how they were closed. A second set of rows (owner_id NULL,
-- rule_code set) gives the same per rule. Dates are India dates.
-- Admins and management see everyone; seniors see their own team;
-- field executives see themselves.
-- A daily summary goes to the Slack escalation channel at 8 PM India time.
-- Additive only.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.ops_alert_report(
  p_from DATE,
  p_to DATE,
  p_include_shadow BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
  group_kind TEXT,          -- 'owner' or 'rule'
  owner_id UUID,
  owner_name TEXT,
  rule_code TEXT,
  rule_name TEXT,
  total INTEGER,
  still_open INTEGER,
  acknowledged INTEGER,
  escalated INTEGER,
  reached_management INTEGER,
  resolved_by_hand INTEGER,
  cleared_by_itself INTEGER,
  median_ack_minutes NUMERIC,
  median_open_minutes NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin BOOLEAN := public.is_platform_admin();
  v_me UUID := public.current_ops_person_id();
  v_from TIMESTAMPTZ := (p_from::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_to TIMESTAMPTZ := ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
BEGIN
  -- auth.uid() is NULL for the service role (daily Slack summary): allow it.
  IF auth.uid() IS NOT NULL AND NOT v_admin AND v_me IS NULL THEN
    RAISE EXCEPTION 'Only ops team members can see the report';
  END IF;
  IF p_to < p_from OR p_to - p_from > 92 THEN
    RAISE EXCEPTION 'Choose a range of up to 3 months';
  END IF;

  RETURN QUERY
  WITH scoped AS (
    SELECT a.*,
      (SELECT MIN(e.created_at) FROM ops_alert_events e WHERE e.alert_id = a.id AND e.event = 'escalated') AS first_escalated_at,
      EXISTS (SELECT 1 FROM ops_alert_events e WHERE e.alert_id = a.id AND e.event = 'escalated' AND e.level = 3) AS hit_l3,
      EXISTS (SELECT 1 FROM ops_alert_events e WHERE e.alert_id = a.id AND e.event = 'escalated') AS was_escalated
    FROM ops_alerts a
    WHERE a.opened_at >= v_from AND a.opened_at < v_to
      AND a.dedupe_key NOT LIKE 'TEST:%'
      AND (p_include_shadow OR NOT a.is_shadow)
      AND (
        auth.uid() IS NULL OR v_admin
        OR a.owner_id IN (SELECT public.ops_visible_person_ids())
        OR a.assignee_id = v_me
      )
  ),
  measured AS (
    SELECT s.*,
      EXTRACT(EPOCH FROM (s.acknowledged_at - s.opened_at)) / 60.0 AS ack_min,
      EXTRACT(EPOCH FROM (COALESCE(s.resolved_at, now()) - s.opened_at)) / 60.0 AS open_min
    FROM scoped s
  )
  SELECT 'owner'::TEXT, m.owner_id, COALESCE(p.name, 'No owner'), NULL::TEXT, NULL::TEXT,
    COUNT(*)::INT,
    COUNT(*) FILTER (WHERE m.status <> 'resolved')::INT,
    COUNT(*) FILTER (WHERE m.acknowledged_at IS NOT NULL)::INT,
    COUNT(*) FILTER (WHERE m.was_escalated)::INT,
    COUNT(*) FILTER (WHERE m.hit_l3)::INT,
    COUNT(*) FILTER (WHERE m.status = 'resolved' AND m.resolved_by IS NOT NULL)::INT,
    COUNT(*) FILTER (WHERE m.status = 'resolved' AND m.resolved_by IS NULL)::INT,
    ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY m.ack_min))::NUMERIC, 1),
    ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY m.open_min))::NUMERIC, 1)
  FROM measured m
  LEFT JOIN ops_people p ON p.id = m.owner_id
  GROUP BY m.owner_id, p.name
  UNION ALL
  SELECT 'rule'::TEXT, NULL::UUID, NULL::TEXT, m.rule_code, r.name,
    COUNT(*)::INT,
    COUNT(*) FILTER (WHERE m.status <> 'resolved')::INT,
    COUNT(*) FILTER (WHERE m.acknowledged_at IS NOT NULL)::INT,
    COUNT(*) FILTER (WHERE m.was_escalated)::INT,
    COUNT(*) FILTER (WHERE m.hit_l3)::INT,
    COUNT(*) FILTER (WHERE m.status = 'resolved' AND m.resolved_by IS NOT NULL)::INT,
    COUNT(*) FILTER (WHERE m.status = 'resolved' AND m.resolved_by IS NULL)::INT,
    ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY m.ack_min))::NUMERIC, 1),
    ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY m.open_min))::NUMERIC, 1)
  FROM measured m
  JOIN ops_alert_rules r ON r.code = m.rule_code
  GROUP BY m.rule_code, r.name
  ORDER BY 1, 6 DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_alert_report(DATE, DATE, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_alert_report(DATE, DATE, BOOLEAN) TO authenticated, service_role;

-- Daily summary in Slack at 8 PM India time (14:30 UTC).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ops-alert-daily-summary') THEN
    PERFORM cron.unschedule('ops-alert-daily-summary');
  END IF;
END;
$$;

SELECT cron.schedule(
  'ops-alert-daily-summary',
  '30 14 * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/ops-alert-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ops_sync_secret')
    ),
    body := '{"daily_summary": true}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
