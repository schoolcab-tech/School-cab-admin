-- Lets fleet owners and moderators watch dashcam feeds, school by school.
-- Additive: master admins, admins, school admins and parents keep their current access.
ALTER TABLE public.schools
  ADD COLUMN IF NOT EXISTS staff_dashcam_access boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.schools.staff_dashcam_access IS
  'When true, fleet owners (sub_admin) whose fleet has the cab, and the moderator of this school, can watch its dashcam feeds.';

UPDATE public.schools
SET staff_dashcam_access = true, livestream_enabled = true
WHERE school_id IN (115, 97);
