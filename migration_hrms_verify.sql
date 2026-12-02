-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 18: VERIFIED ONBOARDING on the server (the workforce area's third slice).
--
-- What this slice is: before a new joiner is cleared to start, six things are checked -- PAN, Aadhaar, bank account,
-- provident-fund UAN, education, previous employer. Four of them (PAN, Aadhaar, bank, UAN) must come back verified,
-- or be accepted by a named person with a written reason, before anyone may clear the person to join.
--
-- READ THIS BEFORE YOU WIRE A VENDOR. The external checks are SIMULATED today: `services/hrms/verify/engine.ts` is a
-- port of the browser engine and answers from canned registries keyed off the typed value. Nothing is sent to the
-- income-tax department, UIDAI, a bank, EPFO, a university or a past employer. That is why every step row carries
-- `provider`, defaulting to 'simulation', and why `provider_ref` is where a real vendor's reference will go. A
-- simulated result is recorded AS simulated and the API says so on the way out. When a vendor is contracted, the
-- provider interface is the only thing that changes: the record below, the consents, the readiness rules and the
-- audit trail are already the real ones, and a case verified by a vendor is distinguishable from one verified by the
-- simulation FOR THE LIFE OF THE ROW. Do not "promote" old simulated rows.
--
-- WHAT IS NOT STORED. The full Aadhaar number is never written here. The API takes it, checks it, keeps the last four
-- digits in `aadhaar_last4` and discards the rest -- the same rule the browser engine states and the one the consent
-- line promises the joiner. There is no column it could go in.
--
-- WHAT IS SEALED. PAN, the bank account tuple and the UAN are identity documents that belong to a person who has not
-- even started yet, so they are stored ENCRYPTED, via `src/lib/hrmsCrypto.ts` (`encryptField`), exactly as the core
-- employee record seals its own PAN and bank details. The columns hold the `h1:...` payload, never the number: a
-- transcript, a log line, a `SELECT *` by a future operator and a stolen snapshot of this table all show ciphertext.
-- Each is bound to its own context (`<case id>:verify:pan`, `:verify:bank`, `:verify:uan`), so a payload lifted from
-- one case cannot be decrypted as another's. The API returns MASKED values (`maskPan`, `maskAccountNumber`); the
-- plaintext exists only inside the request that runs a check, and on clearance, when it is re-sealed under the
-- employee's own context in the core record.
--
-- THE READINESS RULE IS THE SERVER'S. Whether a case may be cleared is computed here, from the step rows, by the same
-- rule the dashboard shows (`readiness()`): the four mandatory steps verified, or accepted with a reason by a named
-- person. A caller cannot post "cleared" -- the clear endpoint re-derives it and refuses when a blocker is open, so a
-- stale browser tab cannot clear someone whose bank check has since failed.
--
-- CONSENT IS A RECORD, NOT A FLAG. `hrms_verify_consents` keeps the consent text VERBATIM as it was shown, per step,
-- with who accepted it and when. The wording in STEP_META will change; what a particular joiner agreed to must not
-- change with it. The table is append-only by convention (nothing in the service updates or deletes a row) because
-- the whole point of it is to be producible later.
--
-- Blank start, NOT a populated demo: nothing here is seeded. A case is a real person's identity documents, and the
-- canned registries the simulation answers from live in code, not in this database -- inventing a verified case would
-- put an invented identity check in front of an administrator. Live mode starts empty and the page says so; sample
-- mode keeps its generated picture in the browser.
--
-- Run AFTER migration_hrms_core.sql (the employee table a cleared case writes into) -- it stops with a clear message
-- if that is missing. Independent of the other phases.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test; self-hosted Supabase stack on ECS).
-- NOT applied to the Tata database -- only run there if explicitly asked.
-- Apply with the one-off Fargate pattern in CLAUDE.md ("Running SQL / migrations"): pre-check, `psql -1` (single
-- transaction), verify, then PostgREST reloads its schema from the NOTIFY at the bottom.
--
-- ADDITIVE and IDEMPOTENT: every statement is IF NOT EXISTS or a guarded DO block, so running it twice is a no-op.
-- No existing table is touched.
--
-- Tenancy: exactly as the core migration. Every row carries org_id + client_id (HRMS only writes client_id NULL), RLS
-- is ENABLED with NO policies, anon / authenticated lose their privileges, only the backend's service role uses these.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_verify.sql';
  END IF;
END $$;

