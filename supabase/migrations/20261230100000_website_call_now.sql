-- ============================================================================
-- "Talk to an agent" on the website enquiry form (edge function website-call-now).
--
-- website_call_claim() decides, in one transaction, whether the parent may be called
-- now, and records the call where parent-calling-dialer already looks, BEFORE Sarvam is
-- asked to dial. The dialer and the webhook need no change:
--   daily sweep        parent_calling_sweep has a 'first' row for the phone today
--                      (if the website call was busy, its one busy retry still applies)
--   payment reminders  skip a phone the sweep has called today
--   new sheet leads    parent_calling_sheet_leads has a 'called' row for the phone
--   follow-ups         those due today are cancelled (and restored if the call fails)
-- The two triggers cover a dialer run that checked just before the claim.
-- Safe to rerun.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.website_call_requests (
  enquiry_id uuid PRIMARY KEY,            -- website_contact_form_response.id
  phone text NOT NULL,                    -- +91XXXXXXXXXX
  call_date date NOT NULL,                -- IST
  status text NOT NULL CHECK (status IN ('calling', 'called', 'failed')),
  tries int NOT NULL DEFAULT 1,
  attempt_id text,                        -- Sarvam's id, same as parent_calling_calls.attempt_id
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_website_call_requests_date ON public.website_call_requests (call_date);

ALTER TABLE public.website_call_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.website_call_requests FROM anon, authenticated;
GRANT SELECT ON public.website_call_requests TO authenticated;
GRANT ALL ON public.website_call_requests TO service_role;
DROP POLICY IF EXISTS website_call_requests_admin_read ON public.website_call_requests;
CREATE POLICY website_call_requests_admin_read ON public.website_call_requests
  FOR SELECT TO authenticated USING ((SELECT public.is_platform_admin()));

-- Returns: ok | expired | already_requested | already_called | limit | unavailable | failed
CREATE OR REPLACE FUNCTION public.website_call_claim(p_enquiry uuid, p_phone text, p_daily_cap int)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  day_start timestamptz := today::timestamp AT TIME ZONE 'Asia/Kolkata';
  req public.website_call_requests;
  sweep public.parent_calling_sweep;
BEGIN
  -- One claim at a time (for the daily cap), then this phone (shared with the sheet trigger).
  PERFORM pg_advisory_xact_lock(hashtextextended('website_call_claim', 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('parent_call:' || p_phone, 0));

  IF NOT EXISTS (
    SELECT 1 FROM public.website_contact_form_response
    WHERE id = p_enquiry AND deleted_at IS NULL
      AND created_at BETWEEN now() - interval '30 minutes' AND now() + interval '1 minute'
  ) THEN
    RETURN 'expired';
  END IF;

  SELECT * INTO req FROM public.website_call_requests WHERE enquiry_id = p_enquiry;
  IF req.status IN ('calling', 'called') THEN RETURN 'already_requested'; END IF;
  IF req.tries >= 2 THEN RETURN 'failed'; END IF;

  -- Same stops as the daily sweep. The row lock also makes the reminder trigger wait for us.
  PERFORM 1 FROM public.parent_calling_leads WHERE phone = p_phone FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM public.parent_calling_leads
    WHERE phone = p_phone AND (
      outcome_tag = 'do_not_call' OR lead_status IN ('do_not_call', 'not_interested')
      OR payment_status IN ('paid', 'pending') OR follow_up_status = 'converted'
    )
  ) THEN
    RETURN 'unavailable';
  END IF;

  IF (SELECT count(*) FROM public.website_call_requests
      WHERE call_date = today AND status IN ('calling', 'called')) >= p_daily_cap THEN
    RETURN 'limit';
  END IF;

  -- One call a day per parent, whoever placed it.
  PERFORM 1 FROM public.parent_calling_followups
    WHERE phone = p_phone AND status IN ('pending', 'calling') FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.parent_calling_calls
             WHERE phone = p_phone AND created_at >= day_start AND deleted_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.parent_calling_leads
               WHERE phone = p_phone AND last_payment_reminder_at >= day_start)
    OR EXISTS (SELECT 1 FROM public.parent_calling_sheet_leads
               WHERE phone = p_phone AND (
                 (status = 'called' AND called_at >= day_start)
                 OR (status = 'calling' AND created_at >= day_start)))
    OR EXISTS (SELECT 1 FROM public.parent_calling_followups
               WHERE phone = p_phone AND (
                 (status = 'called' AND called_at >= day_start)
                 OR (status = 'calling' AND updated_at >= day_start)))
  THEN
    RETURN 'already_called';
  END IF;

  -- The unique key (sweep_date, phone, kind) decides between us and a sweep run.
  INSERT INTO public.parent_calling_sweep (sweep_date, phone, flow, kind, status)
  VALUES (today, p_phone, 'website', 'first', 'calling')
  ON CONFLICT (sweep_date, phone, kind) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO sweep FROM public.parent_calling_sweep
      WHERE sweep_date = today AND phone = p_phone AND kind = 'first' FOR UPDATE;
    -- A failed row means the parent was not rung. The dialer reads a 402 row (Sarvam
    -- balance used up) as "stop for today", so that one stays.
    IF sweep.status IS DISTINCT FROM 'failed' THEN RETURN 'already_called'; END IF;
    IF sweep.error LIKE '%402%' THEN RETURN 'unavailable'; END IF;
    UPDATE public.parent_calling_sweep
      SET flow = 'website', status = 'calling', error = NULL, attempt_id = NULL WHERE id = sweep.id;
  END IF;

  INSERT INTO public.parent_calling_sheet_leads (sheet_lead_id, phone, platform, status, called_at)
  VALUES ('website:' || p_enquiry, p_phone, 'website', 'called', now())
  ON CONFLICT (sheet_lead_id) DO UPDATE SET status = 'called', called_at = now(), error = NULL;

  UPDATE public.parent_calling_followups
    SET status = 'cancelled', error = 'website_call:' || p_enquiry, updated_at = now()
    WHERE phone = p_phone AND status = 'pending' AND due_at < day_start + interval '1 day';

  INSERT INTO public.website_call_requests (enquiry_id, phone, call_date, status)
  VALUES (p_enquiry, p_phone, today, 'calling')
  ON CONFLICT (enquiry_id) DO UPDATE
    SET status = 'calling', call_date = today, error = NULL, updated_at = now(),
        tries = public.website_call_requests.tries + 1;
  RETURN 'ok';
