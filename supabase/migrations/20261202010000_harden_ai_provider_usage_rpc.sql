-- Harden ai_provider_usage RPCs, privileges, error-recovery clearing, and key-rotation quota reset.

-- 1. Tighten table grants on public.ai_provider_usage (authenticated read-only, service_role full write)
REVOKE ALL ON TABLE public.ai_provider_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.ai_provider_usage TO authenticated;
GRANT ALL ON TABLE public.ai_provider_usage TO service_role;

-- Normalize legacy empty-string last_error_message rows to NULL
UPDATE public.ai_provider_usage
SET last_error_message = NULL
WHERE last_error_message = '';

-- 2. Replace record_ai_provider_usage with strict service_role enforcement and automatic error clearing on recovery
CREATE OR REPLACE FUNCTION public.record_ai_provider_usage(
  p_quota_day_pt date,
  p_model_id text,
  p_daily_limit integer,
  p_request_delta integer DEFAULT 1,
  p_tokens_in_delta bigint DEFAULT 0,
  p_tokens_out_delta bigint DEFAULT 0,
  p_rate_limit_delta integer DEFAULT 0,
  p_mark_exhausted boolean DEFAULT false,
  p_reset_at_utc timestamptz DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_error_message text DEFAULT NULL
)
RETURNS public.ai_provider_usage
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.ai_provider_usage;
  v_now timestamptz := now();
  v_clean_success boolean := (
    GREATEST(0, p_request_delta) > 0
    AND p_error_code IS NULL
    AND NOT p_mark_exhausted
  );
BEGIN
  -- Strictly require PostgREST service_role JWT (never trust current_user inside SECURITY DEFINER)
  IF coalesce((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden: service_role required.' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.ai_provider_usage (
    quota_day_pt,
    model_id,
    requests_count,
    daily_limit,
    tokens_in,
    tokens_out,
    rate_limit_hits,
    exhausted_at,
    reset_at_utc,
    last_error_code,
    last_error_message,
    updated_at
  )
  VALUES (
    p_quota_day_pt,
    p_model_id,
    GREATEST(0, p_request_delta),
    GREATEST(0, p_daily_limit),
    GREATEST(0, p_tokens_in_delta),
    GREATEST(0, p_tokens_out_delta),
    GREATEST(0, p_rate_limit_delta),
    CASE
      WHEN p_mark_exhausted OR (p_daily_limit > 0 AND GREATEST(0, p_request_delta) >= p_daily_limit)
      THEN v_now
      ELSE NULL
    END,
    p_reset_at_utc,
    p_error_code,
    CASE WHEN p_error_message IS NOT NULL THEN LEFT(p_error_message, 500) ELSE NULL END,
    v_now
  )
  ON CONFLICT (quota_day_pt, model_id) DO UPDATE SET
    requests_count = public.ai_provider_usage.requests_count + GREATEST(0, p_request_delta),
    daily_limit = GREATEST(0, p_daily_limit),
    tokens_in = public.ai_provider_usage.tokens_in + GREATEST(0, p_tokens_in_delta),
    tokens_out = public.ai_provider_usage.tokens_out + GREATEST(0, p_tokens_out_delta),
    rate_limit_hits = public.ai_provider_usage.rate_limit_hits + GREATEST(0, p_rate_limit_delta),
    exhausted_at = CASE
      WHEN p_mark_exhausted THEN COALESCE(public.ai_provider_usage.exhausted_at, v_now)
      WHEN p_daily_limit > 0
        AND (public.ai_provider_usage.requests_count + GREATEST(0, p_request_delta)) >= p_daily_limit
        THEN COALESCE(public.ai_provider_usage.exhausted_at, v_now)
      ELSE public.ai_provider_usage.exhausted_at
    END,
    reset_at_utc = COALESCE(p_reset_at_utc, public.ai_provider_usage.reset_at_utc),
    last_error_code = CASE
      WHEN p_error_code IS NOT NULL THEN p_error_code
      WHEN v_clean_success THEN NULL
      ELSE public.ai_provider_usage.last_error_code
    END,
    last_error_message = CASE
      WHEN p_error_message IS NOT NULL THEN LEFT(p_error_message, 500)
      WHEN v_clean_success THEN NULL
      ELSE public.ai_provider_usage.last_error_message
    END,
    updated_at = v_now
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.record_ai_provider_usage(
  date, text, integer, integer, bigint, bigint, integer, boolean, timestamptz, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.record_ai_provider_usage(
  date, text, integer, integer, bigint, bigint, integer, boolean, timestamptz, text, text
) TO service_role;

-- 3. Service-role-only helper to clear today's quota counters/exhaustion when Admin rotates or clears the Gemini API key
CREATE OR REPLACE FUNCTION public.reset_ai_provider_usage_for_day(
  p_quota_day_pt date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  IF coalesce((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden: service_role required.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.ai_provider_usage
  SET
    requests_count = 0,
    tokens_in = 0,
    tokens_out = 0,
    rate_limit_hits = 0,
    exhausted_at = NULL,
    last_error_code = NULL,
    last_error_message = NULL,
    updated_at = now()
  WHERE quota_day_pt = p_quota_day_pt;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_ai_provider_usage_for_day(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_ai_provider_usage_for_day(date) TO service_role;
