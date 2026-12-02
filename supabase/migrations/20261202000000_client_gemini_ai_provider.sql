-- Client-first Local AI <-> Google Gemini API configuration & daily quota tracking.
-- Non-secret routing/display settings live in public.system_config; the Gemini API key
-- lives exclusively in service_role_only public.app_config (never exposed to browsers).

-- 1. Seed non-secret AI engine defaults in public.system_config
INSERT INTO public.system_config (key, value, updated_at)
VALUES
  ('ai_provider', 'local', now()),
  ('ai_gemini_model', 'gemini-3.5-flash-lite', now()),
  ('ai_gemini_help_model', 'gemini-3.1-flash-lite', now()),
  ('ai_gemini_quota_cascade', 'true', now()),
  ('ai_auto_fallback', 'true', now()),
  ('ai_gemini_key_configured', 'false', now()),
  ('ai_gemini_key_masked', '', now()),
  ('ai_gemini_updated_by', '', now()),
  ('ai_gemini_updated_at', '', now())
ON CONFLICT (key) DO NOTHING;

-- 2. Allow authenticated users to read ONLY the non-secret AI routing/display keys
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'system_config'
      AND policyname = 'system_config_read_ai_provider'
  ) THEN
    CREATE POLICY system_config_read_ai_provider
      ON public.system_config
      FOR SELECT
      USING (
        (SELECT auth.uid()) IS NOT NULL
        AND key = ANY (ARRAY[
          'ai_provider',
          'ai_gemini_model',
          'ai_gemini_help_model',
          'ai_gemini_quota_cascade',
          'ai_auto_fallback',
          'ai_gemini_key_configured',
          'ai_gemini_key_masked',
          'ai_gemini_updated_by',
          'ai_gemini_updated_at'
        ])
      );
  END IF;
END
$$;

-- 3. Shared workspace-wide Gemini Free-Tier daily quota tracking table
--    Keyed by Google's exact quota day (America/Los_Angeles calendar date) + model_id.
CREATE TABLE IF NOT EXISTS public.ai_provider_usage (
  quota_day_pt date NOT NULL,
  model_id text NOT NULL,
  requests_count integer NOT NULL DEFAULT 0 CHECK (requests_count >= 0),
  daily_limit integer NOT NULL CHECK (daily_limit >= 0),
  tokens_in bigint NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out bigint NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  rate_limit_hits integer NOT NULL DEFAULT 0 CHECK (rate_limit_hits >= 0),
  exhausted_at timestamptz NULL,
  reset_at_utc timestamptz NULL,
  last_error_code text NULL,
  last_error_message text NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quota_day_pt, model_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_provider_usage_day_updated
  ON public.ai_provider_usage (quota_day_pt DESC, updated_at DESC);

ALTER TABLE public.ai_provider_usage ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'ai_provider_usage'
      AND policyname = 'ai_provider_usage_read_authenticated'
  ) THEN
    CREATE POLICY ai_provider_usage_read_authenticated
      ON public.ai_provider_usage
      FOR SELECT
      USING ((SELECT auth.uid()) IS NOT NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'ai_provider_usage'
      AND policyname = 'ai_provider_usage_service_role_write'
  ) THEN
    CREATE POLICY ai_provider_usage_service_role_write
      ON public.ai_provider_usage
      FOR ALL
      USING ((SELECT auth.role()) = 'service_role')
      WITH CHECK ((SELECT auth.role()) = 'service_role');
  END IF;
END
$$;

-- Add ai_provider_usage to Realtime publication so banners/dashboards update immediately
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'ai_provider_usage'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.ai_provider_usage;
  END IF;
END
$$;

-- 4. Atomic service-role-only usage & exhaustion recorder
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
BEGIN
  IF coalesce((SELECT auth.role()), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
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
    CASE WHEN p_mark_exhausted OR (p_daily_limit > 0 AND GREATEST(0, p_request_delta) >= p_daily_limit) THEN v_now ELSE NULL END,
    p_reset_at_utc,
    p_error_code,
    LEFT(coalesce(p_error_message, ''), 500),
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
      WHEN p_daily_limit > 0 AND (public.ai_provider_usage.requests_count + GREATEST(0, p_request_delta)) >= p_daily_limit THEN COALESCE(public.ai_provider_usage.exhausted_at, v_now)
      ELSE public.ai_provider_usage.exhausted_at
    END,
    reset_at_utc = COALESCE(p_reset_at_utc, public.ai_provider_usage.reset_at_utc),
    last_error_code = CASE WHEN p_error_code IS NOT NULL THEN p_error_code ELSE public.ai_provider_usage.last_error_code END,
    last_error_message = CASE WHEN p_error_message IS NOT NULL THEN LEFT(p_error_message, 500) ELSE public.ai_provider_usage.last_error_message END,
    updated_at = v_now
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;
