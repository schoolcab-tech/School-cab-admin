-- ============================================================================
-- Website leads (contact form and booking form): admins only.
--
-- Before: every signed-in account, parents and drivers included, could read and
-- permanently delete the leads, and the admin panel's delete changed nothing,
-- because it is an UPDATE (deleted_at) and no policy allowed UPDATE.
-- After: admin and master_admin can read and soft-delete. Nobody can hard-delete
-- through the API. The website forms still insert as anon. service_role (the
-- TeleCRM function) bypasses these policies.
-- Safe to rerun.
-- ============================================================================

BEGIN;

ALTER TABLE public.website_contact_form_response ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_lead_booking ENABLE ROW LEVEL SECURITY;

-- Contact form
DROP POLICY IF EXISTS "Allow authenticated users to read contact responses" ON public.website_contact_form_response;
DROP POLICY IF EXISTS "Allow authenticated users to delete contact responses" ON public.website_contact_form_response;
DROP POLICY IF EXISTS "Allow public inserts" ON public.website_contact_form_response;
DROP POLICY IF EXISTS "Admins read website leads" ON public.website_contact_form_response;
DROP POLICY IF EXISTS "Admins update website leads" ON public.website_contact_form_response;

CREATE POLICY "Allow public inserts" ON public.website_contact_form_response
  FOR INSERT TO anon
  WITH CHECK (deleted_at IS NULL AND telecrm_pushed_at IS NULL AND telecrm_error IS NULL);
CREATE POLICY "Admins read website leads" ON public.website_contact_form_response
  FOR SELECT TO authenticated USING ((SELECT public.is_platform_admin()));
CREATE POLICY "Admins update website leads" ON public.website_contact_form_response
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_platform_admin())) WITH CHECK ((SELECT public.is_platform_admin()));

-- Booking form
DROP POLICY IF EXISTS "Allow authenticated users to read leads" ON public.website_lead_booking;
DROP POLICY IF EXISTS "Allow authenticated users to delete leads" ON public.website_lead_booking;
DROP POLICY IF EXISTS "Allow public inserts" ON public.website_lead_booking;
DROP POLICY IF EXISTS "Admins read website leads" ON public.website_lead_booking;
DROP POLICY IF EXISTS "Admins update website leads" ON public.website_lead_booking;

CREATE POLICY "Allow public inserts" ON public.website_lead_booking
  FOR INSERT TO anon WITH CHECK (deleted_at IS NULL);
CREATE POLICY "Admins read website leads" ON public.website_lead_booking
  FOR SELECT TO authenticated USING ((SELECT public.is_platform_admin()));
CREATE POLICY "Admins update website leads" ON public.website_lead_booking
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_platform_admin())) WITH CHECK ((SELECT public.is_platform_admin()));

COMMIT;

-- ROLLBACK (the policies as they were on 2026-12-29):
-- BEGIN;
-- DROP POLICY IF EXISTS "Allow public inserts" ON public.website_contact_form_response;
-- DROP POLICY IF EXISTS "Admins read website leads" ON public.website_contact_form_response;
-- DROP POLICY IF EXISTS "Admins update website leads" ON public.website_contact_form_response;
-- CREATE POLICY "Allow public inserts" ON public.website_contact_form_response FOR INSERT TO anon WITH CHECK (true);
-- CREATE POLICY "Allow authenticated users to read contact responses" ON public.website_contact_form_response FOR SELECT TO authenticated USING (true);
-- CREATE POLICY "Allow authenticated users to delete contact responses" ON public.website_contact_form_response FOR DELETE TO authenticated USING (true);
-- DROP POLICY IF EXISTS "Allow public inserts" ON public.website_lead_booking;
-- DROP POLICY IF EXISTS "Admins read website leads" ON public.website_lead_booking;
-- DROP POLICY IF EXISTS "Admins update website leads" ON public.website_lead_booking;
-- CREATE POLICY "Allow public inserts" ON public.website_lead_booking FOR INSERT TO anon WITH CHECK (true);
-- CREATE POLICY "Allow authenticated users to read leads" ON public.website_lead_booking FOR SELECT TO authenticated USING (true);
-- CREATE POLICY "Allow authenticated users to delete leads" ON public.website_lead_booking FOR DELETE TO authenticated USING (true);
-- COMMIT;
