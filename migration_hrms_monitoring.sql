-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 23: THE MONITORING LEDGER.
--
-- This is the register of what the company does to watch how work is done — GPS trails, selfie check-ins, screen
-- time, call recording — and under what basis, for how long, visible to whom, reviewed by whom.
--
-- WHY IT HAS TO BE ON A SERVER RATHER THAN IN A BROWSER. This is the record an employee is entitled to read and a
-- regulator may ask for. It governs what is done TO people. Keeping it in localStorage meant the answer to "what do
-- you collect about me, and why" lived on whichever laptop last opened the page, and could be changed with no trace.
--
-- THE ETHICS RULES ARE IN THE SCHEMA, not only in the screen that writes to it:
--
--   * A BLOCKED PRACTICE CANNOT BE SWITCHED ON. `blocked` means the company has decided it does not do this and does
--     not offer it. A CHECK cannot enforce this — it never sees the row's previous value — so the trigger
--     hrms_monitoring_no_unblock_to_on() refuses the transition blocked -> on outright, for every code path and for
--     hand-written SQL alike. Unblocking is its own deliberate act (blocked -> off or considering), and recorded.
--   * SWITCHING SOMETHING ON NEEDS A PURPOSE IN A FULL SENTENCE, A RETENTION PERIOD AND A NAMED REVIEWER. All three
--     are enforced by CHECK for a row that is `on`, because "we turned it on and nobody wrote down why" is exactly
--     the state this register exists to make impossible.
--   * NOTHING HERE RANKS OR SCORES A PERSON. There is no score column, no rating, no league-table order — and the
--     employee notice the service generates says so in words. A future column that ranked people would belong to a
--     different product than the one this register promises.
--   * KEEPING DATA LONGER THAN THE POLICY WINDOW NEEDS A WRITTEN REASON. The service flags a practice whose
--     retention exceeds the matching rule in hrms_retention_rules with no reason recorded.
--
-- CONSENT IS NOT STORED HERE. It lives in hrms_consents (the privacy module), per employee per purpose, with its own
-- withdrawal timestamp. This register only NAMES the consent purpose it relies on, so a withdrawal in one place is a
-- withdrawal everywhere — rather than two copies that can disagree about whether somebody agreed.
--
-- ONE DELIBERATE DEPARTURE FROM THE BROWSER PROTOTYPE. Its coverage kind `field_staff` resolved through a hard-coded
-- list of three designation ids ('des_tl', 'des_ase', 'des_fe') — sample data. A real org's designations are uuids
-- the server cannot guess, and guessing which of them "work in the field" would quietly widen or narrow who is
-- watched. So coverage is one of THREE kinds, and who is covered is always stated rather than inferred:
--   {"kind":"all_staff","label":"Everyone"}
--   {"kind":"location","locationId":"<uuid>","label":"Pune warehouse"}
--   {"kind":"designations","designationIds":["<uuid>", …],"label":"Field executives"}
-- The notice prints `label` verbatim, so the employee-facing sentences are unchanged.
--
-- Run AFTER migration_hrms_core.sql and migration_hrms_privacy.sql (consents + retention rules). Independent of the
-- other phases.
-- Target: the Kinematic database. NOT applied to Tata unless asked. ADDITIVE and IDEMPOTENT.
-- Tenancy: org_id + client_id (HRMS only ever writes client_id NULL), RLS ENABLED with NO policies, anon /
-- authenticated revoked, only the backend's service role reaches these.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_monitoring.sql';
  END IF;
  IF to_regclass('public.hrms_consents') IS NULL OR to_regclass('public.hrms_retention_rules') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_privacy.sql (consents + retention rules) must be applied before migration_hrms_monitoring.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_monitoring_practices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL,
  client_id         uuid,
  -- A stable key so a practice keeps its identity across renames, and the notice reads the same next quarter.
  practice_key      text NOT NULL,
  name              text NOT NULL,
  -- What is actually collected, in plain words. Used VERBATIM in the employee notice.
  collects          text NOT NULL,
  -- See the header: all_staff | location (+locationId) | designations (+designationIds), each with the `label` the
  -- notice prints. Who a practice covers is a decision, not a derived fact, so it is stored.
  coverage          jsonb NOT NULL DEFAULT '{"kind":"all_staff","label":"Everyone"}'::jsonb,
  purpose           text NOT NULL DEFAULT '',
  -- Roles or named people who can see what is collected. An empty list prints as "No one".
  visible_to        jsonb NOT NULL DEFAULT '[]'::jsonb,
  status            text NOT NULL DEFAULT 'off',
  legal_basis       text NOT NULL DEFAULT 'employment',
  -- The purpose string in hrms_consents this practice relies on. Required when the basis IS consent, because a
  -- consent basis with nothing to check against is not a basis.
  consent_purpose   text,
  retention_days    integer NOT NULL DEFAULT 0,
  retention_reason  text,
  retention_rule_id uuid REFERENCES public.hrms_retention_rules(id) ON DELETE SET NULL,
  reviewer          text,
  reviewed_on       date,
  -- Why the company has decided it does not do this. Not printed in the notice (which says only that we do not do
  -- it and do not offer it), but it is the reason the next person asking gets.
  blocked_reason    text,
  turned_on_by      text,
  turned_on_at      timestamptz,
  turned_off_by     text,
  turned_off_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_mp_key_chk      CHECK (practice_key ~ '^[a-z0-9_]{2,60}$'),
  CONSTRAINT hrms_mp_name_chk     CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT hrms_mp_collects_chk CHECK (char_length(btrim(collects)) BETWEEN 1 AND 500),
  CONSTRAINT hrms_mp_status_chk   CHECK (status IN ('on', 'off', 'blocked', 'considering')),
  CONSTRAINT hrms_mp_basis_chk    CHECK (legal_basis IN ('consent', 'employment')),
  CONSTRAINT hrms_mp_cov_chk      CHECK (jsonb_typeof(coverage) = 'object'
                                         AND coverage->>'kind' IN ('all_staff', 'location', 'designations')),
  CONSTRAINT hrms_mp_vis_chk      CHECK (jsonb_typeof(visible_to) = 'array'),
  CONSTRAINT hrms_mp_purpose_chk  CHECK (char_length(purpose) <= 1000),
  CONSTRAINT hrms_mp_retain_chk   CHECK (retention_days BETWEEN 0 AND 3650),
  CONSTRAINT hrms_mp_reason_chk   CHECK (retention_reason IS NULL OR char_length(btrim(retention_reason)) BETWEEN 1 AND 1000),
  CONSTRAINT hrms_mp_blocked_chk  CHECK (blocked_reason IS NULL OR char_length(btrim(blocked_reason)) BETWEEN 1 AND 1000),
  CONSTRAINT hrms_mp_reviewer_chk CHECK (reviewer IS NULL OR char_length(btrim(reviewer)) BETWEEN 1 AND 200),

  -- A practice that is ON must say why, for how long, and who reviews it. All three, or it is not on.
  CONSTRAINT hrms_mp_on_needs_purpose_chk CHECK (
    status <> 'on' OR (
      char_length(btrim(purpose)) >= 15
      AND retention_days BETWEEN 1 AND 3650
      AND reviewer IS NOT NULL AND char_length(btrim(reviewer)) >= 1
    )
  ),
  -- A consent basis must name the consent purpose it relies on.
  CONSTRAINT hrms_mp_consent_chk CHECK (legal_basis <> 'consent' OR (consent_purpose IS NOT NULL AND char_length(btrim(consent_purpose)) BETWEEN 1 AND 200)),
  -- A practice that was switched on records who did it and when.
  CONSTRAINT hrms_mp_onrec_chk   CHECK (status <> 'on' OR (turned_on_by IS NOT NULL AND turned_on_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS hrms_mp_org_key_uq ON public.hrms_monitoring_practices (org_id, practice_key);
CREATE INDEX        IF NOT EXISTS hrms_mp_status_idx ON public.hrms_monitoring_practices (org_id, status);

-- ── The rule a CHECK cannot express ──────────────────────────────────────────
-- A CHECK only sees the row it is given, never the row it replaces, so "blocked may not become on" has to be a
-- trigger. Blocked means the company has decided it does not do this AND does not offer it; the way back is a
-- deliberate unblock (to off or considering), which the service records in the log, and only then can it be
-- considered and switched on with a purpose, a retention period and a reviewer.
CREATE OR REPLACE FUNCTION public.hrms_monitoring_no_unblock_to_on() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'blocked' AND NEW.status = 'on' THEN
    RAISE EXCEPTION 'A blocked practice cannot be switched on. Unblock it first, and record why.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS hrms_monitoring_no_unblock_to_on_trg ON public.hrms_monitoring_practices;
CREATE TRIGGER hrms_monitoring_no_unblock_to_on_trg
  BEFORE UPDATE ON public.hrms_monitoring_practices
  FOR EACH ROW EXECUTE FUNCTION public.hrms_monitoring_no_unblock_to_on();

-- ── The decision trail ───────────────────────────────────────────────────────
-- Switching surveillance on or off, changing its retention, or unblocking something are decisions about what is done
-- to people. Each one is recorded with who, when, and the purpose and reviewer in force at the time — so the register
-- can answer "when did this start, and on whose authority" and not only "what is true now". The log OUTLIVES the
-- practice (practice_id ON DELETE SET NULL, with the key and name kept as text): deleting a row from the register
-- must not erase the fact that it was once switched on.
CREATE TABLE IF NOT EXISTS public.hrms_monitoring_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  practice_id    uuid REFERENCES public.hrms_monitoring_practices(id) ON DELETE SET NULL,
  practice_key   text NOT NULL,
  practice_name  text NOT NULL DEFAULT '',
  at             timestamptz NOT NULL DEFAULT now(),
  by_name        text NOT NULL DEFAULT '',
  action         text NOT NULL,
  from_status    text,
  to_status      text,
  purpose        text,
  retention_days integer,
  reviewer       text,
  detail         text,
  CONSTRAINT hrms_ml_action_chk CHECK (char_length(btrim(action)) BETWEEN 1 AND 120),
  CONSTRAINT hrms_ml_detail_chk CHECK (detail IS NULL OR char_length(detail) <= 2000)
);

CREATE INDEX IF NOT EXISTS hrms_ml_org_at_idx   ON public.hrms_monitoring_log (org_id, at DESC);
CREATE INDEX IF NOT EXISTS hrms_ml_practice_idx ON public.hrms_monitoring_log (practice_key, at DESC);

ALTER TABLE public.hrms_monitoring_practices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_monitoring_log       ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_monitoring_practices', 'hrms_monitoring_log'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM %I', t, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    END IF;
  END LOOP;
END $$;

-- PostgREST caches the schema: tell it to reload.
NOTIFY pgrst, 'reload schema';
