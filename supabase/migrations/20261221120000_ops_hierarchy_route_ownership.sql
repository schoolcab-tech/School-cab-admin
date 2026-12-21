-- Ops hierarchy and route ownership (phase 1 of "ownership, alerts and escalation").
--
-- * ops_people: the operations team. Names, emails, Slack IDs and reporting lines
--   are synced from the Mukman internal portal every 15 minutes (ops-reporting-sync).
--   The ops role (field executive, senior, management) is set here in master admin.
-- * route_ownership: each route (one driver's trip schedule at one school) has exactly
--   one active owner. History is kept: a reassignment closes the old row.
-- * ops_delegations: leave cover. Alerts and visibility move to the cover person
--   for that window.
--
-- Additive only. Nothing existing is changed.

CREATE TABLE IF NOT EXISTS public.ops_people (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mukman_user_id UUID UNIQUE,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  slack_user_id TEXT NOT NULL DEFAULT '',
  ops_role TEXT CHECK (ops_role IN ('field_exec', 'senior', 'management')),
  manager_id UUID REFERENCES public.ops_people (id) ON DELETE SET NULL,
  auth_user_id UUID UNIQUE REFERENCES auth.users (id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ops_people_email_idx ON public.ops_people (lower(email)) WHERE email IS NOT NULL AND email <> '';
CREATE INDEX IF NOT EXISTS ops_people_manager_idx ON public.ops_people (manager_id);

-- Every change of manager, so open alerts and reports can be explained later.
CREATE TABLE IF NOT EXISTS public.ops_reporting_history (
  id BIGSERIAL PRIMARY KEY,
  person_id UUID NOT NULL REFERENCES public.ops_people (id) ON DELETE CASCADE,
  old_manager_id UUID REFERENCES public.ops_people (id) ON DELETE SET NULL,
  new_manager_id UUID REFERENCES public.ops_people (id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'mukman_sync',
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.route_ownership (
  id BIGSERIAL PRIMARY KEY,
  driver_id BIGINT NOT NULL,
  school_id BIGINT NOT NULL,
  owner_id UUID NOT NULL REFERENCES public.ops_people (id),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  assigned_by UUID REFERENCES auth.users (id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

-- Exactly one active owner per route.
CREATE UNIQUE INDEX IF NOT EXISTS route_ownership_active_idx
  ON public.route_ownership (driver_id, school_id) WHERE effective_to IS NULL;
CREATE INDEX IF NOT EXISTS route_ownership_owner_idx
  ON public.route_ownership (owner_id) WHERE effective_to IS NULL;

CREATE TABLE IF NOT EXISTS public.ops_delegations (
  id BIGSERIAL PRIMARY KEY,
  from_id UUID NOT NULL REFERENCES public.ops_people (id) ON DELETE CASCADE,
  to_id UUID NOT NULL REFERENCES public.ops_people (id) ON DELETE CASCADE,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES auth.users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CHECK (from_id <> to_id)
);

CREATE INDEX IF NOT EXISTS ops_delegations_window_idx ON public.ops_delegations (from_id, start_at, end_at);

CREATE TABLE IF NOT EXISTS public.ops_sync_runs (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  ok BOOLEAN,
  people_seen INTEGER NOT NULL DEFAULT 0,
  people_created INTEGER NOT NULL DEFAULT 0,
  people_updated INTEGER NOT NULL DEFAULT 0,
  managers_changed INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT ''
);

-- ---------------------------------------------------------------------------
-- Access: platform admins (master admin / admin) manage everything here.
-- Scoped access for field executives and seniors comes in phase 2.
-- ---------------------------------------------------------------------------

ALTER TABLE public.ops_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_reporting_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.route_ownership ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_sync_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ops_people_admin ON public.ops_people;
CREATE POLICY ops_people_admin ON public.ops_people FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS ops_reporting_history_admin ON public.ops_reporting_history;
CREATE POLICY ops_reporting_history_admin ON public.ops_reporting_history FOR SELECT TO authenticated
  USING (public.is_platform_admin());
DROP POLICY IF EXISTS route_ownership_admin_read ON public.route_ownership;
CREATE POLICY route_ownership_admin_read ON public.route_ownership FOR SELECT TO authenticated
  USING (public.is_platform_admin());
DROP POLICY IF EXISTS ops_delegations_admin ON public.ops_delegations;
CREATE POLICY ops_delegations_admin ON public.ops_delegations FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS ops_sync_runs_admin ON public.ops_sync_runs;
CREATE POLICY ops_sync_runs_admin ON public.ops_sync_runs FOR SELECT TO authenticated
  USING (public.is_platform_admin());

-- Ownership changes go through this function so the old row is always closed.
CREATE OR REPLACE FUNCTION public.assign_route_owners(
  p_routes JSONB,          -- [{"driver_id": 1, "school_id": 2}, ...]
  p_owner_id UUID,
  p_note TEXT DEFAULT ''
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_route JSONB;
  v_driver BIGINT;
  v_school BIGINT;
  v_count INTEGER := 0;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only master admin can assign route owners';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.ops_people WHERE id = p_owner_id AND is_active) THEN
    RAISE EXCEPTION 'Choose an active ops team member';
  END IF;
  FOR v_route IN SELECT * FROM jsonb_array_elements(COALESCE(p_routes, '[]'::jsonb)) LOOP
    v_driver := (v_route->>'driver_id')::BIGINT;
    v_school := (v_route->>'school_id')::BIGINT;
    IF EXISTS (
      SELECT 1 FROM public.route_ownership
      WHERE driver_id = v_driver AND school_id = v_school AND effective_to IS NULL AND owner_id = p_owner_id
    ) THEN
      CONTINUE;
    END IF;
    UPDATE public.route_ownership
      SET effective_to = v_now
      WHERE driver_id = v_driver AND school_id = v_school AND effective_to IS NULL;
    INSERT INTO public.route_ownership (driver_id, school_id, owner_id, effective_from, assigned_by, note)
      VALUES (v_driver, v_school, p_owner_id, v_now, auth.uid(), COALESCE(p_note, ''));
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.assign_route_owners(JSONB, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_route_owners(JSONB, UUID, TEXT) TO authenticated;

-- Who covers for a person right now (their delegate during a leave window, else themselves).
CREATE OR REPLACE FUNCTION public.ops_effective_assignee(p_person UUID, p_at TIMESTAMPTZ DEFAULT now())
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT d.to_id FROM public.ops_delegations d
      WHERE d.from_id = p_person AND p_at >= d.start_at AND p_at < d.end_at
      ORDER BY d.created_at DESC LIMIT 1),
    p_person
  );
$$;

-- ---------------------------------------------------------------------------
-- Sync from the Mukman portal every 15 minutes.
-- Store the portal's address and the shared secret once:
--   select vault.create_secret('https://<mukman-portal-domain>/api', 'mukman_api_url', 'Mukman portal API base URL');
--   select vault.create_secret('<same value as MUKMAN_SYNC_SECRET on the portal>', 'mukman_sync_secret', 'Shared secret for reporting-line sync');
-- 'ops_sync_secret' (generated here) lets the cron job call the edge function.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'ops_sync_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'ops_sync_secret',
      'Shared secret between the ops-reporting-sync cron job and edge function'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.ops_sync_config()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'mukman_api_url', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'mukman_api_url'),
    'mukman_sync_secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'mukman_sync_secret'),
    'ops_sync_secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ops_sync_secret')
  );
$$;

REVOKE ALL ON FUNCTION public.ops_sync_config() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_sync_config() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ops-reporting-sync') THEN
    PERFORM cron.unschedule('ops-reporting-sync');
  END IF;
END;
$$;

SELECT cron.schedule(
  'ops-reporting-sync',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/ops-reporting-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ops_sync_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
