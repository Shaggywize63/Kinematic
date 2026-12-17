-- Call tracking metrics on the telephony call log (crm_telephony_calls).
--
-- Until now the log only held calls we placed or recordings we ingested. To track
-- every incoming, outgoing and missed call, and how long staff take to answer, the
-- row now also carries the outcome and timings of the call itself, filled from the
-- provider's call report (webhook push or call_list_v2 pull).
--
--   call_direction   incoming | outgoing  (normalised; `direction` keeps the provider's raw flow type)
--   call_status      answered | missed | failed | unknown
--   started_at       when the call reached us (provider call date)
--   answered_at      started_at + answer_delay_sec, for answered calls only
--   answer_delay_sec ring/IVR time before a person picked up = total duration - talk duration
--   duration_sec     total call duration, talk_sec the connected part
--   agent_user_id    CRM user who took the call, when the agent number matches a user
--   did_number       the virtual number the guest dialled / the call rode on
--   missed_notified_at  set once the missed-call WhatsApp has gone out (dedup for that follow-up)
--
-- Additive + idempotent (safe to re-run). Existing rows keep NULLs and are unaffected.
-- Apply to the Kinematic tenant database (`kinematic`) unless told otherwise; then
-- NOTIFY pgrst, 'reload schema'.
ALTER TABLE public.crm_telephony_calls
  ADD COLUMN IF NOT EXISTS call_direction     text,
  ADD COLUMN IF NOT EXISTS call_status        text,
  ADD COLUMN IF NOT EXISTS started_at         timestamptz,
  ADD COLUMN IF NOT EXISTS answered_at        timestamptz,
  ADD COLUMN IF NOT EXISTS answer_delay_sec   integer,
  ADD COLUMN IF NOT EXISTS duration_sec       integer,
  ADD COLUMN IF NOT EXISTS talk_sec           integer,
  ADD COLUMN IF NOT EXISTS agent_user_id      uuid,
  ADD COLUMN IF NOT EXISTS did_number         text,
  ADD COLUMN IF NOT EXISTS missed_notified_at timestamptz;

-- Reporting: a tenant's calls by day / outcome, and per-agent answer time.
CREATE INDEX IF NOT EXISTS idx_crm_telephony_calls_report
  ON public.crm_telephony_calls (org_id, client_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_telephony_calls_missed
  ON public.crm_telephony_calls (org_id, call_status, missed_notified_at)
  WHERE call_status = 'missed';
