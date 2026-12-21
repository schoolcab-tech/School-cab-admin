-- ============================================================================
-- Ops logins: STEP 1 ONLY (run this first, then 20261221130100_ops_logins.sql)
--
-- Supabase SQL Editor: paste this, click Run, wait for success, then run step 2.
-- PostgreSQL requires the new app_role value to be committed before it is used.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumlabel = 'ops'
      AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'app_role')
  ) THEN
    ALTER TYPE public.app_role ADD VALUE 'ops';
  END IF;
END
$$;
