-- ============================================================================
-- Ops alerts with escalation (phase 3 of "ownership, alerts and escalation").
-- Run AFTER 20261221130100_ops_logins.sql.
--
-- * ops_alert_rules: the rule master. Each rule is off, shadow or live.
--     shadow -> alerts are recorded and visible to admins only (no one is chased).
--     live   -> alerts go to the route owner and escalate.
-- * Every 5 minutes, ops_run_alert_checks() looks at every rule:
--     - a new problem opens an alert at level 1, assigned to the route owner
--       (or their leave cover),
--     - a problem still there and not acknowledged after N checks (default 3)
--       moves up: level 2 = the owner's manager, level 3 = management,
--     - a problem that has cleared closes its alert by itself.
-- * First rules (both start in shadow):
--     TRIP_NOT_STARTED       a scheduled trip has not started 15 minutes after its time
--     ROUTE_GEOFENCE_BREACH  a cab on a trip is outside an active trip geofence
--
-- Notifications (Slack, WhatsApp fallback) come in the next phase; every
-- open/escalate/resolve is written to ops_alert_events for that.
-- Additive only.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.ops_alert_rules (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'shadow' CHECK (mode IN ('off', 'shadow', 'live')),
  severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  escalate_after_checks INTEGER NOT NULL DEFAULT 3 CHECK (escalate_after_checks BETWEEN 1 AND 50),
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID NULL
);

INSERT INTO public.ops_alert_rules (code, name, description, mode, severity, escalate_after_checks, params)
VALUES
  ('TRIP_NOT_STARTED', 'Trip not started',
   'A scheduled morning or evening trip has not started a set number of minutes after its scheduled time. Uses the driver''s trip schedule. School days come from the school''s auto-trip settings when it has them, otherwise from run_days here.',
   'shadow', 'high', 3,
   '{"grace_minutes": 15, "watch_minutes": 120, "run_days": [1,2,3,4,5,6]}'::jsonb),
  ('ROUTE_GEOFENCE_BREACH', 'Cab outside trip geofence',
   'A cab on an active trip is outside one of the trip geofences drawn on the Geofences page. Clears when the cab is back inside or the trip ends.',
   'shadow', 'high', 3,
   '{"lookback_hours": 12}'::jsonb)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.ops_alerts (
  id BIGSERIAL PRIMARY KEY,
  rule_code TEXT NOT NULL REFERENCES public.ops_alert_rules (code),
  dedupe_key TEXT NOT NULL,
  is_shadow BOOLEAN NOT NULL DEFAULT TRUE,
  title TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  driver_id BIGINT NULL,
  school_id BIGINT NULL,
  trip_session_id BIGINT NULL,
  owner_id UUID NULL REFERENCES public.ops_people (id) ON DELETE SET NULL,
  assignee_id UUID NULL REFERENCES public.ops_people (id) ON DELETE SET NULL,
  level SMALLINT NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 3),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  checks_seen INTEGER NOT NULL DEFAULT 1,
  checks_at_level INTEGER NOT NULL DEFAULT 1,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  escalated_at TIMESTAMPTZ NULL,
  acknowledged_at TIMESTAMPTZ NULL,
  acknowledged_by UUID NULL,
  resolved_at TIMESTAMPTZ NULL,
  resolved_by UUID NULL,
  resolution TEXT NOT NULL DEFAULT ''
);

-- One unresolved alert per problem.
CREATE UNIQUE INDEX IF NOT EXISTS ops_alerts_open_key_idx
  ON public.ops_alerts (dedupe_key) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS ops_alerts_opened_idx ON public.ops_alerts (opened_at DESC);
CREATE INDEX IF NOT EXISTS ops_alerts_assignee_idx ON public.ops_alerts (assignee_id) WHERE status <> 'resolved';