END;
$$;

-- p_placed true: Sarvam took the call (or may have: p_error says why it is unconfirmed).
-- p_placed false: Sarvam refused it, nobody was rung, so the day is given back.
CREATE OR REPLACE FUNCTION public.website_call_finish(p_enquiry uuid, p_placed boolean, p_attempt text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  req public.website_call_requests;
BEGIN
  UPDATE public.website_call_requests
    SET status = CASE WHEN p_placed THEN 'called' ELSE 'failed' END,
        attempt_id = p_attempt, error = left(p_error, 500), updated_at = now()
    WHERE enquiry_id = p_enquiry AND status = 'calling'
    RETURNING * INTO req;
  IF NOT FOUND THEN RETURN; END IF;

  IF p_placed THEN
    UPDATE public.parent_calling_sweep SET status = 'called', attempt_id = p_attempt, error = left(p_error, 500)
      WHERE sweep_date = req.call_date AND phone = req.phone AND kind = 'first' AND flow = 'website';
    UPDATE public.parent_calling_sheet_leads SET attempt_id = p_attempt
      WHERE sheet_lead_id = 'website:' || p_enquiry;
  ELSE
    DELETE FROM public.parent_calling_sweep
      WHERE sweep_date = req.call_date AND phone = req.phone AND kind = 'first' AND flow = 'website';
    DELETE FROM public.parent_calling_sheet_leads WHERE sheet_lead_id = 'website:' || p_enquiry;
    UPDATE public.parent_calling_followups SET status = 'pending', error = NULL, updated_at = now()
      WHERE phone = req.phone AND status = 'cancelled' AND error = 'website_call:' || p_enquiry;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.website_call_claim(uuid, text, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.website_call_finish(uuid, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.website_call_claim(uuid, text, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.website_call_finish(uuid, boolean, text, text) TO service_role;

-- The dialer claims a sheet lead by writing status 'calling'. If the website has called that
-- phone today, the write is dropped: the dialer then leaves the row for a later run.
CREATE OR REPLACE FUNCTION public.website_call_guard_sheet()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('parent_call:' || NEW.phone, 0));
  IF EXISTS (SELECT 1 FROM public.parent_calling_sweep
             WHERE sweep_date = (now() AT TIME ZONE 'Asia/Kolkata')::date
               AND phone = NEW.phone AND flow = 'website') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS website_call_guard ON public.parent_calling_sheet_leads;
CREATE TRIGGER website_call_guard
  BEFORE INSERT OR UPDATE OF status ON public.parent_calling_sheet_leads
  FOR EACH ROW WHEN (NEW.status = 'calling' AND NEW.phone IS NOT NULL)
  EXECUTE FUNCTION public.website_call_guard_sheet();

-- A payment reminder claims a lead by stamping last_payment_reminder_at. Dropped only in the
-- 2 minutes after a website call to that phone; later stamps (the busy retry) go through.
CREATE OR REPLACE FUNCTION public.website_call_guard_reminder()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.website_call_requests
             WHERE phone = NEW.phone AND status IN ('calling', 'called')
               AND updated_at > clock_timestamp() - interval '2 minutes') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS website_call_guard ON public.parent_calling_leads;
CREATE TRIGGER website_call_guard
  BEFORE UPDATE OF last_payment_reminder_at ON public.parent_calling_leads
  FOR EACH ROW WHEN (NEW.last_payment_reminder_at > coalesce(OLD.last_payment_reminder_at, '-infinity'::timestamptz))
  EXECUTE FUNCTION public.website_call_guard_reminder();

REVOKE ALL ON FUNCTION public.website_call_guard_sheet() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.website_call_guard_reminder() FROM PUBLIC, anon, authenticated;

COMMIT;

-- ROLLBACK:
-- DROP TRIGGER IF EXISTS website_call_guard ON public.parent_calling_sheet_leads;
-- DROP TRIGGER IF EXISTS website_call_guard ON public.parent_calling_leads;
-- DROP FUNCTION IF EXISTS public.website_call_guard_sheet(), public.website_call_guard_reminder(),
--   public.website_call_claim(uuid, text, int), public.website_call_finish(uuid, boolean, text, text);
-- DROP TABLE IF EXISTS public.website_call_requests;