-- ── Cases ─────────────────────────────────────────────────────────────────────
-- One row per person being onboarded.
--
-- `employee_id` is nullable and ON DELETE SET NULL: a case usually exists BEFORE the employee record does (that is the
-- point -- the checks decide whether the person joins at all), and deleting an employee must not delete the record
-- that their documents were checked.
--
-- `name` is the name as written on the offer letter. It is the name every check compares against, so it is kept in
-- clear: it is already on the offer letter, in the employee record and in the audit log, and the comparison has to be
-- reproducible by a human reading this row.
--
-- The sealed columns hold `encryptField` payloads (`h1:<k|f>:<iv>:<tag>:<ciphertext>`), NOT numbers:
--   pan_enc   -- the PAN,                   context `<id>:verify:pan`
--   bank_enc  -- {account, ifsc, holder},   context `<id>:verify:bank`
--   uan_enc   -- the UAN, typed or issued,  context `<id>:verify:uan`
-- A CHECK refuses anything that is not an `h1:` payload, so a plaintext PAN cannot be written into this table by a
-- future code path that forgot to seal it. That is a cheap guard against the mistake this slice most needs to avoid.
--
-- `aadhaar_last4` is the ONLY part of an Aadhaar number this schema can hold -- four digits, by CHECK.
--
-- The education and employer inputs are not identity documents and are stored as typed.
CREATE TABLE IF NOT EXISTS public.hrms_verify_cases (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  employee_id    uuid REFERENCES public.hrms_employees(id) ON DELETE SET NULL,
  name           text NOT NULL,
  role           text NOT NULL DEFAULT '',
  join_date      date NOT NULL,
  aadhaar_last4  text,
  pan_enc        text,
  bank_enc       text,
  uan_enc        text,
  degree         text NOT NULL DEFAULT '',
  institution    text NOT NULL DEFAULT '',
  grad_year      text NOT NULL DEFAULT '',
  employer_name  text NOT NULL DEFAULT '',
  employer_from  date,
  employer_to    date,
  employer_email text NOT NULL DEFAULT '',
  -- What the registries returned that the core employee record needs on clearance.
  bank_name      text,
  uan_status     text,
  -- Clearance: set only by the clear endpoint, after it re-derives readiness from the step rows.
  cleared_by     text,
  cleared_on     date,
  wrote_to_employee boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_vc_name_chk     CHECK (char_length(name) BETWEEN 1 AND 200),
  CONSTRAINT hrms_vc_role_chk     CHECK (char_length(role) <= 200),
  CONSTRAINT hrms_vc_last4_chk    CHECK (aadhaar_last4 IS NULL OR aadhaar_last4 ~ '^[0-9]{4}$'),
  -- Sealed, or absent. Never a number.
  CONSTRAINT hrms_vc_pan_enc_chk  CHECK (pan_enc  IS NULL OR pan_enc  LIKE 'h1:%'),
  CONSTRAINT hrms_vc_bank_enc_chk CHECK (bank_enc IS NULL OR bank_enc LIKE 'h1:%'),
  CONSTRAINT hrms_vc_uan_enc_chk  CHECK (uan_enc  IS NULL OR uan_enc  LIKE 'h1:%'),
  CONSTRAINT hrms_vc_uanst_chk    CHECK (uan_status IS NULL OR uan_status IN ('generated', 'activated', 'aadhaar_seeded')),
  CONSTRAINT hrms_vc_grad_chk     CHECK (grad_year = '' OR grad_year ~ '^[0-9]{4}$'),
  CONSTRAINT hrms_vc_email_chk    CHECK (char_length(employer_email) <= 320),
  CONSTRAINT hrms_vc_emp_dates_chk CHECK (employer_from IS NULL OR employer_to IS NULL OR employer_to >= employer_from),
  -- A cleared case names who cleared it and when; neither half alone.
  CONSTRAINT hrms_vc_cleared_chk  CHECK ((cleared_by IS NULL) = (cleared_on IS NULL))
);