CREATE TABLE IF NOT EXISTS public.ops_alert_events (
  id BIGSERIAL PRIMARY KEY,
  alert_id BIGINT NOT NULL REFERENCES public.ops_alerts (id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('opened', 'escalated', 'acknowledged', 'resolved', 'cleared', 'notified')),
  level SMALLINT NULL,
  assignee_id UUID NULL,
  actor UUID NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ops_alert_events_alert_idx ON public.ops_alert_events (alert_id, created_at);

ALTER TABLE public.ops_alert_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_alert_events ENABLE ROW LEVEL SECURITY;

GRANT SELECT, UPDATE ON public.ops_alert_rules TO authenticated;

-- Rules: everyone signed in to the panel with access can read; only platform admins change them.
DROP POLICY IF EXISTS ops_alert_rules_read ON public.ops_alert_rules;
CREATE POLICY ops_alert_rules_read ON public.ops_alert_rules FOR SELECT TO authenticated
  USING (public.is_platform_admin() OR public.current_ops_person_id() IS NOT NULL);
DROP POLICY IF EXISTS ops_alert_rules_admin_update ON public.ops_alert_rules;
CREATE POLICY ops_alert_rules_admin_update ON public.ops_alert_rules FOR UPDATE TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
-- ops_alerts and ops_alert_events have no direct policies: they are read and
-- changed only through the functions below.

-- Who an alert goes to at a level, starting from the route owner.
--   1: the owner (or their leave cover)
--   2: the owner's manager (or their cover); management if there is none
--   3: management (NULL assignee = the management group)
CREATE OR REPLACE FUNCTION public.ops_alert_assignee(p_owner UUID, p_level INTEGER)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_manager UUID;
BEGIN
  IF p_owner IS NULL OR p_level >= 3 THEN
    RETURN NULL;
  END IF;
  IF p_level = 1 THEN
    RETURN public.ops_effective_assignee(p_owner);
  END IF;
  SELECT m.id INTO v_manager
  FROM public.ops_people p
  JOIN public.ops_people m ON m.id = p.manager_id AND m.is_active
  WHERE p.id = p_owner;
  IF v_manager IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN public.ops_effective_assignee(v_manager);
END;
$$;

-- The engine. Runs every 5 minutes from cron; safe to run by hand.
CREATE OR REPLACE FUNCTION public.ops_run_alert_checks()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_rule RECORD;
  v_hit RECORD;
  v_alert public.ops_alerts%ROWTYPE;
  v_opened INTEGER := 0;
  v_escalated INTEGER := 0;
  v_cleared INTEGER := 0;
  v_next_level INTEGER;
  v_assignee UUID;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS _ops_hits (
    rule_code TEXT, dedupe_key TEXT, title TEXT, details JSONB,
    driver_id BIGINT, school_id BIGINT, trip_session_id BIGINT
  ) ON COMMIT DROP;
  TRUNCATE _ops_hits;

  -- TRIP_NOT_STARTED
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'TRIP_NOT_STARTED' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT 'TRIP_NOT_STARTED',
      format('TRIP_NOT_STARTED:%s:%s:%s:%s', x.driver_id, x.school_id, x.trip_type, v_today),
      format('%s trip not started: %s at %s',
        CASE x.trip_type WHEN 'pickup' THEN 'Morning' ELSE 'Evening' END,
        COALESCE(x.driver_name, 'Driver ' || x.driver_id), COALESCE(x.school_name, 'School ' || x.school_id)),
      jsonb_build_object('trip_type', x.trip_type, 'scheduled_at', x.due_at, 'date', v_today,
        'cab_number', x.cab_number, 'driver_phone', x.driver_phone),
      x.driver_id, x.school_id, NULL
    FROM (
      SELECT s.driver_id::bigint AS driver_id, s.school_id::bigint AS school_id, leg.trip_type,
        ((v_today + leg.t) AT TIME ZONE 'Asia/Kolkata') AS due_at,
        d.name AS driver_name, d.cab_number, d.phone AS driver_phone, sc.name AS school_name
      FROM driver_trip_schedules s
      CROSS JOIN LATERAL (VALUES ('pickup', s.morning_start_time::time), ('drop', s.evening_start_time::time)) AS leg(trip_type, t)
      LEFT JOIN auto_trip_settings st ON st.school_id = s.school_id
      LEFT JOIN drivers d ON d.driver_id = s.driver_id
      LEFT JOIN schools sc ON sc.school_id = s.school_id
      WHERE COALESCE(s.is_active, TRUE)
        AND leg.t IS NOT NULL
        AND extract(isodow FROM v_today)::int = ANY (
          COALESCE(st.run_days::int[],
                   ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_rule.params->'run_days', '[1,2,3,4,5,6]'::jsonb))::int)))
        AND NOT (v_today = ANY (COALESCE(st.holidays, '{}'::date[])))
    ) x
    WHERE v_now >= x.due_at + make_interval(mins => COALESCE((v_rule.params->>'grace_minutes')::int, 15))
      AND v_now <  x.due_at + make_interval(mins => COALESCE((v_rule.params->>'watch_minutes')::int, 120))
      AND NOT EXISTS (
        SELECT 1 FROM trip_sessions t
        WHERE t.driver_id = x.driver_id
          AND t.school_id = x.school_id
          AND t.trip_type = x.trip_type
          AND COALESCE(t.actual_start_time, t.created_at) >= (v_today::timestamp AT TIME ZONE 'Asia/Kolkata')
      );
  END IF;

  -- ROUTE_GEOFENCE_BREACH: still outside, trip still running.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'ROUTE_GEOFENCE_BREACH' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT DISTINCT ON (st.trip_session_id, st.geofence_id)
      'ROUTE_GEOFENCE_BREACH',
      format('ROUTE_GEOFENCE_BREACH:%s:%s', st.trip_session_id, st.geofence_id),
      format('Cab outside %s: %s', COALESCE(a.geofence_name, g.name), COALESCE(a.driver_name, d.name, 'Driver ' || t.driver_id)),
      jsonb_build_object('geofence', COALESCE(a.geofence_name, g.name), 'distance_m', a.distance_m,
        'latitude', a.latitude, 'longitude', a.longitude, 'trip_type', t.trip_type,
        'cab_number', COALESCE(a.cab_number, d.cab_number), 'driver_phone', d.phone, 'exited_at', a.created_at),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM trip_geofence_state st
    JOIN trip_sessions t ON t.trip_session_id = st.trip_session_id
    LEFT JOIN trip_geofences g ON g.geofence_id = st.geofence_id
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN trip_geofence_alerts a
      ON a.trip_session_id = st.trip_session_id AND a.geofence_id = st.geofence_id
    WHERE st.is_outside
      AND t.actual_end_time IS NULL
      AND COALESCE(t.status, '') NOT IN ('completed', 'cancelled', 'ended')
      AND st.updated_at >= v_now - make_interval(hours => COALESCE((v_rule.params->>'lookback_hours')::int, 12))
    ORDER BY st.trip_session_id, st.geofence_id, a.created_at DESC NULLS LAST;
  END IF;

  -- Open new alerts, count repeats and escalate.
  FOR v_hit IN SELECT * FROM _ops_hits LOOP
    SELECT * INTO v_alert FROM ops_alerts WHERE dedupe_key = v_hit.dedupe_key AND status <> 'resolved';
    IF NOT FOUND THEN
      -- Someone already resolved this exact problem by hand: do not reopen it.
      IF EXISTS (SELECT 1 FROM ops_alerts WHERE dedupe_key = v_hit.dedupe_key AND resolved_by IS NOT NULL) THEN
        CONTINUE;
      END IF;
      INSERT INTO ops_alerts (rule_code, dedupe_key, is_shadow, title, details, driver_id, school_id,
                              trip_session_id, owner_id, assignee_id, level, opened_at, last_seen_at)
      SELECT v_hit.rule_code, v_hit.dedupe_key, r.mode = 'shadow', v_hit.title, v_hit.details,
             v_hit.driver_id, v_hit.school_id, v_hit.trip_session_id,
             ro.owner_id, public.ops_alert_assignee(ro.owner_id, 1), 1, v_now, v_now
      FROM ops_alert_rules r
      LEFT JOIN route_ownership ro
        ON ro.driver_id = v_hit.driver_id AND ro.school_id = v_hit.school_id AND ro.effective_to IS NULL
      WHERE r.code = v_hit.rule_code
      RETURNING * INTO v_alert;
      INSERT INTO ops_alert_events (alert_id, event, level, assignee_id)
        VALUES (v_alert.id, 'opened', 1, v_alert.assignee_id);
      v_opened := v_opened + 1;
      CONTINUE;
    END IF;

    UPDATE ops_alerts
      SET checks_seen = checks_seen + 1, checks_at_level = checks_at_level + 1,
          last_seen_at = v_now, details = v_hit.details
      WHERE id = v_alert.id
      RETURNING * INTO v_alert;

    IF v_alert.status = 'open' AND v_alert.level < 3 AND v_alert.checks_at_level >= (
      SELECT escalate_after_checks FROM ops_alert_rules WHERE code = v_alert.rule_code
    ) THEN
      v_next_level := v_alert.level + 1;
      v_assignee := public.ops_alert_assignee(v_alert.owner_id, v_next_level);
      -- No manager above the owner: go straight to management.
      IF v_next_level = 2 AND v_assignee IS NULL THEN
        v_next_level := 3;
      END IF;
      UPDATE ops_alerts
        SET level = v_next_level, assignee_id = v_assignee, checks_at_level = 0, escalated_at = v_now
        WHERE id = v_alert.id;
      INSERT INTO ops_alert_events (alert_id, event, level, assignee_id)
        VALUES (v_alert.id, 'escalated', v_next_level, v_assignee);
      v_escalated := v_escalated + 1;
    END IF;
  END LOOP;

  -- Close alerts whose problem is gone (or whose rule was switched off).
  FOR v_alert IN
    SELECT a.* FROM ops_alerts a
    WHERE a.status <> 'resolved'
      AND NOT EXISTS (SELECT 1 FROM _ops_hits h WHERE h.dedupe_key = a.dedupe_key)
  LOOP
    UPDATE ops_alerts
      SET status = 'resolved', resolved_at = v_now, resolution = 'Cleared by itself'
      WHERE id = v_alert.id;
    INSERT INTO ops_alert_events (alert_id, event, level, assignee_id, note)
      VALUES (v_alert.id, 'cleared', v_alert.level, v_alert.assignee_id, 'Condition no longer true');
    v_cleared := v_cleared + 1;
  END LOOP;

  RETURN jsonb_build_object('opened', v_opened, 'escalated', v_escalated, 'cleared', v_cleared);
