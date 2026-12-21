-- ============================================================================
-- Ops logins and "My routes" (phase 2 of "ownership, alerts and escalation").
-- Run AFTER 20261221130000_ops_role_step1.sql has succeeded.
--
-- * Ops team members sign in to the admin panel with the 'ops' role.
-- * They see only the routes in their scope:
--     field executive  -> routes they own
--     senior           -> their own routes plus everyone who reports to them (all levels)
--     management       -> every route
--   plus, during a leave cover, the routes of the person they cover for.
-- * Everything an ops user reads comes through the SECURITY DEFINER functions below,
--   so no existing table policy is loosened.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- People can be added by hand before the Mukman sync is set up.
-- The sync links them later by email (mukman_user_id stays empty until then,
-- and people without a mukman_user_id are never deactivated by the sync).

-- The signed-in user's ops person (null when not an active ops user).
CREATE OR REPLACE FUNCTION public.current_ops_person_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.id
  FROM public.ops_people p
  WHERE p.auth_user_id = auth.uid()
    AND p.is_active
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.current_ops_person_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_ops_person_id() TO authenticated;

-- Every ops person whose routes the signed-in user may see.
-- Platform admins and management see everyone.
CREATE OR REPLACE FUNCTION public.ops_visible_person_ids()
RETURNS SETOF UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_me UUID := public.current_ops_person_id();
BEGIN
  IF public.is_platform_admin()
     OR EXISTS (SELECT 1 FROM public.ops_people WHERE id = v_me AND ops_role = 'management') THEN
    RETURN QUERY SELECT id FROM public.ops_people;
    RETURN;
  END IF;
  IF v_me IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH RECURSIVE seeds AS (
    SELECT v_me AS id
    UNION
    SELECT d.from_id
    FROM public.ops_delegations d
    WHERE d.to_id = v_me AND now() >= d.start_at AND now() < d.end_at
  ),
  tree AS (
    SELECT s.id, 0 AS depth FROM seeds s
    UNION
    SELECT p.id, t.depth + 1
    FROM public.ops_people p
    JOIN tree t ON p.manager_id = t.id
    WHERE t.depth < 20
  )
  SELECT DISTINCT tree.id FROM tree;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_visible_person_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_visible_person_ids() TO authenticated;

-- Ops users may read the people in their scope (names for the owner filter)
-- and their own row.
DROP POLICY IF EXISTS ops_people_scope_read ON public.ops_people;
CREATE POLICY ops_people_scope_read ON public.ops_people FOR SELECT TO authenticated
  USING (auth_user_id = auth.uid() OR id IN (SELECT public.ops_visible_person_ids()));

