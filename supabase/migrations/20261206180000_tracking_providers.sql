-- A dashcam account is a provider row. The API key and video JWT stay in Vault,
-- named by api_key_secret and video_token_secret. Nothing secret is stored here.

CREATE TABLE IF NOT EXISTS public.tracking_providers (
  slug TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  gps_base_url TEXT NOT NULL,
  player_base_url TEXT NOT NULL,
  ws_url TEXT NOT NULL,
  api_key_secret TEXT NOT NULL,
  video_token_secret TEXT NOT NULL
);

INSERT INTO public.tracking_providers (
  slug, label, gps_base_url, player_base_url, ws_url, api_key_secret, video_token_secret
) VALUES
  (
    'traqcare',
    'Traqcare',
    'https://a1.traqcare.com/v2.12',
    'https://video.traqcare.com/',
    'wss://ws.traqcare.com',
    'traqcare_api_key',
    'traqcare_access_token'
  ),
  (
    'traqcare-knavigo',
    'Traqcare KNavigo',
    'https://a1.traqcare.com/v2.12',
    'https://video.traqcare.com/',
    'wss://ws.traqcare.com',
    'traqcare_knavigo_api_key',
    'traqcare_knavigo_access_token'
  )
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE public.drivers
  ADD COLUMN IF NOT EXISTS tracking_provider TEXT;

UPDATE public.drivers
SET tracking_provider = 'traqcare'
WHERE tracking_source = 'dashcam'
  AND tracking_provider IS NULL;

ALTER TABLE public.drivers
  DROP CONSTRAINT IF EXISTS drivers_tracking_provider_fkey;

ALTER TABLE public.drivers
  ADD CONSTRAINT drivers_tracking_provider_fkey
  FOREIGN KEY (tracking_provider) REFERENCES public.tracking_providers (slug);

ALTER TABLE public.tracking_providers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tracking_providers_read ON public.tracking_providers;
CREATE POLICY tracking_providers_read ON public.tracking_providers
  FOR SELECT TO authenticated
  USING (true);

CREATE OR REPLACE FUNCTION public.traqcare_sync_config()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'api_key', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'traqcare_api_key'),
    'sync_secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'traqcare_sync_secret'),
    'providers', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'slug', p.slug,
        'gps_base_url', p.gps_base_url,
        'api_key', (SELECT decrypted_secret FROM vault.decrypted_secrets s WHERE s.name = p.api_key_secret)
      )), '[]'::jsonb)
      FROM public.tracking_providers p
    )
  );
$$;

REVOKE ALL ON FUNCTION public.traqcare_sync_config() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.traqcare_sync_config() TO service_role;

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
    'video_token', (SELECT decrypted_secret FROM vault.decrypted_secrets s WHERE s.name = p.video_token_secret)
  )
  FROM public.tracking_providers p
  WHERE p.slug = p_slug;
$$;

REVOKE ALL ON FUNCTION public.tracking_player_config(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracking_player_config(TEXT) TO service_role;