END;
$$;

REVOKE ALL ON FUNCTION public.ops_run_alert_checks() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_alert_assignee(UUID, INTEGER) FROM PUBLIC, anon, authenticated;

-- Alerts for the signed-in user.
--   Ops users: live alerts on routes in their scope, or assigned to them,
--   and (management) every level-3 alert.
--   Platform admins: everything, shadow included.
CREATE OR REPLACE FUNCTION public.ops_list_alerts(p_include_resolved BOOLEAN DEFAULT FALSE, p_days INTEGER DEFAULT 7)
RETURNS TABLE (
  id BIGINT, rule_code TEXT, rule_name TEXT, is_shadow BOOLEAN, title TEXT, details JSONB,
  driver_id BIGINT, school_id BIGINT, trip_session_id BIGINT,
  owner_id UUID, owner_name TEXT, assignee_id UUID, assignee_name TEXT,
  level SMALLINT, status TEXT, checks_seen INTEGER,
  opened_at TIMESTAMPTZ, last_seen_at TIMESTAMPTZ, escalated_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ, resolved_at TIMESTAMPTZ, resolution TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin BOOLEAN := public.is_platform_admin();
  v_me UUID := public.current_ops_person_id();
  v_mgmt BOOLEAN;
BEGIN
  IF NOT v_admin AND v_me IS NULL THEN
    RAISE EXCEPTION 'Only ops team members can see alerts';
  END IF;
  SELECT ops_role = 'management' INTO v_mgmt FROM ops_people WHERE ops_people.id = v_me;
  RETURN QUERY
  SELECT a.id, a.rule_code, r.name, a.is_shadow, a.title, a.details,
         a.driver_id, a.school_id, a.trip_session_id,
         a.owner_id, o.name, a.assignee_id,
         COALESCE(s.name, CASE WHEN a.level = 3 THEN 'Management' END),
         a.level, a.status, a.checks_seen,
         a.opened_at, a.last_seen_at, a.escalated_at, a.acknowledged_at, a.resolved_at, a.resolution
  FROM ops_alerts a
  JOIN ops_alert_rules r ON r.code = a.rule_code
  LEFT JOIN ops_people o ON o.id = a.owner_id
  LEFT JOIN ops_people s ON s.id = a.assignee_id
  WHERE (p_include_resolved OR a.status <> 'resolved')
    AND a.opened_at >= now() - make_interval(days => GREATEST(1, LEAST(COALESCE(p_days, 7), 90)))
    AND (
      v_admin
      OR (NOT a.is_shadow AND (
            a.assignee_id = v_me
         OR a.owner_id IN (SELECT public.ops_visible_person_ids())
         OR (COALESCE(v_mgmt, FALSE) AND a.level = 3)))
    )
  ORDER BY (a.status = 'resolved'), a.level DESC, a.opened_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_list_alerts(BOOLEAN, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_list_alerts(BOOLEAN, INTEGER) TO authenticated;

CREATE OR REPLACE FUNCTION public.ops_alert_history(p_alert_id BIGINT)
RETURNS TABLE (event TEXT, level SMALLINT, assignee_name TEXT, note TEXT, created_at TIMESTAMPTZ)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ops_list_alerts(TRUE, 90) l WHERE l.id = p_alert_id) THEN
    RAISE EXCEPTION 'Alert not found';
  END IF;
  RETURN QUERY
  SELECT e.event, e.level, COALESCE(p.name, CASE WHEN e.level = 3 THEN 'Management' END), e.note, e.created_at
  FROM ops_alert_events e
  LEFT JOIN ops_people p ON p.id = e.assignee_id
  WHERE e.alert_id = p_alert_id
  ORDER BY e.created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_alert_history(BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_alert_history(BIGINT) TO authenticated;

-- Acknowledge (stops escalation) or resolve with a note.
CREATE OR REPLACE FUNCTION public.ops_update_alert(p_alert_id BIGINT, p_action TEXT, p_note TEXT DEFAULT '')
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_alert public.ops_alerts%ROWTYPE;
BEGIN
  IF p_action NOT IN ('acknowledge', 'resolve') THEN
    RAISE EXCEPTION 'Unknown action %', p_action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.ops_list_alerts(FALSE, 90) l WHERE l.id = p_alert_id) THEN
    RAISE EXCEPTION 'Alert not found or already resolved';
  END IF;
  SELECT * INTO v_alert FROM ops_alerts WHERE id = p_alert_id FOR UPDATE;
  IF p_action = 'resolve' AND COALESCE(trim(p_note), '') = '' THEN
    RAISE EXCEPTION 'Add a note saying what was done';
  END IF;
  IF p_action = 'acknowledge' THEN
    IF v_alert.status <> 'open' THEN
      RAISE EXCEPTION 'Alert is already acknowledged';
    END IF;
    UPDATE ops_alerts SET status = 'acknowledged', acknowledged_at = now(), acknowledged_by = auth.uid()
      WHERE id = p_alert_id;
    INSERT INTO ops_alert_events (alert_id, event, level, assignee_id, actor, note)
      VALUES (p_alert_id, 'acknowledged', v_alert.level, v_alert.assignee_id, auth.uid(), COALESCE(p_note, ''));
  ELSE
    UPDATE ops_alerts SET status = 'resolved', resolved_at = now(), resolved_by = auth.uid(), resolution = trim(p_note)
      WHERE id = p_alert_id;
    INSERT INTO ops_alert_events (alert_id, event, level, assignee_id, actor, note)
      VALUES (p_alert_id, 'resolved', v_alert.level, v_alert.assignee_id, auth.uid(), trim(p_note));
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_update_alert(BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_update_alert(BIGINT, TEXT, TEXT) TO authenticated;

-- Run every 5 minutes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ops-alert-checks') THEN
    PERFORM cron.unschedule('ops-alert-checks');
  END IF;
END;
$$;

SELECT cron.schedule('ops-alert-checks', '*/5 * * * *', $$ SELECT public.ops_run_alert_checks(); $$);