-- ── Steps ─────────────────────────────────────────────────────────────────────
-- One row per (case, step). Six steps per case, created with the case so the readiness maths never has to guess what
-- a missing row means.
--
-- `provider` is the honesty column: 'simulation' for a canned answer, a vendor slug once one is contracted. It is NOT
-- nullable and has no default on an update path -- the engine sets it on every run, so a row can always say where its
-- result came from. `provider_ref` is the vendor's own reference for the check (a request id), null under simulation.
--
-- `runs` counts how many times the check was run: a step re-run after a correction is a different thing from a step
-- that passed first time, and an auditor asks.
--
-- `compare_*` holds both sides of a name or date mismatch, so "mismatch" is never a bare verdict -- the row says what
-- was compared and what came back.
--
-- `accepted_*` is a human overriding a mismatch: a named person, a date, and a REASON (required by CHECK -- an
-- override with no reason is the thing this table exists to make impossible).
CREATE TABLE IF NOT EXISTS public.hrms_verify_steps (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  case_id        uuid NOT NULL REFERENCES public.hrms_verify_cases(id) ON DELETE CASCADE,
  step           text NOT NULL,
  status         text NOT NULL DEFAULT 'not_started',
  evidence       text,
  provider       text NOT NULL DEFAULT 'simulation',
  provider_ref   text,
  ran_at         timestamptz,
  ran_by         text,
  runs           integer NOT NULL DEFAULT 0,
  consent_at     timestamptz,
  compare_label  text,
  compare_ours   text,
  compare_theirs text,
  accepted_by    text,
  accepted_on    date,
  accepted_reason text,
  correction_note text,
  correction_by  text,
  correction_on  date,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_vs_step_chk     CHECK (step IN ('pan', 'aadhaar', 'bank', 'uan', 'education', 'employer')),
  CONSTRAINT hrms_vs_status_chk   CHECK (status IN ('not_started', 'in_progress', 'verified', 'mismatch', 'failed')),
  CONSTRAINT hrms_vs_provider_chk CHECK (char_length(provider) BETWEEN 1 AND 60),
  CONSTRAINT hrms_vs_runs_chk     CHECK (runs >= 0),
  CONSTRAINT hrms_vs_evidence_chk CHECK (evidence IS NULL OR char_length(evidence) <= 2000),
  -- A run says when and by whom.
  CONSTRAINT hrms_vs_ran_chk      CHECK (runs = 0 OR (ran_at IS NOT NULL AND ran_by IS NOT NULL)),
  -- An acceptance names a person, a date AND a reason. All three or none.
  CONSTRAINT hrms_vs_accept_chk   CHECK (
    (accepted_by IS NULL AND accepted_on IS NULL AND accepted_reason IS NULL)
    OR (accepted_by IS NOT NULL AND accepted_on IS NOT NULL AND accepted_reason IS NOT NULL AND char_length(accepted_reason) BETWEEN 1 AND 1000)
  ),
  CONSTRAINT hrms_vs_corr_chk     CHECK (
    (correction_note IS NULL AND correction_by IS NULL AND correction_on IS NULL)
    OR (correction_note IS NOT NULL AND correction_by IS NOT NULL AND correction_on IS NOT NULL AND char_length(correction_note) <= 1000)
  )
);

-- ── Consents ──────────────────────────────────────────────────────────────────
-- The consent a joiner gave, per step, with the text VERBATIM as it was shown to them. Append-only by convention:
-- nothing in the service updates or deletes a row here. `text` is wide because it is a sentence, not a key -- the
-- wording in STEP_META will be reworded, and this row must keep saying what THIS person agreed to.
--
-- `method` records how it was taken. 'typed' is a name typed into the consent box; 'uploaded' is a signed form held in
-- documents. No IP address or device fingerprint is kept: nobody asked for one, and a consent record does not need to
-- become a tracking record.
CREATE TABLE IF NOT EXISTS public.hrms_verify_consents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  case_id     uuid NOT NULL REFERENCES public.hrms_verify_cases(id) ON DELETE CASCADE,
  step        text NOT NULL,
  text        text NOT NULL,
  accepted_by text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  method      text NOT NULL DEFAULT 'typed',
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_vcn_step_chk   CHECK (step IN ('pan', 'aadhaar', 'bank', 'uan', 'education', 'employer')),
  CONSTRAINT hrms_vcn_text_chk   CHECK (char_length(text) BETWEEN 1 AND 4000),
  CONSTRAINT hrms_vcn_by_chk     CHECK (char_length(accepted_by) BETWEEN 1 AND 200),
  CONSTRAINT hrms_vcn_method_chk CHECK (method IN ('typed', 'uploaded', 'signed'))
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_verify_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  case_id   uuid REFERENCES public.hrms_verify_cases(id) ON DELETE SET NULL,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_vl_action_chk CHECK (char_length(action) BETWEEN 1 AND 120),
  CONSTRAINT hrms_vl_detail_chk CHECK (detail IS NULL OR char_length(detail) <= 2000)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
-- One row per step per case: the service upserts on this.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_vs_case_step_uq  ON public.hrms_verify_steps (case_id, step);
CREATE INDEX        IF NOT EXISTS hrms_vc_org_idx       ON public.hrms_verify_cases (org_id, join_date DESC);
CREATE INDEX        IF NOT EXISTS hrms_vc_emp_idx       ON public.hrms_verify_cases (employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX        IF NOT EXISTS hrms_vs_org_idx       ON public.hrms_verify_steps (org_id, case_id);
CREATE INDEX        IF NOT EXISTS hrms_vcn_case_idx     ON public.hrms_verify_consents (case_id, accepted_at DESC);
CREATE INDEX        IF NOT EXISTS hrms_vl_org_at_idx    ON public.hrms_verify_log (org_id, at DESC);
CREATE INDEX        IF NOT EXISTS hrms_vl_case_idx      ON public.hrms_verify_log (case_id, at DESC) WHERE case_id IS NOT NULL;

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_verify_cases    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_verify_steps    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_verify_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_verify_log      ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_verify_cases', 'hrms_verify_steps', 'hrms_verify_consents', 'hrms_verify_log'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
