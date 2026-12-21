-- ============================================================================
-- Slack notifications for ops alerts (phase 4).
-- Run AFTER 20261221160000_ops_alerts.sql.
--
-- The edge function ops-alert-notify runs every minute. For every live
-- (not shadow) alert that reached a new level it:
--   level 1 -> DMs the person it is with (route owner or their leave cover)
--   level 2 -> posts in the escalation channel, tagging the manager
--   level 3 -> posts in the escalation channel, tagging management
-- When an alert is resolved, its Slack message is updated to say so.
-- Needs the edge function secrets SLACK_BOT_TOKEN and SLACK_ESCALATION_CHANNEL
-- (optional: OPS_PANEL_URL, e.g. https://admin.schoolcab.in, for a link back).
-- Additive only.
-- ============================================================================

ALTER TABLE public.ops_alerts
  ADD COLUMN IF NOT EXISTS notified_level SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS slack_channel TEXT NULL,
  ADD COLUMN IF NOT EXISTS slack_ts TEXT NULL,
  ADD COLUMN IF NOT EXISTS slack_resolved_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS ops_alerts_notify_idx
  ON public.ops_alerts (id) WHERE NOT is_shadow AND (status <> 'resolved' OR slack_resolved_at IS NULL);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ops-alert-notify') THEN
    PERFORM cron.unschedule('ops-alert-notify');
  END IF;
END;
$$;

SELECT cron.schedule(
  'ops-alert-notify',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/ops-alert-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ops_sync_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
