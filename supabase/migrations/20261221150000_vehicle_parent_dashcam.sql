-- Per-vehicle switch for showing the dashcam to parents.
-- Parents see a cab's dashcam only when the school's livestream_enabled is on
-- AND this switch is on. Admins can always watch, with audio.
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS parent_dashcam_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.vehicles.parent_dashcam_enabled IS
  'When true (and the school has livestream_enabled), parents can watch this cab''s dashcam, video only.';

-- Keep today's behaviour for cabs that already stream from a dashcam.
UPDATE public.vehicles
SET parent_dashcam_enabled = true
WHERE tracking_source = 'dashcam'
  AND dashcam_imei IS NOT NULL
  AND deleted_at IS NULL;

-- The player endpoints now open a per-cab session with the provider's API key,
-- so the config also returns that key (service role only, as before).
CREATE OR REPLACE FUNCTION public.tracking_player_config(p_slug TEXT)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'slug', p.slug,
    'gps_base_url', p.gps_base_url,
    'player_base_url', p.player_base_url,
    'ws_url', p.ws_url,
    'video_token', (SELECT decrypted_secret FROM vault.decrypted_secrets s WHERE s.name = p.video_token_secret),
    'api_key', (SELECT decrypted_secret FROM vault.decrypted_secrets s WHERE s.name = p.api_key_secret)
  )
  FROM public.tracking_providers p
  WHERE p.slug = p_slug;
$$;

REVOKE ALL ON FUNCTION public.tracking_player_config(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracking_player_config(TEXT) TO service_role;
