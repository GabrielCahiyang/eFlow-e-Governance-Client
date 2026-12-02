-- ============================================================================
-- Wave 1 / Migration 4 (User-Confirmed Destructive DDL & Privilege Hardening):
-- 1. Relax hardcoded <= 30,000 CHECK constraints on eflow_office_cash so
--    department_fiscal_budgets.petty_cash_limit is the sole dynamic source of
--    truth for each office's revolving petty cash pot.
-- 2. Explicitly REVOKE default PUBLIC/anon EXECUTE grants on new internal
--    and authenticated-only workflow/budget helpers (defense-in-depth on top
--    of the auth.uid() / app.wf_internal_call guards already in each function).
-- ============================================================================

ALTER TABLE eflow_office_cash.funds
  DROP CONSTRAINT IF EXISTS funds_cash_check;
ALTER TABLE eflow_office_cash.funds
  ADD CONSTRAINT funds_cash_check CHECK (cash >= 0::numeric);

ALTER TABLE eflow_office_cash.requests
  DROP CONSTRAINT IF EXISTS requests_amount_check;
ALTER TABLE eflow_office_cash.requests
  ADD CONSTRAINT requests_amount_check CHECK (amount > 0::numeric);

REVOKE ALL ON FUNCTION eflow_office_cash.office_policy(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.wf_sync_thresholds_to_unlocked_budgets(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.wf_sync_thresholds_from_budget(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.wf_cancel_entity_instances(text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.wf_budget_monetary_lock_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_budget_monetary_lock_status() TO authenticated;
REVOKE ALL ON FUNCTION public.wf_extract_monetary_signature(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_extract_monetary_signature(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.wf_extract_version_thresholds(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_extract_version_thresholds(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.wf_published_monetary_thresholds_map() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_published_monetary_thresholds_map() TO authenticated;
REVOKE ALL ON FUNCTION public.wf_active_entity_states(text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_active_entity_states(text, text[]) TO authenticated;
