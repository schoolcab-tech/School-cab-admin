-- Per-vehicle switch that lets parents hear the dashcam's cabin audio.
-- Only applies when parent_dashcam_enabled is on for the cab (and the school
-- has livestream_enabled). Off means parents get video only.
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS parent_dashcam_audio boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.vehicles.parent_dashcam_audio IS
  'When true (and parent_dashcam_enabled is on), parents on this cab can hear the dashcam''s cabin audio.';
