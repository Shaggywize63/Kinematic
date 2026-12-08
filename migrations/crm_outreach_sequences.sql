-- Module 8 of 9 (AI lead-management rollout): AI-drafted outreach sequences.
--
-- A rep asks for a multi-step follow-up plan for one lead (optionally with a
-- free-text goal, e.g. "re-engage, gone quiet for 2 weeks"); one LLM call
-- drafts 3-5 steps (email copy, or a "call/WhatsApp" task with talking
-- points), the rep reviews/edits the draft, then activates it. From there
-- it's purely mechanical — no further LLM calls: the sweep
-- (outreachSequence.service.ts's runDueSteps) sends each email step via the
-- existing sendEmail() and creates a crm_activities task for each task
-- step, on schedule, same "one-shot LLM call, then deterministic execution"
-- shape as every other module here.
--
-- Only one non-terminal (draft/active/paused) sequence per lead at a time —
-- a rep cancels or lets the current one finish before drafting another,
-- same "ALREADY_ACTIVE" precedent as Module 2's pre-qual sessions.
--
-- Additive only. Safe to apply with traffic running.

BEGIN;

CREATE TABLE IF NOT EXISTS public.crm_outreach_sequences (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  lead_id       uuid NOT NULL REFERENCES public.crm_leads(id) ON DELETE CASCADE,
  goal          text,
  status        text NOT NULL DEFAULT 'draft',
  created_by    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  activated_at  timestamptz,
  completed_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.crm_outreach_steps (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence_id     uuid NOT NULL REFERENCES public.crm_outreach_sequences(id) ON DELETE CASCADE,
  org_id          uuid NOT NULL,
  position        smallint NOT NULL,
  channel         text NOT NULL,
  day_offset      smallint NOT NULL DEFAULT 0,
  subject         text,
  body            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  scheduled_at    timestamptz,
  sent_at         timestamptz,
  failure_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_outreach_sequences_status_check') THEN
    ALTER TABLE public.crm_outreach_sequences
      ADD CONSTRAINT crm_outreach_sequences_status_check
      CHECK (status IN ('draft', 'active', 'paused', 'completed', 'cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_outreach_steps_channel_check') THEN
    ALTER TABLE public.crm_outreach_steps
      ADD CONSTRAINT crm_outreach_steps_channel_check
      CHECK (channel IN ('email', 'task'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_outreach_steps_status_check') THEN
    ALTER TABLE public.crm_outreach_steps
      ADD CONSTRAINT crm_outreach_steps_status_check
      CHECK (status IN ('pending', 'sent', 'failed', 'skipped'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_outreach_steps_sequence_position_key') THEN
    ALTER TABLE public.crm_outreach_steps
      ADD CONSTRAINT crm_outreach_steps_sequence_position_key UNIQUE (sequence_id, position);
  END IF;
END $$;

ALTER TABLE public.crm_outreach_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_outreach_steps ENABLE ROW LEVEL SECURITY;

-- At most one draft/active/paused sequence per lead.
CREATE UNIQUE INDEX IF NOT EXISTS crm_outreach_sequences_one_live_per_lead_idx
  ON public.crm_outreach_sequences (lead_id)
  WHERE status IN ('draft', 'active', 'paused');

CREATE INDEX IF NOT EXISTS crm_outreach_sequences_lead_idx
  ON public.crm_outreach_sequences (org_id, lead_id);

-- The sweep's "what's due now" query.
CREATE INDEX IF NOT EXISTS crm_outreach_steps_due_idx
  ON public.crm_outreach_steps (org_id, scheduled_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS crm_outreach_steps_sequence_idx
  ON public.crm_outreach_steps (sequence_id, position);

NOTIFY pgrst, 'reload schema';

COMMIT;