-- "My routes": one row per route in scope, with the driver, the live location
-- and any trip running now.
CREATE OR REPLACE FUNCTION public.ops_my_routes()
RETURNS TABLE (
  driver_id BIGINT,
  school_id BIGINT,
  owner_id UUID,
  owner_name TEXT,
  covering BOOLEAN,
  driver_name TEXT,
  driver_phone TEXT,
  cab_number TEXT,
  school_name TEXT,
  morning_start_time TEXT,
  evening_start_time TEXT,
  schedule_active BOOLEAN,
  last_seen_at TIMESTAMPTZ,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  location_status TEXT,
  trip_session_id BIGINT,
  trip_type TEXT,
  trip_status TEXT,
  trip_started_at TIMESTAMPTZ,
  picked_up_count INTEGER,
  dropped_count INTEGER,
  total_students INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_me UUID := public.current_ops_person_id();
BEGIN
  IF NOT public.is_platform_admin() AND v_me IS NULL THEN
    RAISE EXCEPTION 'Only ops team members can see routes here';
  END IF;
  RETURN QUERY
  SELECT
    ro.driver_id::BIGINT,
    ro.school_id::BIGINT,
    ro.owner_id,
    op.name,
    (v_me IS NOT NULL AND ro.owner_id <> v_me AND EXISTS (
      SELECT 1 FROM public.ops_delegations d
      WHERE d.from_id = ro.owner_id AND d.to_id = v_me AND now() >= d.start_at AND now() < d.end_at
    )),
    dr.name::TEXT,
    dr.phone::TEXT,
    dr.cab_number::TEXT,
    sc.name::TEXT,
    sch.morning_start_time::TEXT,
    sch.evening_start_time::TEXT,
    COALESCE(sch.is_active, TRUE),
    loc.last_seen_at::TIMESTAMPTZ,
    loc.latitude::DOUBLE PRECISION,
    loc.longitude::DOUBLE PRECISION,
    loc.status::TEXT,
    trip.trip_session_id::BIGINT,
    trip.trip_type::TEXT,
    trip.status::TEXT,
    trip.actual_start_time::TIMESTAMPTZ,
    trip.picked_up_count::INTEGER,
    trip.dropped_count::INTEGER,
    trip.total_students::INTEGER
  FROM public.route_ownership ro
  JOIN public.ops_people op ON op.id = ro.owner_id
  LEFT JOIN public.drivers dr ON dr.driver_id = ro.driver_id
  LEFT JOIN public.schools sc ON sc.school_id = ro.school_id
  LEFT JOIN LATERAL (
    SELECT s.* FROM public.driver_trip_schedules s
    WHERE s.driver_id = ro.driver_id AND s.school_id = ro.school_id
    ORDER BY s.is_active DESC NULLS LAST, s.schedule_id DESC
    LIMIT 1
  ) sch ON TRUE
  LEFT JOIN LATERAL (
    SELECT l.* FROM public.active_driver_locations l
    WHERE l.driver_id = ro.driver_id
    ORDER BY l.last_seen_at DESC NULLS LAST
    LIMIT 1
  ) loc ON TRUE
  LEFT JOIN LATERAL (
    SELECT t.* FROM public.active_trip_sessions t
    WHERE t.driver_id = ro.driver_id AND t.school_id = ro.school_id
    ORDER BY t.actual_start_time DESC NULLS LAST
    LIMIT 1
  ) trip ON TRUE
  WHERE ro.effective_to IS NULL
    AND ro.owner_id IN (SELECT public.ops_visible_person_ids())
  ORDER BY sc.name, dr.name;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_my_routes() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_my_routes() TO authenticated;

-- Add an ops person by hand (before the Mukman sync is live).
CREATE OR REPLACE FUNCTION public.add_ops_person(
  p_name TEXT,
  p_email TEXT,
  p_phone TEXT DEFAULT '',
  p_ops_role TEXT DEFAULT 'field_exec'
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only master admin can add ops team members';
  END IF;
  IF COALESCE(trim(p_name), '') = '' THEN
    RAISE EXCEPTION 'Enter a name';
  END IF;
  IF p_email !~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' THEN
    RAISE EXCEPTION 'Enter a valid email';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ops_people WHERE lower(email) = lower(trim(p_email))) THEN
    RAISE EXCEPTION 'Someone with email % is already in the ops team', p_email;
  END IF;
  INSERT INTO public.ops_people (name, email, phone, ops_role, is_active)
  VALUES (trim(p_name), lower(trim(p_email)), COALESCE(p_phone, ''), NULLIF(p_ops_role, ''), TRUE)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.add_ops_person(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_ops_person(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- Create the sign-in for an ops person (same pattern as create_moderator_user).
-- The admin types the password in the admin panel; it is stored hashed only.
CREATE OR REPLACE FUNCTION public.create_ops_user(
  p_ops_person_id UUID,
  p_password TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, auth
AS $$
DECLARE
  v_person public.ops_people%ROWTYPE;
  v_user_id UUID;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only master admin can create ops logins';
  END IF;
  SELECT * INTO v_person FROM public.ops_people WHERE id = p_ops_person_id;
  IF NOT FOUND OR NOT v_person.is_active THEN
    RAISE EXCEPTION 'Choose an active ops team member';
  END IF;
  IF v_person.auth_user_id IS NOT NULL THEN
    RAISE EXCEPTION '% already has a login', v_person.name;
  END IF;
  IF COALESCE(v_person.email, '') = '' THEN
    RAISE EXCEPTION '% has no email yet', v_person.name;
  END IF;
  IF length(COALESCE(p_password, '')) < 8 THEN
    RAISE EXCEPTION 'Use a password of at least 8 characters';
  END IF;

  INSERT INTO auth.users (
    instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new,
    email_change_token_current, email_change, phone_change,
    phone_change_token, reauthentication_token
  ) VALUES (
    '00000000-0000-0000-0000-000000000000', gen_random_uuid(),
    'authenticated', 'authenticated', lower(v_person.email),
    extensions.crypt(p_password, extensions.gen_salt('bf')), NOW(),
    '{"provider":"email","providers":["email"]}',
    jsonb_build_object('full_name', v_person.name),
    NOW(), NOW(),
    '', '', '', '', '', '', '', ''
  )
  RETURNING id INTO v_user_id;

  INSERT INTO auth.identities (
    provider_id, user_id, identity_data, provider,
    last_sign_in_at, created_at, updated_at
  ) VALUES (
    v_user_id::text, v_user_id,
    jsonb_build_object('sub', v_user_id::text, 'email', lower(v_person.email)),
    'email', NOW(), NOW(), NOW()
  );

  -- A trigger on auth.users usually adds a 'user' role row; make it 'ops'.
  UPDATE public.user_roles
    SET role = 'ops'::public.app_role, updated_at = NOW()
    WHERE user_id = v_user_id;
  IF NOT FOUND THEN
    INSERT INTO public.user_roles (user_id, role) VALUES (v_user_id, 'ops'::public.app_role);
  END IF;

  UPDATE public.ops_people
    SET auth_user_id = v_user_id, updated_at = NOW()
    WHERE id = p_ops_person_id;

  RETURN json_build_object('success', true, 'user_id', v_user_id, 'email', lower(v_person.email));
EXCEPTION
  WHEN unique_violation THEN
    RAISE EXCEPTION 'A login with email % already exists', v_person.email;
END;
$$;

REVOKE ALL ON FUNCTION public.create_ops_user(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_ops_user(UUID, TEXT) TO authenticated;
